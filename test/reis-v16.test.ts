/**
 * REIS V1.6 relations (Vneuron 21/12 and 22/12/2026): related parties in their own calls before the customer,
 * relationships ended before a revision that no longer holds them, the inline V1.5 shape never sent.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import {
  corporateRequest,
  CORPORATE_CIF,
  expectedCorporateReisRequest,
  individualRequest,
} from './support/builders';
import { FakeReis, RecordingStatusUpdater, realWorkflow } from './support/fakes';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { KycRequestStatus } from '../src/common/kyc-status';
import { SubmissionFailed, SubmissionOnboarded } from '../src/kyc/kyc-submission.result';
import { ReisHttpStatusError, ReisNetworkError, ReisTimeoutError } from '../src/reis/reis.errors';
import { localDate, removedRelations, toV16Calls } from '../src/reis/reis-v16';
import { ReisOnboardingStatus } from '../src/reis/reis-status';
import { ReisOnboardingRequest } from '../src/reis/dto';
import { relationEndDate } from '../src/kyc/kyc.workflow';

const PENDING = { status: ReisOnboardingStatus.PENDING, reisId: 1, riskCalculationId: 1 } as never;
const plan = () => expectedCorporateReisRequest() as unknown as ReisOnboardingRequest;
const CEO = 'P0000002';
const OWNER = 'TR-0002';
const TODAY = localDate(new Date());

function setup() {
  const cases = new InMemoryKycCaseRepository();
  const reis = new FakeReis();
  const workflow = realWorkflow({ cases, reis, updater: new RecordingStatusUpdater() });
  return { cases, reis, workflow };
}

/** The company's previous answered plan without / with other relations. */
const previous = (relations: { systemId: string; relationshipId: number }[]) =>
  JSON.stringify({
    ...plan(),
    relations: relations.map((r) => ({ ...r, formId: 3, items: {}, systemName: 'FLEXCUBE' })),
  });

describe('REIS V1.6: the calls', () => {
  beforeEach(() => logs.clear());

  it('toV16Calls: relation calls carry their data, the customer call references only', () => {
    const calls = toV16Calls(plan());
    assert.deepEqual(
      calls.relations.map((r) => [r.systemId, r.formId, Object.keys(r).sort()]),
      [
        [CEO, 3, ['formId', 'items', 'systemId', 'systemName']],
        [OWNER, 4, ['formId', 'items', 'systemId', 'systemName']],
      ],
    );
    assert.deepEqual(calls.customer.relations, [
      { systemName: 'FLEXCUBE', systemId: CEO, relationshipId: 3, items: {} },
      { systemName: 'FLEXCUBE', systemId: OWNER, relationshipId: 7, items: {} },
    ]);
    assert.ok(
      !JSON.stringify(calls.customer).includes('first_name'),
      'no relation data inside the customer call (V1.5 shape is obsolete)',
    );
  });

  it('an individual: one customer call, no relation call', async () => {
    const s = setup();
    s.reis.answer(PENDING);
    await s.workflow.submit(individualRequest(), { seqNo: 1 });
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['C'],
    );
    assert.deepEqual(s.reis.sent[0].payload.relations, []);
  });

  it('a related party refused (422): the company is not sent, the revision waits for corrected data', async () => {
    const s = setup();
    s.reis.relationFailures.push(
      undefined,
      new ReisHttpStatusError('searchOnboardRelation', 422, undefined, {
        contentType: 'application/json',
        body: 'errorCode=E1',
        truncated: false,
      }),
    );
    const r = (await s.workflow.submit(corporateRequest(), { seqNo: 1 })) as SubmissionFailed;
    assert.equal(r.outcome, 'FAILED');
    assert.equal(r.stage, 'REIS_RELATION');
    assert.equal(r.code, 'REIS_RELATION_HTTP_ERROR');
    assert.equal(r.persistedStatus, KycRequestStatus.FAILED_PERMANENT);
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['R', 'R'],
    );
    assert.equal(s.reis.sent.length, 0);
  });

  it('a related party times out: uncertain, sent again later like the customer (REIS updates, never duplicates)', async () => {
    const s = setup();
    s.reis.relationFailures.push(new ReisTimeoutError('searchOnboardRelation', 30000));
    const r = (await s.workflow.submit(corporateRequest(), { seqNo: 1 })) as SubmissionFailed;
    assert.equal(r.stage, 'REIS_RELATION');
    assert.equal(r.code, 'REIS_RELATION_TIMEOUT');
    assert.equal(r.persistedStatus, KycRequestStatus.DELIVERY_UNCERTAIN);

    // the poller sends the revision again: every relation again, same systemIds, then the company
    s.reis.answer(PENDING);
    const again = (await s.workflow.submit(corporateRequest(), {
      seqNo: 1,
    })) as SubmissionOnboarded;
    assert.equal(again.outcome, 'ONBOARDED');
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['R', 'R', 'R', 'C'],
    );
    assert.deepEqual(
      s.reis.relations.map((x) => x.systemId),
      [CEO, CEO, OWNER],
    );
  });

  it('a related party that could not be reached (connection refused): retryable, nothing reached REIS', async () => {
    const s = setup();
    s.reis.relationFailures.push(
      new ReisNetworkError('searchOnboardRelation', 'ECONNREFUSED', false),
    );
    const r = (await s.workflow.submit(corporateRequest(), { seqNo: 1 })) as SubmissionFailed;
    assert.equal(r.persistedStatus, KycRequestStatus.FAILED_RETRYABLE);
    assert.equal(r.code, 'REIS_RELATION_NETWORK_ERROR');
  });

  it('the company call fails after its relations: sent again in full (relations updated, not duplicated)', async () => {
    const s = setup();
    s.reis.answer(new ReisTimeoutError('searchOnboardCustomer', 30000), PENDING);
    const r = (await s.workflow.submit(corporateRequest(), { seqNo: 1 })) as SubmissionFailed;
    assert.equal(r.stage, 'REIS_ONBOARDING');
    assert.equal(r.persistedStatus, KycRequestStatus.DELIVERY_UNCERTAIN);
    await s.workflow.submit(corporateRequest(), { seqNo: 1 });
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['R', 'R', 'C', 'R', 'R', 'C'],
    );
    assert.equal(s.reis.sent[0].payload.systemId, s.reis.sent[1].payload.systemId);
  });
});

describe('REIS V1.6: customer_type (document of 23/12/2026)', () => {
  beforeEach(() => logs.clear());

  it('"customer" for the customer call (individual and company), the FLEXCUBE relationship name for each related party call', async () => {
    const s = setup();
    s.reis.answer(PENDING);
    await s.workflow.submit(corporateRequest(), { seqNo: 1 });
    const sent = s.reis.calls.map((c) => {
      const p = c.payload as { formId: number; items: { customer_type?: string } };
      return [c.kind, p.formId, p.items.customer_type];
    });
    assert.deepEqual(sent, [
      ['R', 3, 'CEO'],
      ['R', 4, 'OWNER'],
      ['C', 2, 'customer'],
    ]);
    const customer = s.reis.calls[2].payload as { relations: { items: object }[] };
    assert.ok(customer.relations.every((r) => Object.keys(r.items).length === 0));

    const i = setup();
    i.reis.answer(PENDING);
    await i.workflow.submit(individualRequest(), { seqNo: 1 });
    const one = i.reis.calls[0].payload as { formId: number; items: { customer_type?: string } };
    assert.deepEqual([one.formId, one.items.customer_type], [1, 'customer']);
  });
});

describe('REIS V1.6: a resend carries the same identities (REIS updates, never duplicates)', () => {
  beforeEach(() => logs.clear());

  it('after an uncertain send: same systemName and systemId for the company, each party and each reference', async () => {
    const s = setup();
    s.reis.answer(new ReisTimeoutError('searchOnboardCustomer', 30000), PENDING);
    await s.workflow.submit(corporateRequest(), { seqNo: 1 });
    await s.workflow.submit(corporateRequest(), { seqNo: 1 });

    const ids = (p: { systemName: string; systemId: string }) => `${p.systemName}|${p.systemId}`;
    const [first, second] = s.reis.sent.map((c) => c.payload);
    assert.equal(ids(first), ids(second));
    assert.equal(first.systemName, 'FLEXCUBE');
    assert.deepEqual(second.relations, first.relations, 'references identical');
    const half = s.reis.relations.length / 2;
    assert.deepEqual(
      s.reis.relations.slice(half).map(ids),
      s.reis.relations.slice(0, half).map(ids),
    );
    // every reference points at a party sent in the same pass
    const sentParties = new Set(s.reis.relations.slice(half).map(ids));
    for (const ref of second.relations ?? []) assert.ok(sentParties.has(ids(ref)));
  });
});

describe('REIS V1.6: removed relationships', () => {
  beforeEach(() => logs.clear());

  it('an owner removed since the last answered revision: disabled FIRST, then relations, then the company', async () => {
    const s = setup();
    s.reis.answer(PENDING);
    await s.workflow.submit(corporateRequest(), {
      seqNo: 2,
      previousRequest: previous([
        { systemId: CEO, relationshipId: 3 },
        { systemId: OWNER, relationshipId: 7 },
        { systemId: 'GONE-1', relationshipId: 8 },
      ]),
    });
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['D', 'R', 'R', 'C'],
    );
    assert.deepEqual(s.reis.disabled[0], [
      {
        comment: 'Disable relation from FLEXCUBE system',
        ownerSystemId: CORPORATE_CIF,
        ownerSystemName: 'FLEXCUBE',
        relatedSystemId: 'GONE-1',
        relatedSystemName: 'FLEXCUBE',
        relationEndDate: TODAY,
        relationShipIds: [8],
      },
    ]);
    assert.ok(
      !s.reis.sent[0].payload.relations.some((r) => r.systemId === 'GONE-1'),
      'the new revision does not hold it',
    );
  });

  it('relationEndDate = the revision date in FLEXCUBE (KYC_CHANGE_DATE), today only when FLEXCUBE gave none', async () => {
    const s = setup();
    s.reis.answer(PENDING);
    const request = corporateRequest();
    request.corporate!.KYC_CHANGE_DATE = '2026-05-31';
    await s.workflow.submit(request, {
      seqNo: 2,
      previousRequest: previous([
        { systemId: CEO, relationshipId: 3 },
        { systemId: OWNER, relationshipId: 7 },
        { systemId: 'GONE-1', relationshipId: 8 },
      ]),
    });
    assert.equal(s.reis.disabled[0][0].relationEndDate, '2026-05-31');
    assert.equal(logs.of('reis.relations.endDateFallback').length, 0);

    // no revision date from FLEXCUBE: today, and a warning to check it
    const t = setup();
    t.reis.answer(PENDING);
    await t.workflow.submit(corporateRequest(), {
      seqNo: 2,
      previousRequest: previous([
        { systemId: CEO, relationshipId: 3 },
        { systemId: OWNER, relationshipId: 7 },
        { systemId: 'GONE-1', relationshipId: 8 },
      ]),
    });
    assert.equal(t.reis.disabled[0][0].relationEndDate, TODAY);
    assert.equal(logs.of('reis.relations.endDateFallback').length, 1);
    assert.equal(logs.of('reis.relations.endDateFallback')[0].relations, 1);
    assert.ok(!logs.text().includes('GONE-1'), 'no relation id in the log');

    const at = new Date(2026, 11, 22, 10);
    assert.equal(relationEndDate('2026-05-31', at), '2026-05-31');
    for (const bad of [undefined, '', '31/05/2026', '2026-05-31T00:00:00']) {
      assert.equal(relationEndDate(bad, at), '2026-12-22', String(bad));
    }
  });

  it('owners sent before with the old <CIF>-<document> id: those relationships are ended, the parties sent with the new id', () => {
    const old = previous([
      { systemId: `${CORPORATE_CIF}-P0000002`, relationshipId: 3 },
      { systemId: `${CORPORATE_CIF}-TR-0002`, relationshipId: 7 },
    ]);
    const r = removedRelations(old, plan(), '2026-05-31');
    assert.equal(r.kind, 'REMOVED');
    assert.deepEqual(
      r.kind === 'REMOVED' ? r.disable.map((d) => [d.relatedSystemId, d.relationShipIds]) : [],
      [
        [`${CORPORATE_CIF}-P0000002`, [3]],
        [`${CORPORATE_CIF}-TR-0002`, [7]],
      ],
    );
    assert.deepEqual(
      toV16Calls(plan()).relations.map((x) => x.systemId),
      ['P0000002', 'TR-0002'],
    );
  });

  it('the disable call keeps the previous systemIds and always sends the current systemName (REIS is case-sensitive, all stored as FLEXCUBE)', () => {
    // a revision answered before 08/12/2026: systemName "Flexcube", old related id rule; Vneuron aligned these
    // customers to "FLEXCUBE" on 23/12/2026
    const old = JSON.stringify({
      ...plan(),
      systemName: 'Flexcube',
      relations: [
        { systemName: 'Flexcube', systemId: 'KYC1-KYC1', relationshipId: 7, formId: 4, items: {} },
      ],
    });
    const r = removedRelations(old, plan(), '2026-05-31');
    assert.equal(r.kind, 'REMOVED');
    assert.deepEqual(r.kind === 'REMOVED' ? r.disable : [], [
      {
        comment: 'Disable relation from FLEXCUBE system',
        ownerSystemId: CORPORATE_CIF,
        ownerSystemName: plan().systemName,
        relatedSystemId: 'KYC1-KYC1',
        relatedSystemName: plan().systemName,
        relationEndDate: '2026-05-31',
        relationShipIds: [7],
      },
    ]);
    assert.equal(plan().systemName, 'FLEXCUBE');
    // a relation stored without systemName: the current one too
    const noName = JSON.stringify({
      ...plan(),
      systemName: 'Flexcube',
      relations: [{ systemId: 'KYC1-KYC1', relationshipId: 7, formId: 4, items: {} }],
    });
    const n = removedRelations(noName, plan(), '2026-05-31');
    assert.equal(n.kind === 'REMOVED' ? n.disable[0].relatedSystemName : '', 'FLEXCUBE');
  });

  it('a relationship type removed from a party that stays: only that type is ended', () => {
    const r = removedRelations(
      previous([
        { systemId: CEO, relationshipId: 3 },
        { systemId: CEO, relationshipId: 8 },
        { systemId: OWNER, relationshipId: 7 },
      ]),
      plan(),
      '2026-12-22',
    );
    assert.equal(r.kind, 'REMOVED');
    if (r.kind === 'REMOVED') {
      assert.deepEqual(
        r.disable.map((d) => [d.relatedSystemId, d.relationShipIds]),
        [[CEO, [8]]],
      );
    }
  });

  it('nothing removed, or no previous revision: no disable call', async () => {
    assert.deepEqual(removedRelations(undefined, plan(), TODAY), { kind: 'NONE' });
    assert.deepEqual(
      removedRelations(
        previous([
          { systemId: CEO, relationshipId: 3 },
          { systemId: OWNER, relationshipId: 7 },
        ]),
        plan(),
        TODAY,
      ),
      { kind: 'NONE' },
    );
    // an individual's previous request (relations []) and a V1.5 request (inline data) both read fine
    assert.deepEqual(
      removedRelations(JSON.stringify({ ...plan(), relations: [] }), plan(), TODAY),
      { kind: 'NONE' },
    );
    assert.deepEqual(removedRelations(JSON.stringify(plan()), plan(), TODAY), { kind: 'NONE' });
  });

  it('previous request unreadable: nothing is guessed, nothing is sent, a person decides', async () => {
    const s = setup();
    const r = (await s.workflow.submit(corporateRequest(), {
      seqNo: 2,
      previousRequest: '{not json',
    })) as SubmissionFailed;
    assert.equal(r.code, 'PREVIOUS_REQUEST_UNREADABLE');
    assert.equal(r.persistedStatus, KycRequestStatus.FAILED_PERMANENT);
    assert.equal(s.reis.calls.length, 0);
    assert.equal(
      removedRelations(JSON.stringify({ relations: [{ systemId: 1 }] }), plan(), TODAY).kind,
      'UNREADABLE',
    );
  });

  it('the disable call fails: no relation and no company call; sent again in full later', async () => {
    const s = setup();
    s.reis.disableFailures.push(new ReisTimeoutError('disableRelations', 30000));
    const prev = previous([{ systemId: 'GONE-1', relationshipId: 7 }]);
    const r = (await s.workflow.submit(corporateRequest(), {
      seqNo: 2,
      previousRequest: prev,
    })) as SubmissionFailed;
    assert.equal(r.stage, 'REIS_DISABLE_RELATION');
    assert.equal(r.code, 'REIS_DISABLE_RELATION_TIMEOUT');
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['D'],
    );
    s.reis.answer(PENDING);
    await s.workflow.submit(corporateRequest(), { seqNo: 2, previousRequest: prev });
    assert.deepEqual(
      s.reis.calls.map((c) => c.kind),
      ['D', 'D', 'R', 'R', 'C'],
    );
  });

  it('logs carry no relation data', async () => {
    const s = setup();
    s.reis.answer(PENDING);
    await s.workflow.submit(corporateRequest(), { seqNo: 1 });
    for (const secret of ['Testceo', 'Testperson', 'P0000002'])
      assert.ok(!logs.text().includes(secret), secret);
  });
});
