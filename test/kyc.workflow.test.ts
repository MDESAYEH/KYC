import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { CustomerType } from '../src/canonical';
import { MissingRequiredFieldError } from '../src/canonical/transformation.errors';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../src/common/kyc-status';
import {
  FlexcubeCustomerRequest,
  FlexcubeIndividualDto,
} from '../src/flexcube/dto/flexcube-customer.request';
import { StagingRowNotUpdatedError } from '../src/flexcube/staging/staging-flexcube-status-updater';
import {
  DuplicateReason,
  KycSubmissionResult,
  SubmissionFailed,
  SubmissionOnboarded,
} from '../src/kyc/kyc-submission.result';
import { KycWorkflow } from '../src/kyc/kyc.workflow';
import { KycCase } from '../src/persistence/kyc-case';
import { DuplicateKycCaseError } from '../src/persistence/persistence.errors';
import { RETRYABLE_STATUSES } from '../src/persistence/persistence.interfaces';
import { ReisOnboardingResponse } from '../src/reis/dto';
import {
  ReisAuthenticationError,
  ReisClientError,
  ReisHttpStatusError,
  ReisMalformedResponseError,
  ReisNetworkError,
  ReisTimeoutError,
} from '../src/reis/reis.errors';
import { ReisFinalStatus, ReisOnboardingStatus } from '../src/reis/reis-status';
import {
  CIF,
  CORPORATE_CIF,
  CORPORATE_KYC_REF,
  corporateRequest,
  expectedCorporateReisRequest,
  expectedIndividualReisRequest,
  FIRST_NAME,
  individualRequest,
  KYC_REF,
  kycCase,
  LAST_NAME,
  RM_EMAIL,
} from './support/builders';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { FakeReis, realMapping, realWorkflow, RecordingStatusUpdater } from './support/fakes';

const S = KycRequestStatus;

function setup() {
  const cases = new InMemoryKycCaseRepository();
  const reis = new FakeReis();
  const updater = new RecordingStatusUpdater();
  const workflow = realWorkflow({ cases, reis, updater });
  return { cases, reis, updater, workflow };
}

function request(change: (r: FlexcubeCustomerRequest) => void = () => {}): FlexcubeCustomerRequest {
  const r = individualRequest();
  change(r);
  return r;
}

const answer = (status: ReisOnboardingStatus, over: Partial<ReisOnboardingResponse> = {}) => ({
  status,
  riskCalculationId: 9001,
  reisId: 247,
  ...over,
});

function onboarded(result: KycSubmissionResult): SubmissionOnboarded {
  assert.equal(result.outcome, 'ONBOARDED');
  return result as SubmissionOnboarded;
}

function failed(result: KycSubmissionResult): SubmissionFailed {
  assert.equal(result.outcome, 'FAILED');
  return result as SubmissionFailed;
}

/** BIRTH_DATE is mandatory: removing it is the simplest validation failure. */
const withoutBirthDate = (r: FlexcubeCustomerRequest): void => {
  delete (r.individual as Partial<FlexcubeIndividualDto>).BIRTH_DATE;
};

describe('KycWorkflow.submit: REIS answers', () => {
  beforeEach(() => logs.clear());

  it('CLEAN: creates the case (systemId = CIF), sends once, stores the answer, tells FLEXCUBE at once', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN, { instruction: 'Testinstruction' }));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 2 }));

    const [stored] = s.cases.all();
    assert.equal(s.reis.sent.length, 1);
    assert.deepEqual(s.reis.sent[0].payload, expectedIndividualReisRequest());
    assert.deepEqual(s.reis.sent[0].context, { correlationId: stored.internalId });
    assert.deepEqual(
      {
        kycRefNo: stored.kycRefNo,
        customerNo: stored.customerNo,
        reisSystemId: stored.reisSystemId,
        customerType: stored.customerType,
        seqNo: stored.seqNo,
        revisionCount: stored.revisionCount,
        internalRequestStatus: stored.internalRequestStatus,
        reisOnboardingStatus: stored.reisOnboardingStatus,
        finalStatus: stored.finalStatus,
        riskCalculationId: stored.riskCalculationId,
        reisId: stored.reisId,
        reisInstruction: stored.reisInstruction,
        flexcubeUpdateStatus: stored.flexcubeUpdateStatus,
        flexcubeUpdateAttemptCount: stored.flexcubeUpdateAttemptCount,
      },
      {
        kycRefNo: KYC_REF,
        customerNo: CIF,
        reisSystemId: CIF,
        customerType: CustomerType.INDIVIDUAL,
        seqNo: 2,
        revisionCount: 1,
        internalRequestStatus: S.REIS_CLEAN,
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
        finalStatus: ReisFinalStatus.CUSTOMER,
        riskCalculationId: '9001',
        reisId: '247',
        reisInstruction: 'Testinstruction',
        flexcubeUpdateStatus: FlexcubeUpdateStatus.APPLIED,
        flexcubeUpdateAttemptCount: 1,
      },
    );
    assert.deepEqual(s.updater.updates, [
      {
        kycRefNo: KYC_REF,
        customerNo: CIF,
        finalStatus: ReisFinalStatus.CUSTOMER,
        seqNo: 2,
        reisCustomerId: undefined,
        idempotencyKey: `${stored.internalId}:CUSTOMER`,
      },
    ]);
    assert.deepEqual(s.cases.calls, [
      'findByKycRefNo',
      'create',
      'updateInternalStatus',
      'recordOnboardingResult',
      'recordFlexcubeUpdateResult',
    ]);
    assert.equal(result.reisOnboardingStatus, ReisOnboardingStatus.CLEAN);
    assert.equal(result.instruction, 'Testinstruction');
    assert.deepEqual(result.kycCase, stored);
    assert.deepEqual(result.reisRequest, expectedIndividualReisRequest());
    assert.deepEqual(
      result.reisResponse,
      answer(ReisOnboardingStatus.CLEAN, { instruction: 'Testinstruction' }),
    );
    assert.deepEqual(logs.of('kyc.submission.onboarded'), [
      {
        event: 'kyc.submission.onboarded',
        kycRefNo: KYC_REF,
        seqNo: 2,
        internalId: stored.internalId,
        reisOnboardingStatus: 'CLEAN',
        internalRequestStatus: 'REIS_CLEAN',
      },
    ]);
  });

  it('REJECT: final at once as BLOCKED', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.REJECT, { errorMessage: 'Testerrormessage' }));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

    assert.equal(result.kycCase.internalRequestStatus, S.REIS_REJECTED);
    assert.equal(result.kycCase.finalStatus, ReisFinalStatus.BLOCKED);
    assert.equal(result.kycCase.reisErrorMessage, 'Testerrormessage');
    assert.equal(result.kycCase.flexcubeUpdateStatus, FlexcubeUpdateStatus.APPLIED);
    assert.equal(result.errorMessage, 'Testerrormessage');
    assert.deepEqual(
      s.updater.updates.map((u) => [u.finalStatus, u.idempotencyKey]),
      [[ReisFinalStatus.BLOCKED, `${result.kycCase.internalId}:BLOCKED`]],
    );
  });

  it('PENDING: no FLEXCUBE update (the REIS callback finishes it)', async () => {
    const s = setup();
    s.reis.answer(
      answer(ReisOnboardingStatus.PENDING, { riskCalculationId: null, reisId: undefined }),
    );

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

    assert.equal(result.kycCase.internalRequestStatus, S.REIS_PENDING);
    assert.equal(result.kycCase.finalStatus, null);
    assert.equal(result.kycCase.riskCalculationId, null);
    assert.equal(result.kycCase.reisId, null);
    assert.equal(result.kycCase.flexcubeUpdateStatus, FlexcubeUpdateStatus.NOT_ATTEMPTED);
    assert.deepEqual(s.updater.updates, []);
    assert.ok(!s.cases.calls.includes('recordFlexcubeUpdateResult'));
  });

  it('a failed FLEXCUBE update never loses the REIS decision: recorded as FAILED', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    s.updater.failWith = new StagingRowNotUpdatedError();

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

    assert.equal(result.kycCase.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(result.kycCase.flexcubeUpdateStatus, FlexcubeUpdateStatus.FAILED);
    assert.equal(result.kycCase.flexcubeUpdateErrorCode, 'FLEXCUBE_UPDATE_FAILED');
    assert.equal(
      result.kycCase.flexcubeUpdateErrorMessage,
      'FLEXCUBE status update failed (StagingRowNotUpdatedError)',
    );
    assert.equal(result.kycCase.flexcubeUpdateAttemptCount, 1);
  });

  it('does not update FLEXCUBE when the stored FLEXCUBE update is no longer PENDING', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    const record = s.cases.recordOnboardingResult.bind(s.cases);
    s.cases.recordOnboardingResult = async (id, result) => ({
      ...(await record(id, result)),
      flexcubeUpdateStatus: FlexcubeUpdateStatus.APPLIED,
    });

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

    assert.equal(result.kycCase.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.deepEqual(s.updater.updates, []);
    assert.ok(!s.cases.calls.includes('recordFlexcubeUpdateResult'));
  });

  it('corporate KYC (V1.6): each key person first in its own call, then the company with references; grouped FIN_INFO accepted', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));

    const result = onboarded(await s.workflow.submit(corporateRequest(), { seqNo: 1 }));

    const plan = expectedCorporateReisRequest() as { relations: Record<string, unknown>[] };
    assert.deepEqual(
      result.reisRequest,
      plan,
      'the plan with every relation is what staging keeps',
    );
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['R', 'R', 'C'],
    );
    assert.deepEqual(
      s.reis.relations,
      plan.relations.map((r) => ({
        systemName: r.systemName,
        systemId: r.systemId,
        formId: r.formId,
        items: r.items,
      })),
    );
    assert.deepEqual(s.reis.sent[0].payload, {
      ...plan,
      relations: plan.relations.map((r) => ({
        systemName: r.systemName,
        systemId: r.systemId,
        relationshipId: r.relationshipId,
        items: {},
      })),
    });
    assert.equal(result.kycCase.customerType, CustomerType.CORPORATE);
    assert.equal(result.kycCase.reisSystemId, CORPORATE_CIF);
    assert.equal(result.kycCase.kycRefNo, CORPORATE_KYC_REF);
  });

  it('attaches the CIF to a case that was stored without one', async () => {
    const s = setup();
    s.cases.seed(kycCase({ customerNo: null, internalRequestStatus: S.VALIDATION_FAILED }));
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));

    onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

    assert.deepEqual(s.cases.calls, [
      'findByKycRefNo',
      'reopenForRetry',
      'attachCustomerNo',
      'updateInternalStatus',
      'recordOnboardingResult',
    ]);
    assert.equal(s.cases.all()[0].customerNo, CIF);
  });

  it('logs no names, e-mail addresses or REIS text', async () => {
    const s = setup();
    s.reis.answer(
      answer(ReisOnboardingStatus.REJECT, {
        instruction: 'Testinstruction',
        errorMessage: 'Testerrormessage',
      }),
    );
    await s.workflow.submit(request(), { seqNo: 1 });
    // and a validation failure of another KYC
    await s.workflow.submit(
      request((r) =>
        Object.assign(r, { KYC_REF_NO: 'KYC-T-0009', CUSTOMER_NO: '00099999', PEP: 'X' }),
      ),
      { seqNo: 1 },
    );

    const text = logs.text();
    for (const secret of [FIRST_NAME, LAST_NAME, RM_EMAIL, 'Testinstruction', 'Testerrormessage']) {
      assert.ok(!text.includes(secret), `log contains ${secret}`);
    }
  });
});

describe('KycWorkflow.submit: idempotency (same revision)', () => {
  beforeEach(() => logs.clear());

  const closed: [KycRequestStatus, DuplicateReason][] = [
    [S.REIS_CLEAN, 'ALREADY_CLEAN'],
    [S.REIS_PENDING, 'AWAITING_FINAL_STATUS'],
    [S.REIS_REJECTED, 'ALREADY_REJECTED'],
    [S.FINALIZED, 'ALREADY_FINALIZED'],
  ];
  for (const [status, reason] of closed) {
    it(`${status} is never sent again (${reason}), not even validated; nor is an older revision`, async () => {
      for (const seqNo of [2, 1]) {
        const s = setup();
        const existing = s.cases.seed(kycCase({ internalRequestStatus: status, seqNo: 2 }));
        const invalid = request(withoutBirthDate);

        const result = await s.workflow.submit(invalid, { seqNo });

        assert.deepEqual(result, { outcome: 'DUPLICATE', reason, kycCase: existing });
        assert.deepEqual(s.cases.calls, ['findByKycRefNo']);
        assert.equal(s.reis.sent.length, 0);
      }
      assert.equal(logs.of('kyc.submission.duplicate')[0].reason, reason);
    });
  }

  const reopenable = [...RETRYABLE_STATUSES, S.FAILED_PERMANENT];
  for (const status of reopenable) {
    it(`${status} is reopened (RECEIVED, error cleared) and sent again`, async () => {
      const s = setup();
      s.cases.seed(
        kycCase({
          internalRequestStatus: status,
          retryCount: 2,
          lastErrorCode: 'OLD',
          lastErrorMessage: 'old',
        }),
      );
      const seen: unknown[] = [];
      const reopen = s.cases.reopenForRetry.bind(s.cases);
      s.cases.reopenForRetry = async (id, type, statuses) => {
        seen.push(statuses);
        return reopen(id, type, statuses);
      };
      s.reis.answer(answer(ReisOnboardingStatus.PENDING));

      const result = onboarded(await s.workflow.submit(request(), { seqNo: 1 }));

      assert.deepEqual(seen, [reopenable]);
      assert.equal(s.reis.sent.length, 1);
      assert.equal(result.kycCase.internalRequestStatus, S.REIS_PENDING);
      assert.equal(result.kycCase.retryCount, 2);
      assert.equal(result.kycCase.lastErrorCode, null);
    });
  }

  it('IN_PROGRESS when the case changed before it could be reopened', async () => {
    const s = setup();
    const existing = s.cases.seed(kycCase({ internalRequestStatus: S.FAILED_RETRYABLE }));
    s.cases.reopenForRetry = async () => {
      s.cases.seed({ ...existing, internalRequestStatus: S.SUBMITTED_TO_REIS });
      return null;
    };

    const result = await s.workflow.submit(request(), { seqNo: 1 });

    assert.equal(result.outcome, 'DUPLICATE');
    assert.equal(result.outcome === 'DUPLICATE' && result.reason, 'IN_PROGRESS');
    assert.equal(s.reis.sent.length, 0);
  });

  it('a concurrent create loses to the winner (DUPLICATE of the winner); none found = the CIF is another KYC (IDENTITY)', async () => {
    const s = setup();
    s.cases.create = async (input) => {
      s.cases.seed(kycCase({ internalRequestStatus: S.REIS_PENDING }));
      throw new DuplicateKycCaseError(input.kycRefNo, input.reisSystemId ?? input.kycRefNo);
    };
    const result = await s.workflow.submit(request(), { seqNo: 1 });
    assert.equal(result.outcome === 'DUPLICATE' && result.reason, 'AWAITING_FINAL_STATUS');
    assert.equal(s.reis.sent.length, 0);

    const lost = setup();
    lost.cases.create = async (input) => {
      throw new DuplicateKycCaseError(input.kycRefNo, CIF);
    };
    const conflict = failed(await lost.workflow.submit(request(), { seqNo: 1 }));
    assert.equal(conflict.code, 'CIF_LINKED_TO_ANOTHER_KYC');
    assert.equal(lost.reis.sent.length, 0);
  });
});

describe('KycWorkflow.submit: amendments (higher SEQ_NO)', () => {
  beforeEach(() => logs.clear());

  it('replaces a closed revision: same case, new SEQ_NO, revision count + 1, sent', async () => {
    const s = setup();
    s.cases.seed(
      kycCase({
        internalRequestStatus: S.FINALIZED,
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        finalStatus: ReisFinalStatus.CUSTOMER,
        flexcubeUpdateStatus: FlexcubeUpdateStatus.APPLIED,
        reisId: '247',
      }),
    );
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 2 }));

    assert.deepEqual(s.cases.calls, [
      'findByKycRefNo',
      'reopenForAmendment',
      'updateInternalStatus',
      'recordOnboardingResult',
      'recordFlexcubeUpdateResult',
    ]);
    assert.equal(result.kycCase.seqNo, 2);
    assert.equal(result.kycCase.revisionCount, 2);
    assert.equal(result.kycCase.flexcubeUpdateStatus, FlexcubeUpdateStatus.APPLIED);
    assert.equal(result.kycCase.flexcubeUpdateAttemptCount, 1);
    assert.deepEqual(
      s.updater.updates.map((u) => u.seqNo),
      [2],
    );
  });

  it('a revision still open at REIS is not replaced (DUPLICATE)', async () => {
    const s = setup();
    s.cases.seed(
      kycCase({
        internalRequestStatus: S.REIS_PENDING,
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
      }),
    );

    const result = await s.workflow.submit(request(), { seqNo: 2 });

    assert.equal(result.outcome === 'DUPLICATE' && result.reason, 'AWAITING_FINAL_STATUS');
    assert.equal(s.cases.all()[0].seqNo, 1);
    assert.equal(s.reis.sent.length, 0);
  });

  it('an invalid amendment never touches the previous revision', async () => {
    const s = setup();
    const previous = s.cases.seed(
      kycCase({ internalRequestStatus: S.REIS_CLEAN, finalStatus: ReisFinalStatus.CUSTOMER }),
    );

    const result = failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 2 }));

    assert.equal(result.code, 'MISSING_REQUIRED_FIELD');
    assert.equal(result.persistedStatus, S.VALIDATION_FAILED);
    assert.deepEqual(result.kycCase, previous);
    assert.deepEqual(s.cases.calls, ['findByKycRefNo']);
    assert.deepEqual(s.cases.all(), [previous]);
  });
});

describe('KycWorkflow.submit: validation before REIS', () => {
  beforeEach(() => logs.clear());

  it('a missing field: FAILED (VALIDATION), case stored VALIDATION_FAILED, REIS never called', async () => {
    const s = setup();

    const result = failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 5 }));

    const [stored] = s.cases.all();
    assert.deepEqual(
      { ...result, kycCase: undefined },
      {
        outcome: 'FAILED',
        stage: 'VALIDATION',
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Required field "BIRTH_DATE" is missing or blank',
        requestMayHaveReachedReis: false,
        persistedStatus: S.VALIDATION_FAILED,
        kycCase: undefined,
      },
    );
    assert.deepEqual(result.kycCase, stored);
    assert.equal(stored.internalRequestStatus, S.VALIDATION_FAILED);
    assert.equal(stored.lastErrorCode, 'MISSING_REQUIRED_FIELD');
    assert.equal(stored.reisSystemId, CIF);
    // the submission's SEQ_NO and CIF: corrected data of this revision is a retry, not an amendment (next tests)
    assert.equal(stored.seqNo, 5);
    assert.equal(stored.customerNo, CIF);
    assert.equal(stored.revisionCount, 1);
    assert.equal(s.reis.sent.length, 0);
    assert.deepEqual(logs.of('kyc.submission.failed')[0].persistedStatus, 'VALIDATION_FAILED');
  });

  it('the same failure of the same revision is logged once (warn), then at debug; a new failure is logged again', async () => {
    const s = setup();
    logs.clear();
    await s.workflow.submit(request(withoutBirthDate), { seqNo: 5 });
    await s.workflow.submit(request(withoutBirthDate), { seqNo: 5 });
    await s.workflow.submit(request(withoutBirthDate), { seqNo: 5 });
    const levels = () =>
      logs
        .all()
        .filter((e) => (e.message as { event?: string })?.event === 'kyc.submission.failed')
        .map((e) => [e.level, (e.message as { repeated?: boolean }).repeated]);
    assert.deepEqual(levels(), [
      ['warn', false],
      ['debug', true],
      ['debug', true],
    ]);
    await s.workflow.submit(request(withoutBirthDate), { seqNo: 6 });
    assert.deepEqual(levels().at(-1), ['warn', false], 'another revision');
  });

  it('corrected data of the same revision (SEQ_NO > 1) is a retry of that case: one revision, callback applied', async () => {
    const s = setup();
    failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 4 }));
    s.cases.calls.length = 0;
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 4 }));

    assert.deepEqual(s.cases.calls, [
      'findByKycRefNo',
      'reopenForRetry',
      'updateInternalStatus',
      'recordOnboardingResult',
    ]);
    assert.equal(s.cases.all().length, 1);
    assert.equal(result.kycCase.seqNo, 4);
    assert.equal(result.kycCase.revisionCount, 1);
    assert.equal(result.kycCase.customerNo, CIF);
    assert.equal(s.reis.sent.length, 1);
    // one revision ever sent under the CIF: the REIS callback has a single origin and is applied
    assert.equal(
      (await s.cases.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER)).outcome,
      'APPLIED',
    );
  });

  it('a HIGHER SEQ_NO after a validation failure is an amendment that does not count the unsent revision: its PENDING callback is applied', async () => {
    const s = setup();
    failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 4 }));
    s.cases.calls.length = 0;
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 5 }));

    assert.equal(s.cases.calls[1], 'reopenForAmendment');
    assert.equal(result.kycCase.seqNo, 5);
    // REIS never saw SEQ_NO 4: one revision ever sent under the CIF, so the callback has a single origin
    assert.equal(result.kycCase.revisionCount, 1);
    assert.equal(
      (await s.cases.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER)).outcome,
      'APPLIED',
    );
  });

  it('a case stored before the bug 1 fix (SEQ_NO 1 for revision 4): the corrected send is an amendment that does not count the unsent revision', async () => {
    const legacy = () =>
      kycCase({ internalRequestStatus: S.VALIDATION_FAILED, customerNo: null, seqNo: 1 });

    const s = setup();
    s.cases.seed(legacy());
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));
    const sent = onboarded(await s.workflow.submit(request(), { seqNo: 4 }));
    assert.equal(sent.kycCase.revisionCount, 1);
    assert.equal(
      (await s.cases.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER)).outcome,
      'APPLIED',
    );

    // repaired by hand before the corrected data is sent: seq_no = the staging SEQ_NO of the failed revision
    const repaired = setup();
    repaired.cases.seed({ ...legacy(), seqNo: 4 });
    repaired.reis.answer(answer(ReisOnboardingStatus.PENDING));
    const retried = onboarded(await repaired.workflow.submit(request(), { seqNo: 4 }));
    assert.equal(retried.kycCase.revisionCount, 1);
    assert.equal(retried.kycCase.customerNo, CIF);
    assert.equal(
      (await repaired.cases.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER)).outcome,
      'APPLIED',
    );
  });

  it('a revision that may have reached REIS (uncertain delivery) still counts when its retry fails validation', async () => {
    const s = setup();
    s.reis.answer(new ReisTimeoutError('searchOnboardCustomer', 30000));
    assert.equal(
      failed(await s.workflow.submit(request(), { seqNo: 4 })).persistedStatus,
      S.DELIVERY_UNCERTAIN,
    );
    // the retry of the same revision: its data is invalid now
    failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 4 }));
    s.reis.answer(answer(ReisOnboardingStatus.PENDING));

    const result = onboarded(await s.workflow.submit(request(), { seqNo: 5 }));

    // counted as a second revision; REIS decides on the customer as it holds it now (its latest data), so the
    // callback applies to SEQ_NO 5, the one revision waiting for a decision (02/12/2026, trigger R)
    assert.equal(result.kycCase.revisionCount, 2);
    const applied = await s.cases.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER);
    assert.equal(applied.outcome, 'APPLIED');
    assert.equal(applied.kycCase?.seqNo, 5);
  });

  const invalid: [string, (r: FlexcubeCustomerRequest) => void, string, string][] = [
    [
      'an unmapped reference value (the value is never repeated)',
      (r) => (r.individual!.PROFESSION = 'Secretvalue'),
      'UNMAPPED_REFERENCE',
      'No active PROFESSION mapping for a submitted value',
    ],
    [
      'a non-Latin name',
      (r) => (r.individual!.FIRST_NAME = 'Test9name'),
      'INVALID_FIELD_VALUE',
      'Invalid value for "FIRST_NAME": must use Latin letters only (A-Z, space, dot, hyphen, apostrophe)',
    ],
    [
      'a bad Y/N flag',
      (r) => (r.PEP = 'yes'),
      'INVALID_FIELD_VALUE',
      'Invalid value for "PEP": expected Y or N',
    ],
    [
      'a date that is not YYYY-MM-DD',
      (r) => (r.individual!.BIRTH_DATE = '31/01/1990'),
      'INVALID_FIELD_VALUE',
      'Invalid value for "BIRTH_DATE": date could not be normalized to YYYY-MM-DD',
    ],
    [
      'an income that is not a number',
      (r) => (r.individual!.MONTHLY_INCOME = '1.500,00' as unknown as number),
      'INVALID_FIELD_VALUE',
      'Invalid value for "MONTHLY_INCOME": not a valid finite number',
    ],
  ];
  for (const [name, change, code, message] of invalid) {
    it(`${name}: ${code}`, async () => {
      const s = setup();
      const result = failed(await s.workflow.submit(request(change), { seqNo: 1 }));
      assert.equal(result.code, code);
      assert.equal(result.message, message);
      assert.equal(result.stage, 'VALIDATION');
      assert.equal(s.cases.all()[0].internalRequestStatus, S.VALIDATION_FAILED);
      assert.equal(s.reis.sent.length, 0);
      assert.ok(!logs.text().includes('Secretvalue'));
    });
  }

  it('a missing CIF: FAILED, and no case can be created (no identity)', async () => {
    const s = setup();
    const result = failed(
      await s.workflow.submit(
        request((r) => delete r.CUSTOMER_NO),
        { seqNo: 1 },
      ),
    );

    assert.equal(result.code, 'MISSING_REQUIRED_FIELD');
    assert.equal(result.message, 'FLEXCUBE CIF (CUSTOMER_NO) is required before REIS submission');
    assert.equal(result.kycCase, null);
    assert.deepEqual(s.cases.calls, ['findByKycRefNo']);
  });

  it('a missing KYC_REF_NO: FAILED without touching the repository', async () => {
    const s = setup();
    const result = failed(
      await s.workflow.submit(
        request((r) => (r.KYC_REF_NO = ' ')),
        { seqNo: 1 },
      ),
    );

    assert.equal(result.message, 'Required field "KYC_REF_NO" is missing or blank');
    assert.equal(result.kycCase, null);
    assert.deepEqual(s.cases.calls, []);
  });

  it('an unknown customer type: FAILED, no case', async () => {
    const s = setup();
    const result = failed(
      await s.workflow.submit(
        request((r) => (r.CUSTOMER_TYPE = 'OTHER' as FlexcubeCustomerRequest['CUSTOMER_TYPE'])),
        { seqNo: 1 },
      ),
    );
    assert.equal(
      result.message,
      'Invalid value for "CUSTOMER_TYPE": expected INDIVIDUAL or CORPORATE',
    );
    assert.equal(result.kycCase, null);
    assert.deepEqual(s.cases.all(), []);
  });

  it('owners: systemId = own identifier (no CIF prefix): passport when no national id, TIN for a company; missing or repeated refused', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    onboarded(await s.workflow.submit(corporateRequest(), { seqNo: 1 }));
    const relations = (s.reis.sent[0].payload as { relations: { systemId: string }[] }).relations;
    assert.deepEqual(
      relations.map((r) => r.systemId),
      ['P0000002', 'TR-0002'],
    );

    const cases: [string, (r: FlexcubeCustomerRequest) => void, string, string][] = [
      [
        'individual owner without passport',
        (r) => (r.corporate!.RELATED_PARTIES![0].PASSPORT_NUMBER = undefined),
        'MISSING_REQUIRED_FIELD',
        'RELATED_PARTIES[0].PASSPORT_NUMBER',
      ],
      [
        'company owner without TIN',
        (r) => (r.corporate!.RELATED_PARTIES![1].TIN = undefined),
        'MISSING_REQUIRED_FIELD',
        'RELATED_PARTIES[1].TIN',
      ],
      [
        'two owners with the same passport',
        (r) =>
          r.corporate!.RELATED_PARTIES!.push({
            ...r.corporate!.RELATED_PARTIES![0],
            KYC_ID: CORPORATE_KYC_REF,
          }),
        'INVALID_FIELD_VALUE',
        'duplicate within the same company',
      ],
    ];
    for (const [name, change, code, text] of cases) {
      const t = setup();
      const request = corporateRequest();
      change(request);
      const result = failed(await t.workflow.submit(request, { seqNo: 1 }));
      assert.equal(result.code, code, name);
      assert.ok(result.message.includes(text), `${name}: ${result.message}`);
      assert.equal(t.reis.sent.length, 0, name);
    }
  });

  it('owners: the national id comes first (Abhilash 22/12/2026); blank falls back to the passport', async () => {
    const ids = async (change: (r: FlexcubeCustomerRequest) => void) => {
      const s = setup();
      s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
      const request = corporateRequest();
      change(request);
      onboarded(await s.workflow.submit(request, { seqNo: 1 }));
      return s.reis.relations.map((r) => r.systemId);
    };
    assert.deepEqual(
      await ids((r) => (r.corporate!.RELATED_PARTIES![0].NATIONAL_ID = ' 119800000001 ')),
      ['119800000001', 'TR-0002'],
    );
    assert.deepEqual(await ids((r) => (r.corporate!.RELATED_PARTIES![0].NATIONAL_ID = '   ')), [
      'P0000002',
      'TR-0002',
    ]);
  });

  it("owners: an id equal to the company's own systemId, or two owners with one national id, is refused", async () => {
    for (const [change, text] of [
      [
        (r: FlexcubeCustomerRequest) => (r.corporate!.RELATED_PARTIES![1].TIN = r.CUSTOMER_NO),
        "company's own systemId",
      ],
      [
        (r: FlexcubeCustomerRequest) => {
          const [ceo] = r.corporate!.RELATED_PARTIES!;
          ceo.NATIONAL_ID = '119800000001';
          r.corporate!.RELATED_PARTIES!.push({ ...ceo, KYC_ID: '9', PASSPORT_NUMBER: 'P0000009' });
        },
        'duplicate within the same company',
      ],
    ] as const) {
      const t = setup();
      const request = corporateRequest();
      change(request);
      const result = failed(await t.workflow.submit(request, { seqNo: 1 }));
      assert.equal(result.code, 'INVALID_FIELD_VALUE');
      assert.ok(result.message.includes(text), result.message);
      assert.equal(t.reis.calls.length, 0);
    }
  });

  it('owners recorded with the company KYC as KYC_ID are accepted', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    const request = corporateRequest();
    for (const p of request.corporate!.RELATED_PARTIES!) p.KYC_ID = CORPORATE_KYC_REF;
    onboarded(await s.workflow.submit(request, { seqNo: 1 }));
    assert.equal(s.reis.sent.length, 1);
  });

  it('records a validation failure on an existing retryable case', async () => {
    const s = setup();
    s.cases.seed(kycCase({ internalRequestStatus: S.FAILED_RETRYABLE, retryCount: 1 }));

    failed(
      await s.workflow.submit(
        request((r) => (r.PEP = 'X')),
        { seqNo: 1 },
      ),
    );

    assert.deepEqual(s.cases.calls, ['findByKycRefNo', 'recordValidationFailure']);
    assert.equal(s.cases.all()[0].internalRequestStatus, S.VALIDATION_FAILED);
    assert.equal(s.cases.all()[0].retryCount, 1);
  });

  it('rejects a SEQ_NO that is not a positive integer (a caller bug)', async () => {
    const s = setup();
    for (const seqNo of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(
        s.workflow.submit(request(), { seqNo }),
        /Internal error: seqNo must be a positive integer/,
      );
    }
    assert.deepEqual(s.cases.calls, []);
  });

  it('rethrows an unexpected mapping error (a bug) without storing anything', async () => {
    const s = setup();
    const { transformer } = realMapping();
    const workflow = new KycWorkflow(
      {
        map: () => {
          throw new TypeError('bug');
        },
      },
      transformer,
      s.cases,
      s.reis,
      s.updater,
    );
    await assert.rejects(workflow.submit(request(), { seqNo: 1 }), TypeError);
    assert.deepEqual(s.cases.calls, ['findByKycRefNo']);
  });

  it('refuses to send when the REIS systemId does not match the submission CIF (internal guard)', async () => {
    const s = setup();
    const { mapper, transformer } = realMapping();
    const workflow = new KycWorkflow(
      { map: (r) => ({ ...mapper.map(r), customerNo: '00099999' }) },
      transformer,
      s.cases,
      s.reis,
      s.updater,
    );
    await assert.rejects(
      workflow.submit(request(), { seqNo: 1 }),
      /Internal error: REIS systemId does not match the submission identity/,
    );
    assert.deepEqual(s.cases.all(), []);
    assert.equal(s.reis.sent.length, 0);
  });
});

describe('KycWorkflow.submit: REIS client failures', () => {
  beforeEach(() => logs.clear());

  const failures: [ReisClientError, string, string, KycRequestStatus, boolean, number][] = [
    [
      new ReisAuthenticationError('authenticate', 401),
      'REIS_AUTH_REJECTED',
      'REIS rejected authentication during authenticate (HTTP 401)',
      S.FAILED_RETRYABLE,
      false,
      1,
    ],
    [
      new ReisNetworkError('searchOnboardCustomer', 'ECONNREFUSED', false),
      'REIS_ONBOARDING_NETWORK_ERROR',
      'REIS searchOnboardCustomer network failure (ECONNREFUSED)',
      S.FAILED_RETRYABLE,
      false,
      1,
    ],
    [
      new ReisTimeoutError('searchOnboardCustomer', 30000),
      'REIS_ONBOARDING_TIMEOUT',
      'REIS searchOnboardCustomer timed out after 30000 ms',
      S.DELIVERY_UNCERTAIN,
      true,
      0,
    ],
    [
      new ReisMalformedResponseError('searchOnboardCustomer', 'empty body'),
      'REIS_ONBOARDING_MALFORMED_RESPONSE',
      'Malformed REIS searchOnboardCustomer response: empty body',
      S.DELIVERY_UNCERTAIN,
      true,
      0,
    ],
    [
      new ReisHttpStatusError('searchOnboardCustomer', 422, undefined, {
        body: 'code=E42',
        truncated: false,
      }),
      'REIS_ONBOARDING_HTTP_ERROR',
      'REIS searchOnboardCustomer returned HTTP 422: code=E42',
      S.FAILED_PERMANENT,
      true,
      0,
    ],
  ];
  for (const [error, code, message, persisted, reached, retryCount] of failures) {
    it(`${error.name} (${error.operation}) -> ${code}, case ${persisted}`, async () => {
      const s = setup();
      s.reis.answer(error);

      const result = failed(await s.workflow.submit(request(), { seqNo: 1 }));

      const [stored] = s.cases.all();
      assert.equal(result.code, code);
      assert.equal(result.message, message);
      assert.equal(stored.lastErrorMessage, message);
      assert.equal(result.persistedStatus, persisted);
      assert.equal(result.requestMayHaveReachedReis, reached);
      assert.deepEqual(result.reisRequest, expectedIndividualReisRequest());
      assert.deepEqual(result.kycCase, stored);
      assert.equal(stored.internalRequestStatus, persisted);
      assert.equal(stored.lastErrorCode, code);
      assert.equal(stored.retryCount, retryCount);
      assert.equal(stored.reisOnboardingStatus, null);
      assert.deepEqual(s.updater.updates, []);
    });
  }

  it('an unexpected client error is recorded as DELIVERY_UNCERTAIN and rethrown', async () => {
    const s = setup();
    s.reis.answer(new TypeError('socket hang up'));

    await assert.rejects(s.workflow.submit(request(), { seqNo: 1 }), TypeError);

    const [stored] = s.cases.all();
    assert.equal(stored.internalRequestStatus, S.DELIVERY_UNCERTAIN);
    assert.equal(stored.lastErrorCode, 'UNEXPECTED_ERROR');
    assert.equal(stored.lastErrorMessage, 'Unexpected error while calling REIS');
  });
});

describe('KycWorkflow.storedAnswer and preview', () => {
  it('storedAnswer: REIS onboarding answer of exactly this revision, or null', async () => {
    const s = setup();
    assert.equal(await s.workflow.storedAnswer(KYC_REF, 1), null);
    const kept: KycCase = s.cases.seed(
      kycCase({
        seqNo: 3,
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        riskCalculationId: '9001',
        reisId: '247',
      }),
    );
    assert.equal(await s.workflow.storedAnswer(KYC_REF, 2), null);
    assert.deepEqual(await s.workflow.storedAnswer(KYC_REF, 3), {
      status: 'PENDING',
      riskCalculationId: '9001',
      reisId: '247',
      restoredFromCase: true,
    });
    s.cases.seed({ ...kept, reisOnboardingStatus: null });
    assert.equal(await s.workflow.storedAnswer(KYC_REF, 3), null);
  });

  it('preview: the REIS body (systemId = CIF) without storing or sending anything', async () => {
    const s = setup();
    assert.deepEqual(await s.workflow.preview(request()), expectedIndividualReisRequest());
    await assert.rejects(s.workflow.preview(request(withoutBirthDate)), MissingRequiredFieldError);
    assert.deepEqual(s.cases.calls, []);
    assert.equal(s.reis.sent.length, 0);
  });
});

describe('KycWorkflow.submit: one CIF, two KYC_REF_NO (UAT1 22/12/2026)', () => {
  beforeEach(() => logs.clear());

  it('a second KYC for a CIF already sent under another KYC: IDENTITY, permanent, REIS never called', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    onboarded(await s.workflow.submit(request(), { seqNo: 1 }));
    const calls = s.reis.calls.length;

    const other = request((r) => (r.KYC_REF_NO = 'KYC-T-OTHER'));
    const result = failed(await s.workflow.submit(other, { seqNo: 1 }));
    assert.equal(result.stage, 'IDENTITY');
    assert.equal(result.code, 'CIF_LINKED_TO_ANOTHER_KYC');
    assert.equal(result.persistedStatus, KycRequestStatus.FAILED_PERMANENT);
    assert.equal(result.requestMayHaveReachedReis, false);
    assert.equal(s.reis.calls.length, calls, 'nothing sent');
    assert.equal(s.cases.all().length, 1, 'the first case is untouched');
    const logged = logs.of('kyc.submission.failed')[0];
    assert.equal(logged.kycRefNo, 'KYC-T-OTHER');
    assert.equal(logged.seqNo, 1);
  });

  it('the same KYC with bad data: reported under its own KYC_REF_NO, no case created over the other one', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    onboarded(await s.workflow.submit(request(), { seqNo: 1 }));
    const bad = request((r) => {
      r.KYC_REF_NO = 'KYC-T-OTHER';
      withoutBirthDate(r);
    });
    const result = failed(await s.workflow.submit(bad, { seqNo: 1 }));
    assert.equal(result.stage, 'VALIDATION');
    assert.equal(s.cases.all().length, 1);
    assert.equal(logs.of('kyc.submission.failed')[0].kycRefNo, 'KYC-T-OTHER');
  });

  it('a rejected amendment is logged with its KYC_REF_NO and SEQ_NO, once', async () => {
    const s = setup();
    s.reis.answer(answer(ReisOnboardingStatus.CLEAN));
    onboarded(await s.workflow.submit(request(), { seqNo: 1 }));
    for (let i = 0; i < 2; i++)
      failed(await s.workflow.submit(request(withoutBirthDate), { seqNo: 2 }));
    const entries = logs
      .all()
      .filter((e) => (e.message as { event?: string })?.event === 'kyc.submission.failed');
    assert.deepEqual(
      entries.map((e) => [
        (e.message as { kycRefNo?: string }).kycRefNo,
        (e.message as { seqNo?: number }).seqNo,
        e.level,
      ]),
      [
        [KYC_REF, 2, 'warn'],
        [KYC_REF, 2, 'debug'],
      ],
    );
  });
});
