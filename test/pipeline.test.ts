import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../src/common/kyc-status';
import {
  FlexcubeCustomerRequest,
  FlexcubeIndividualDto,
} from '../src/flexcube/dto/flexcube-customer.request';
import { CustomerTriggerSource } from '../src/flexcube/source/customer-trigger.source';
import { FlexcubeKycSource } from '../src/flexcube/source/flexcube-kyc-source';
import { StagingFlexcubeStatusUpdater } from '../src/flexcube/staging/staging-flexcube-status-updater';
import { StagingSubmissionRepository } from '../src/flexcube/staging/staging-submission.repository';
import { TriggerSyncService } from '../src/flexcube-sync/trigger-sync.service';
import {
  ReisAuthenticationError,
  ReisHttpStatusError,
  ReisTimeoutError,
} from '../src/reis/reis.errors';
import { ReisOnboardingStatus } from '../src/reis/reis-status';
import { CustomerStatusService } from '../src/webhook/customer-status.service';
import { BearerWebhookSecurityStrategy } from '../src/webhook/webhook-security';
import {
  CIF,
  expectedIndividualReisRequest,
  FIRST_NAME,
  individualRequest,
  KYC_REF,
  LAST_NAME,
  parsed,
  RM_EMAIL,
} from './support/builders';
import {
  FakeFlexcube,
  FakeKycSource,
  FakeStaging,
  FakeTriggerSource,
  FinalStatusSqlExecutor,
} from './support/fake-flexcube';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { FakeReis, InMemoryWebhookEvents, realWorkflow } from './support/fakes';

/**
 * End to end, offline: FLEXCUBE trigger / staging tables (in memory) -> TriggerSyncService -> the real KycWorkflow
 * (real mapper and transformer) -> fake REIS -> the real StagingFlexcubeStatusUpdater -> REIS callback through
 * CustomerStatusService.
 */
const TOKEN = 'test-only-webhook-token-0123456789abcdef';

function pipeline(modNo = 1) {
  const db = new FakeFlexcube();
  const details = new FakeKycSource(db);
  const cases = new InMemoryKycCaseRepository();
  const reis = new FakeReis();
  const updater = new StagingFlexcubeStatusUpdater(
    new FinalStatusSqlExecutor(db),
    'STTM_KYC_REIS_PAYLOAD_CUSTOM',
  );
  const staging = new FakeStaging(db);
  const sync = new TriggerSyncService(
    new FakeTriggerSource(db) as unknown as CustomerTriggerSource,
    details as unknown as FlexcubeKycSource,
    staging as unknown as StagingSubmissionRepository,
    realWorkflow({ cases, reis, updater }),
    {
      batchSize: 20,
      maxAttempts: 3,
      retryDelayMs: 60_000,
      recheckDelayMs: 300_000,
      cifAllowlist: new Set<string>(),
    },
  );
  const webhook = new CustomerStatusService(
    new BearerWebhookSecurityStrategy(TOKEN),
    cases,
    new InMemoryWebhookEvents(),
    updater,
  );
  const callback = async (body: object) =>
    (await webhook.handle({ headers: { authorization: `Bearer ${TOKEN}` }, body })).result;

  db.addCif(CIF, KYC_REF, { modNo });
  const setDetails = (change: (r: FlexcubeCustomerRequest) => void = () => {}) => {
    const request = individualRequest();
    delete request.CUSTOMER_NO; // FlexcubeKycSource does not read it; the poller adds the trigger CIF
    change(request);
    details.details.set(KYC_REF, request);
  };
  setDetails();
  const row = () => db.row(KYC_REF, modNo);
  const theCase = () => cases.all()[0];
  return { db, staging, cases, reis, sync, callback, setDetails, row, theCase };
}

const noBirthDate = (r: FlexcubeCustomerRequest): void => {
  delete (r.individual as Partial<FlexcubeIndividualDto>).BIRTH_DATE;
};

const status = (s: string) => ({
  status: s,
  systemId: CIF,
  customerId: 247,
  systemName: 'Flexcube',
  ServiceType: 'CUSTOMER_STATUS',
});

describe('pipeline: trigger U -> REIS -> staging / REIS_FINAL_STATUS -> callback', () => {
  beforeEach(() => logs.clear());

  it('CLEAN: staging S with the exact REIS body and answer, REIS_FINAL_STATUS CLEAN, trigger P', async () => {
    const p = pipeline();
    p.reis.answer({ status: ReisOnboardingStatus.CLEAN, riskCalculationId: 9001, reisId: 247 });

    assert.equal((await p.sync.runOnce()).sent, 1);

    const row = p.row();
    assert.equal(row?.status, 'S');
    assert.deepEqual(parsed(row?.request), expectedIndividualReisRequest());
    assert.deepEqual(parsed(row?.response), {
      status: 'CLEAN',
      riskCalculationId: 9001,
      reisId: 247,
    });
    assert.equal(row?.finalStatus, 'CLEAN');
    assert.equal(p.db.trigger(CIF), 'P');
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.REIS_CLEAN);
    assert.equal(p.theCase().flexcubeUpdateStatus, FlexcubeUpdateStatus.APPLIED);
    assert.deepEqual(p.reis.sent[0].context, { correlationId: p.theCase().internalId });
    // the final word is written while the row is still W, before it is completed
    const names = p.db.names();
    assert.ok(names.indexOf('updater.finalStatus') < names.indexOf('staging.complete'));
  });

  it('REJECT: REIS_FINAL_STATUS BLOCKED', async () => {
    const p = pipeline();
    p.reis.answer({ status: ReisOnboardingStatus.REJECT });

    await p.sync.runOnce();

    assert.equal(p.row()?.status, 'S');
    assert.equal(p.row()?.finalStatus, 'BLOCKED');
  });

  it('PENDING, then the REIS callback: PENDING -> CLEAN; repeats and contradictions change nothing', async () => {
    const p = pipeline();
    p.reis.answer({ status: ReisOnboardingStatus.PENDING, reisId: 247 });

    await p.sync.runOnce();
    assert.equal(p.row()?.finalStatus, 'PENDING');

    assert.equal(await p.callback(status('CUSTOMER')), 'APPLIED');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.FINALIZED);

    assert.equal(await p.callback(status('CUSTOMER')), 'DUPLICATE');
    assert.equal(await p.callback(status('BLOCKED')), 'CONFLICT');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
    assert.equal(p.db.names().filter((n) => n === 'updater.finalStatus').length, 1);
  });

  it('REIS UAT callback without systemId reaches the row through the REIS customer id', async () => {
    const p = pipeline();
    p.reis.answer({ status: ReisOnboardingStatus.PENDING, reisId: 247 });
    await p.sync.runOnce();

    const uat = {
      _hash: 'x',
      status: 'BLOCKED',
      customerId: 247,
      businessKey: '247',
      systemName: 'Flexcube',
    };
    assert.equal(await p.callback(uat), 'APPLIED');
    assert.equal(p.row()?.finalStatus, 'BLOCKED');
  });

  it('a REIS data refusal (4xx) is not resent until the FLEXCUBE data changes', async () => {
    const p = pipeline();
    p.reis.answer(
      new ReisHttpStatusError('searchOnboardCustomer', 422, undefined, {
        body: 'code=E42',
        truncated: false,
      }),
    );

    assert.equal((await p.sync.runOnce()).failed, 1);
    assert.equal(p.row()?.status, 'E');
    assert.deepEqual(parsed(p.row()?.request), expectedIndividualReisRequest());
    assert.deepEqual(parsed(p.row()?.response), {
      error: 'REIS_ONBOARDING_HTTP_ERROR',
      stage: 'REIS_ONBOARDING',
      detail: 'REIS searchOnboardCustomer returned HTTP 422: code=E42',
    });
    assert.equal(p.db.trigger(CIF), 'E');
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.FAILED_PERMANENT);

    // recheck, same data: nothing sent
    assert.equal((await p.sync.runOnce()).skipped, 1);
    assert.equal(p.reis.sent.length, 1);
    assert.equal(p.row()?.status, 'E');

    // corrected in FLEXCUBE: sent again, same revision
    p.setDetails((r) => (r.individual!.PROFESSION = 'DOC'));
    p.reis.answer({ status: ReisOnboardingStatus.CLEAN });
    assert.equal((await p.sync.runOnce()).sent, 1);
    assert.equal(p.reis.sent.length, 2);
    assert.equal((p.reis.sent[1].payload.items as { profession: string }).profession, 'P18');
    assert.equal(p.row()?.status, 'S');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
    assert.equal(p.db.trigger(CIF), 'P');
    assert.equal(p.theCase().seqNo, 1);
    assert.equal(p.theCase().revisionCount, 1);
  });

  it('a validation failure is checked again and sent once FLEXCUBE holds valid data', async () => {
    const p = pipeline();
    p.setDetails(noBirthDate);

    assert.equal((await p.sync.runOnce()).failed, 1);
    assert.equal(p.row()?.status, 'E');
    assert.equal(p.row()?.request, null);
    assert.deepEqual(parsed(p.row()?.response), {
      error: 'MISSING_REQUIRED_FIELD',
      stage: 'VALIDATION',
      detail: 'Required field "BIRTH_DATE" is missing or blank',
    });
    assert.equal(p.db.trigger(CIF), 'E');

    assert.equal((await p.sync.runOnce()).failed, 1); // still invalid
    assert.equal(p.reis.sent.length, 0);
    assert.equal(p.db.trigger(CIF), 'E');

    p.setDetails();
    p.reis.answer({ status: ReisOnboardingStatus.CLEAN });
    assert.equal((await p.sync.runOnce()).sent, 1);
    assert.equal(p.row()?.status, 'S');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
    assert.equal(p.db.trigger(CIF), 'P');
  });

  it('retryable REIS failures are sent again by later passes, an uncertain delivery included', async () => {
    const p = pipeline();
    p.reis.answer(
      new ReisAuthenticationError('authenticate', 401),
      new ReisTimeoutError('searchOnboardCustomer', 30_000),
      { status: ReisOnboardingStatus.CLEAN },
    );

    assert.equal((await p.sync.runOnce()).retrying, 1);
    assert.equal((await p.sync.runOnce()).retrying, 1);
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.DELIVERY_UNCERTAIN);
    assert.equal((await p.sync.runOnce()).sent, 1);

    assert.equal(p.reis.sent.length, 3);
    assert.equal(p.row()?.status, 'S');
    assert.equal(p.row()?.retryCount, 2);
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.REIS_CLEAN);
    assert.equal(p.theCase().retryCount, 1);
  });

  it('a validation failure at MOD_NO > 1, corrected in FLEXCUBE: sent as the same revision, its PENDING callback is applied', async () => {
    const p = pipeline(4);
    p.setDetails(noBirthDate);
    assert.equal((await p.sync.runOnce()).failed, 1);
    // the case of the refused revision carries the trigger's MOD_NO and the CIF
    assert.equal(p.theCase().seqNo, 4);
    assert.equal(p.theCase().customerNo, CIF);

    p.setDetails();
    p.reis.answer({ status: ReisOnboardingStatus.PENDING, reisId: 247 });
    assert.equal((await p.sync.runOnce()).sent, 1);
    assert.equal(p.theCase().seqNo, 4);
    assert.equal(p.theCase().revisionCount, 1);
    assert.equal(p.reis.sent.length, 1);
    assert.equal(p.row()?.finalStatus, 'PENDING');

    assert.equal(await p.callback(status('CUSTOMER')), 'APPLIED');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
    assert.equal(p.theCase().internalRequestStatus, KycRequestStatus.FINALIZED);
  });

  it('a worker that died between the claim and the pick: sent once the claim is handed back, callback applied', async () => {
    const p = pipeline();
    p.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'W' }); // claimed, then the worker died (trigger U)
    p.reis.answer({ status: ReisOnboardingStatus.PENDING, reisId: 247 });

    assert.equal((await p.sync.runOnce()).skipped, 1);
    assert.equal(p.db.trigger(CIF), 'U');
    assert.equal(p.reis.sent.length, 0);

    p.staging.expireClaims();
    assert.equal((await p.sync.runOnce()).sent, 1);
    assert.equal(p.reis.sent.length, 1);
    assert.equal(p.row()?.status, 'S');
    assert.equal(p.db.trigger(CIF), 'P');
    assert.equal(await p.callback(status('CUSTOMER')), 'APPLIED');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
  });

  it('REIS answered but the answer was not stored: the handed-back claim restores it, nothing is sent twice', async () => {
    const p = pipeline();
    p.reis.answer({ status: ReisOnboardingStatus.PENDING, reisId: 247 });
    p.db.fault(
      'staging.complete',
      () => {
        throw new Error('stopped');
      },
      1,
    );
    await p.sync.runOnce();
    assert.equal(p.row()?.status, 'W');
    assert.equal(p.db.trigger(CIF), 'P');

    p.staging.expireClaims();
    assert.equal((await p.sync.runOnce()).sent, 1);
    assert.equal(p.reis.sent.length, 1);
    assert.equal(p.row()?.status, 'S');
    assert.equal(p.row()?.finalStatus, 'PENDING');
    assert.deepEqual(parsed(p.row()?.response), {
      status: 'PENDING',
      riskCalculationId: null,
      reisId: '247',
      restoredFromCase: true,
    });
    assert.equal(await p.callback(status('CUSTOMER')), 'APPLIED');
    assert.equal(p.row()?.finalStatus, 'CLEAN');
  });

  it('logs carry codes, references and counts, never the customer or the token', async () => {
    const p = pipeline();
    p.reis.answer({
      status: ReisOnboardingStatus.PENDING,
      reisId: 247,
      instruction: 'Testinstruction',
    });
    await p.sync.runOnce();
    await p.callback(status('CUSTOMER'));
    await p.callback({ ...status('CUSTOMER'), systemId: 'Testfirstname' });

    const text = logs.text();
    for (const secret of [FIRST_NAME, LAST_NAME, RM_EMAIL, 'Testinstruction', TOKEN]) {
      assert.ok(!text.includes(secret), `log contains ${secret}`);
    }
    assert.ok(text.includes(KYC_REF));
  });
});
