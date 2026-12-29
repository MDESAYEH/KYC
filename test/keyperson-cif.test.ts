import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { CORPORATE_CIF, corporateRequest, individualRequest } from './support/builders';
import { FakeReis, RecordingStatusUpdater, realMapping, realWorkflow } from './support/fakes';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import {
  FlexcubeCustomerRequest,
  FlexcubeRelatedPartyDto,
} from '../src/flexcube/dto/flexcube-customer.request';
import { KeypersonIdentity } from '../src/flexcube/related-party';
import { InvalidFieldValueError } from '../src/canonical/transformation.errors';
import { ReisOnboardingStatus } from '../src/reis/reis-status';
import { SubmissionFailed } from '../src/kyc/kyc-submission.result';
import { removedRelations, toV16Calls } from '../src/reis/reis-v16';
import { ReisOnboardingRequest } from '../src/reis/dto';

/** Synthetic data only. Two key persons with their own KYC and CIF (meeting 24/12/2026, Finexta 27/12/2026). */
const PERSON_KYC = '001ZKYCTEST0001';
const PERSON_CIF = '99900001';
const HOLDING_KYC = '001ZKYCTEST0002';
const HOLDING_CIF = '99900002';

const linked = (over: Partial<FlexcubeRelatedPartyDto> = {}): FlexcubeRelatedPartyDto => ({
  ...corporateRequest().corporate!.RELATED_PARTIES![0],
  KYC_ID: PERSON_KYC,
  PERSON_KYC_TYPE: 'R',
  PERSON_KYC_AUTH_STAT: 'A',
  PERSON_KYC_RECORD_STAT: 'O',
  PERSON_CIF_COUNT: 1,
  PERSON_CIF: PERSON_CIF,
  ...over,
});
const linkedHolding = (): FlexcubeRelatedPartyDto => ({
  ...corporateRequest().corporate!.RELATED_PARTIES![1],
  KYC_ID: HOLDING_KYC,
  PERSON_KYC_TYPE: 'C',
  PERSON_KYC_AUTH_STAT: 'A',
  PERSON_KYC_RECORD_STAT: 'O',
  PERSON_CIF_COUNT: 1,
  PERSON_CIF: HOLDING_CIF,
});
const company = (parties: FlexcubeRelatedPartyDto[]): FlexcubeCustomerRequest => {
  const r = corporateRequest();
  r.corporate!.RELATED_PARTIES = parties;
  return r;
};
const map = (identity: KeypersonIdentity, parties: FlexcubeRelatedPartyDto[]) =>
  realMapping(undefined, identity).mapper.map(company(parties));
const refusal = (identity: KeypersonIdentity, party: FlexcubeRelatedPartyDto): string => {
  try {
    map(identity, [party]);
    return 'accepted';
  } catch (e) {
    return e instanceof InvalidFieldValueError || (e as Error).name.includes('Field')
      ? (e as Error).message
      : `THROWN ${(e as Error).message}`;
  }
};
const CLEAN = (reisId: number) =>
  ({ status: ReisOnboardingStatus.CLEAN, reisId, riskCalculationId: reisId }) as never;

describe('Key persons with their own KYC and CIF (FLEXCUBE_KEYPERSON_IDENTITY)', () => {
  beforeEach(() => logs.clear());

  it('DOCUMENT (default): unchanged, the national id / passport / TIN is the systemId', () => {
    const c = map('DOCUMENT', corporateRequest().corporate!.RELATED_PARTIES!);
    assert.deepEqual(
      c.customerType === 'CORPORATE' ? c.relatedPersons?.map((r) => r.systemId) : [],
      ['P0000002', 'TR-0002'],
    );
  });

  it("CIF_PARTY: the referenced KYC's CIF is the systemId, the data still comes from the key person row", () => {
    const c = map('CIF_PARTY', [linked(), linkedHolding()]);
    const related = c.customerType === 'CORPORATE' ? (c.relatedPersons ?? []) : [];
    assert.deepEqual(
      related.map((r) => [
        r.systemId,
        r.relatedPartyType,
        'firstName' in r ? r.firstName : r.relatedPartyType,
      ]),
      [
        [PERSON_CIF, 'INDIVIDUAL', 'Testceo'],
        [HOLDING_CIF, 'CORPORATE', 'CORPORATE'],
      ],
    );
  });

  it('CIF_*: the typed KYC_ID is checked before REIS; every refusal names the field, never the value', () => {
    for (const mode of ['CIF_PARTY', 'CIF_REFERENCE'] as const) {
      const cases: [Partial<FlexcubeRelatedPartyDto>, RegExp][] = [
        [{ PERSON_KYC_TYPE: undefined }, /KYC_ID.*no KYC with this reference/],
        [{ PERSON_KYC_AUTH_STAT: 'U' }, /KYC_ID.*not authorized and open/],
        [{ PERSON_KYC_RECORD_STAT: 'C' }, /KYC_ID.*not authorized and open/],
        [{ PERSON_KYC_TYPE: 'X' }, /KYC_ID.*neither retail nor corporate/],
        [{ PERSON_KYC_TYPE: 'C' }, /KYC_KEYPERSON_TYPE.*differs/],
        [{ PERSON_CIF_COUNT: 0, PERSON_CIF: undefined }, /KYC_ID.*has no CIF/],
        [{ PERSON_CIF_COUNT: 2 }, /KYC_ID.*more than one CIF/],
        [{ PERSON_CIF: CORPORATE_CIF }, /KYC_ID.*references the company itself/],
      ];
      for (const [over, expected] of cases) {
        const message = refusal(mode, linked(over));
        assert.match(message, expected, `${mode} ${JSON.stringify(over)}`);
        assert.ok(!message.includes(PERSON_KYC) && !message.includes(PERSON_CIF));
      }
      assert.match(
        String(
          (() => {
            try {
              map(mode, [linked(), linked({ KYC_ID: 'OTHER', NAME: 'x' })]);
              return '';
            } catch (e) {
              return (e as Error).message;
            }
          })(),
        ),
        /duplicate within the same company/,
      );
    }
  });

  it('CIF_REFERENCE: no party call; the company references the key persons by CIF with empty items', () => {
    const { mapper, transformer } = realMapping(undefined, 'CIF_REFERENCE');
    const noCustom = linked({
      HAS_CUSTOM_ROW: false,
      FIRST_NAME: undefined,
      PASSPORT_NUMBER: undefined,
    });
    return transformer.transform(mapper.map(company([noCustom, linkedHolding()]))).then((plan) => {
      const calls = toV16Calls(plan as ReisOnboardingRequest);
      assert.deepEqual(calls.relations, [], 'no party call');
      assert.deepEqual(calls.customer.relations, [
        { systemName: 'FLEXCUBE', systemId: PERSON_CIF, relationshipId: 3, items: {} },
        { systemName: 'FLEXCUBE', systemId: HOLDING_CIF, relationshipId: 7, items: {} },
      ]);
      assert.ok(!JSON.stringify(calls).includes(PERSON_KYC), 'the KYC_REF_NO never reaches REIS');
    });
  });

  it('CIF_REFERENCE: the company waits (validation, rechecked) until each key person was answered by REIS', async () => {
    const cases = new InMemoryKycCaseRepository();
    const reis = new FakeReis();
    const workflow = realWorkflow({
      cases,
      reis,
      updater: new RecordingStatusUpdater(),
      identity: 'CIF_REFERENCE',
    });
    const waiting = (await workflow.submit(company([linked()]), { seqNo: 1 })) as SubmissionFailed;
    assert.equal(waiting.outcome, 'FAILED');
    assert.equal(waiting.code, 'RELATED_PARTY_NOT_IN_REIS');
    assert.equal(waiting.stage, 'VALIDATION');
    assert.equal(reis.calls.length, 0, 'nothing sent to REIS');

    // the key person's own KYC is sent (formId 1) and answered
    const person = individualRequest();
    person.KYC_REF_NO = PERSON_KYC;
    person.CUSTOMER_NO = PERSON_CIF;
    reis.answer(CLEAN(501));
    await workflow.submit(person, { seqNo: 1 });

    reis.answer(CLEAN(502));
    const sent = await workflow.submit(company([linked()]), { seqNo: 1 });
    assert.equal(sent.outcome, 'ONBOARDED');
    const companyCall = reis.calls.at(-1)!.payload as { relations: unknown[] };
    assert.deepEqual(companyCall.relations, [
      { systemName: 'FLEXCUBE', systemId: PERSON_CIF, relationshipId: 3, items: {} },
    ]);
    assert.deepEqual(
      reis.calls.map((c) => c.kind),
      ['C', 'C'],
      'the person as a customer, then the company: no party call',
    );
  });

  it('a key person removed from the company: the reference is ended by its CIF', () => {
    const previous = JSON.stringify({
      systemName: 'FLEXCUBE',
      systemId: CORPORATE_CIF,
      relations: [
        {
          formId: 3,
          items: {},
          relationshipId: 3,
          systemName: 'FLEXCUBE',
          systemId: PERSON_CIF,
          existingCustomer: true,
          kycRefNo: PERSON_KYC,
        },
      ],
    });
    const now = {
      systemName: 'FLEXCUBE',
      systemId: CORPORATE_CIF,
      formId: 2,
      items: {},
      relations: [],
    } as unknown as ReisOnboardingRequest;
    const r = removedRelations(previous, now, '2026-05-31');
    assert.deepEqual(
      r.kind === 'REMOVED' ? r.disable.map((d) => [d.relatedSystemId, d.relationShipIds]) : r.kind,
      [[PERSON_CIF, [3]]],
    );
  });

  describe('CIF (Vneuron 28/12/2026): reference or party call per key person, by account', () => {
    it('with an account: existing customer reference; without: party call with the CIF; MOD_NO kept in the plan only', async () => {
      const { mapper, transformer } = realMapping(undefined, 'CIF');
      const withAccount = linked({ PERSON_ACCOUNTS: 2, PERSON_KYC_MOD_NO: 4 });
      const identifiedOnly = {
        ...linkedHolding(),
        PERSON_ACCOUNTS: 0,
        PERSON_KYC_MOD_NO: 7,
        PERSON_BUSINESS_NAME: 'Test Holding From KYC',
        PERSON_COMPANY_COUNTRY: 'LY',
      };
      const plan = (await transformer.transform(
        mapper.map(company([withAccount, identifiedOnly])),
      )) as ReisOnboardingRequest;
      const calls = toV16Calls(plan);
      assert.deepEqual(
        calls.relations.map((r) => [r.formId, r.systemId]),
        [[4, HOLDING_CIF]],
        'only the key person without an account gets a party call',
      );
      assert.deepEqual(
        calls.customer.relations.map((r) => r.systemId),
        [PERSON_CIF, HOLDING_CIF],
      );
      assert.ok(!JSON.stringify(calls).includes('kycModNo'), 'MOD_NO never sent');
      assert.deepEqual(
        (plan.relations as { kycModNo?: number }[]).map((r) => r.kycModNo),
        [4, 7],
      );
    });

    it('without an account: the party data comes from their own KYC, else CIF (Abhilash 28/12/2026)', () => {
      const own = {
        PERSON_ACCOUNTS: 0,
        PERSON_FIRST_NAME: 'Kyc',
        PERSON_LAST_NAME: 'Person',
        PERSON_BIRTH_DATE: '1980-02-03',
        PERSON_NATIONALITY: 'LY',
        PERSON_PASSPORT_NO: 'P0000KYC',
        PERSON_PPT_ISS_DATE: '2020-01-01',
        PERSON_PPT_EXP_DATE: '2030-01-01',
        PERSON_NATIONAL_ID: '100000000001',
      };
      const [rel] = (map('CIF', [linked(own)]) as { relatedPersons?: unknown })
        .relatedPersons as Record<string, unknown>[];
      assert.equal(rel.firstName, 'Kyc');
      assert.equal(rel.lastName, 'Person');
      assert.equal(rel.nid, 'P0000KYC');
      assert.equal(rel.nationalId, '100000000001');
      assert.equal(rel.nationality, 'LY');
      assert.equal(rel.citizenship, 'LY', 'citizenship = nationality');
      assert.equal(rel.systemId, PERSON_CIF);
      // the passport issue date is only on the CIF: missing → validation names the KYC field
      assert.match(
        refusal('CIF', linked({ ...own, PERSON_PPT_ISS_DATE: undefined })),
        /RELATED_PARTIES\[0\]\.KYC\.PPT_ISS_DATE/,
      );
    });

    it("a key person's new KYC revision changes the company plan (its revaluation is sent, not skipped)", async () => {
      const { mapper, transformer } = realMapping(undefined, 'CIF');
      const build = async (modNo: number) =>
        JSON.stringify(
          await transformer.transform(
            mapper.map(company([linked({ PERSON_ACCOUNTS: 1, PERSON_KYC_MOD_NO: modNo })])),
          ),
        );
      assert.equal(await build(4), await build(4));
      assert.notEqual(await build(4), await build(5));
    });

    it('company pep: true when any key person is PEP in their own KYC', () => {
      const pepOf = (persons: FlexcubeRelatedPartyDto[], own = 'N') => {
        const r = company(persons);
        r.PEP = own;
        const c = realMapping(undefined, 'CIF').mapper.map(r);
        return c.pep;
      };
      assert.equal(pepOf([linked({ PERSON_ACCOUNTS: 1, PERSON_PEP: 'N' })]), false);
      assert.equal(pepOf([linked({ PERSON_ACCOUNTS: 1, PERSON_PEP: 'Y' })]), true);
      assert.equal(pepOf([linked({ PERSON_ACCOUNTS: 1, PERSON_PEP: 'N' })], 'Y'), true);
      // other modes: the company's own flag only
      const r = company([linked({ PERSON_PEP: 'Y' })]);
      r.PEP = 'N';
      assert.equal(realMapping(undefined, 'CIF_REFERENCE').mapper.map(r).pep, false);
    });

    it('a CIF without any account is not sent as a customer: NO_ACCOUNT_YET (validation, rechecked)', async () => {
      const cases = new InMemoryKycCaseRepository();
      const reis = new FakeReis();
      const workflow = realWorkflow({
        cases,
        reis,
        updater: new RecordingStatusUpdater(),
        identity: 'CIF',
      });
      const person = { ...individualRequest(), ACCOUNT_COUNT: 0, KEYPERSON_OF: 1 };
      const r = (await workflow.submit(person, { seqNo: 1 })) as SubmissionFailed;
      assert.deepEqual([r.outcome, r.stage, r.code], ['FAILED', 'VALIDATION', 'NO_ACCOUNT_YET']);
      assert.equal(reis.calls.length, 0);
      reis.answer(CLEAN(601));
      const later = await workflow.submit(
        { ...individualRequest(), ACCOUNT_COUNT: 1, KEYPERSON_OF: 1 },
        { seqNo: 1 },
      );
      assert.equal(later.outcome, 'ONBOARDED', 'sent once the CIF has an account');
    });

    it('only an individual key person waits for an account: a company, or an individual no company references, is sent (bank 29/12/2026)', () => {
      const { mapper } = realMapping(undefined, 'CIF');
      const ok = (r: FlexcubeCustomerRequest) => {
        try {
          mapper.map(r);
          return 'mapped';
        } catch (e) {
          return (e as Error).name;
        }
      };
      assert.equal(ok({ ...individualRequest(), ACCOUNT_COUNT: 0, KEYPERSON_OF: 0 }), 'mapped');
      assert.equal(
        ok({ ...individualRequest(), ACCOUNT_COUNT: 0, KEYPERSON_OF: 2 }),
        'AwaitingAccountError',
      );
      assert.equal(ok({ ...individualRequest(), ACCOUNT_COUNT: 1, KEYPERSON_OF: 2 }), 'mapped');
      const firm = { ...corporateRequest(), ACCOUNT_COUNT: 0, KEYPERSON_OF: 1 };
      assert.notEqual(ok(firm), 'AwaitingAccountError', 'a company without an account is sent');
    });
  });
});
