import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { KycRequestStatus } from '../src/common/kyc-status';
import { loadConfiguration } from '../src/config/configuration';
import { FlexcubeCustomerRequest } from '../src/flexcube/dto/flexcube-customer.request';
import { CustomerTriggerSource } from '../src/flexcube/source/customer-trigger.source';
import { FlexcubeKycSource } from '../src/flexcube/source/flexcube-kyc-source';
import { InvalidSqlBindsError } from '../src/flexcube/staging/sql-binds';
import { StagingSubmissionRepository } from '../src/flexcube/staging/staging-submission.repository';
import {
  createTriggerSync,
  FlexcubeSyncConfigError,
  TriggerSyncDeps,
} from '../src/flexcube-sync/flexcube-sync.module';
import {
  MAX_TECHNICAL_FAILURES,
  STALE_CLAIM_MINUTES,
  TriggerSyncOptions,
  TriggerSyncService,
} from '../src/flexcube-sync/trigger-sync.service';
import {
  DuplicateReason,
  FailureStage,
  KycSubmissionResult,
} from '../src/kyc/kyc-submission.result';
import { KycCase } from '../src/persistence/kyc-case';
import { ReisFinalStatus, ReisOnboardingStatus } from '../src/reis/reis-status';
import {
  CIF,
  FIRST_NAME,
  individualRequest,
  KYC_REF,
  kycCase,
  LAST_NAME,
  oraError,
  parsed,
  RM_EMAIL,
} from './support/builders';
import {
  FakeFlexcube,
  FakeKycSource,
  FakeStaging,
  FakeTriggerSource,
  PASS,
  StagingRow,
} from './support/fake-flexcube';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { KycDetailsNotFoundError } from '../src/flexcube/source/flexcube-kyc-source';
import {
  FakeReis,
  RecordingSqlExecutor,
  RecordingStatusUpdater,
  ScriptedWorkflow,
} from './support/fakes';

const { FAILED_RETRYABLE, FAILED_PERMANENT, DELIVERY_UNCERTAIN, VALIDATION_FAILED } =
  KycRequestStatus;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUERIES = [
  'staging.recoverStale',
  'details.refreshCorporateSupport',
  'trigger.findReady',
  'trigger.findRevaluations',
  'trigger.findRetryDue',
  'trigger.findRecheckDue',
];

function setup(options: Partial<TriggerSyncOptions> = {}) {
  const db = new FakeFlexcube();
  const triggers = new FakeTriggerSource(db);
  const staging = new FakeStaging(db);
  const details = new FakeKycSource(db);
  const workflow = new ScriptedWorkflow((name) => db.calls.push({ name, args: [] }));
  const service = new TriggerSyncService(
    triggers as unknown as CustomerTriggerSource,
    details as unknown as FlexcubeKycSource,
    staging as unknown as StagingSubmissionRepository,
    workflow,
    {
      batchSize: 20,
      maxAttempts: 3,
      retryDelayMs: 60_000,
      recheckDelayMs: 300_000,
      cifAllowlist: new Set<string>(),
      now: () => 1_000,
      ...options,
    },
  );
  /** Port calls of the pass after the three selections. */
  const afterQueries = () => db.names().filter((n) => !QUERIES.includes(n));
  return { db, triggers, staging, details, workflow, service, afterQueries };
}
type Setup = ReturnType<typeof setup>;

/** KYC details as FlexcubeKycSource.load returns them (it does not read CUSTOMER_NO). */
function detailsOf(kycRefNo: string, change: (r: FlexcubeCustomerRequest) => void = () => {}) {
  const request = { ...individualRequest(), KYC_REF_NO: kycRefNo };
  delete request.CUSTOMER_NO;
  change(request);
  return request;
}

/** A CIF FCUBS set to U at revision `modNo`, with readable KYC details. */
function newCif(s: Setup, cif = CIF, kycRefNo = KYC_REF, modNo = 1): void {
  s.db.addCif(cif, kycRefNo, { modNo });
  s.details.details.set(kycRefNo, detailsOf(kycRefNo));
}

const REIS_REQUEST = { systemName: 'Flexcube', systemId: CIF, formId: 1, items: {}, relations: [] };

function onboarded(status: ReisOnboardingStatus): KycSubmissionResult {
  return {
    outcome: 'ONBOARDED',
    reisOnboardingStatus: status,
    kycCase: kycCase({ reisOnboardingStatus: status }),
    reisRequest: REIS_REQUEST,
    reisResponse: { status, riskCalculationId: 9001, reisId: '247' },
  };
}

function failed(
  persistedStatus: KycRequestStatus,
  code: string,
  stage: FailureStage = 'REIS_ONBOARDING',
): KycSubmissionResult {
  return {
    outcome: 'FAILED',
    stage,
    code,
    message: `${code} detail`,
    requestMayHaveReachedReis: stage === 'REIS_ONBOARDING',
    persistedStatus,
    kycCase: null,
    ...(stage === 'VALIDATION' ? {} : { reisRequest: REIS_REQUEST }),
  };
}

function duplicate(reason: DuplicateReason, over: Partial<KycCase> = {}): KycSubmissionResult {
  return { outcome: 'DUPLICATE', reason, kycCase: kycCase(over) };
}

const summary = (
  over: Partial<Record<'found' | 'sent' | 'retrying' | 'failed' | 'skipped', number>>,
) => ({
  found: 0,
  sent: 0,
  retrying: 0,
  failed: 0,
  skipped: 0,
  ...over,
});

describe('TriggerSyncService: new CIF revision (trigger U)', () => {
  beforeEach(() => logs.clear());

  it('stages, claims, picks, sends and stores S; REIS gets CUSTOMER_NO = CIF and SEQ_NO = MOD_NO', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 3);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));

    assert.deepEqual(s.afterQueries(), [
      'staging.insertNew',
      'staging.claim',
      'details.load',
      'trigger.markPicked',
      'workflow.submit',
      'staging.complete',
    ]);
    const row = s.db.row(KYC_REF, 3);
    assert.ok(row);
    assert.match(row.msgId, UUID);
    assert.equal(row.status, 'S');
    assert.equal(row.retryCount, 0);
    assert.deepEqual(parsed(row.request), REIS_REQUEST);
    assert.deepEqual(parsed(row.response), {
      status: 'CLEAN',
      riskCalculationId: 9001,
      reisId: '247',
    });
    // CLEAN / REJECT: REIS_FINAL_STATUS is written by the workflow's FLEXCUBE update, not here.
    assert.equal(row.finalStatus, null);
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(s.workflow.submitted.length, 1);
    assert.equal(s.workflow.submitted[0].seqNo, 3);
    assert.equal(s.workflow.submitted[0].request.CUSTOMER_NO, CIF);
    assert.equal(s.workflow.submitted[0].request.KYC_REF_NO, KYC_REF);

    const [item] = logs.of('flexcube.trigger.item');
    assert.match(String(item.runId), UUID);
    assert.deepEqual(
      { ...item, runId: undefined },
      {
        event: 'flexcube.trigger.item',
        runId: undefined,
        kycRefNo: KYC_REF,
        seqNo: 3,
        attempt: 1,
        recheck: false,
        revaluation: false,
        outcome: 'sent',
      },
    );
    const [run] = logs.of('flexcube.trigger.run');
    assert.deepEqual(
      { ...run, runId: undefined },
      {
        event: 'flexcube.trigger.run',
        runId: undefined,
        ...summary({ found: 1, sent: 1 }),
      },
    );
  });

  it('FLEXCUBE_KEYPERSON_IDENTITY = CIF: a key person handled (U or R) sets its linked companies P -> R, once', async () => {
    const s = setup({ revalueLinkedCompanies: true });
    newCif(s, CIF, KYC_REF, 3);
    s.db.addCif('99900010', 'KYC-COMPANY', { modNo: 1, type: 'C', trigger: 'P' });
    s.db.addCif('99900011', 'KYC-OTHER', { modNo: 1, type: 'C', trigger: 'P' });
    s.db.keypersons.set('KYC-COMPANY', [KYC_REF]);
    s.db.keypersons.set('KYC-OTHER', ['SOMEONE-ELSE']);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    await s.service.runOnce();
    assert.equal(s.db.triggers.get('99900010')?.readyToScan, 'R', 'linked company sent again');
    assert.equal(s.db.triggers.get('99900011')?.readyToScan, 'P', 'other company untouched');
    assert.equal(logs.of('flexcube.trigger.linkedCompaniesRevalued').length, 1);

    // off (default): nothing is touched
    const off = setup();
    newCif(off, CIF, KYC_REF, 3);
    off.db.addCif('99900010', 'KYC-COMPANY', { modNo: 1, type: 'C', trigger: 'P' });
    off.db.keypersons.set('KYC-COMPANY', [KYC_REF]);
    off.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    await off.service.runOnce();
    assert.equal(off.db.triggers.get('99900010')?.readyToScan, 'P');
  });

  it('a PENDING answer also writes REIS_FINAL_STATUS = PENDING', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.PENDING));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, 'PENDING');
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
  });

  it('stores S without the PENDING word when Oracle refuses that value', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.PENDING));
    s.db.fault('staging.complete', (_key, outcome) => {
      if ((outcome as { finalStatus?: string }).finalStatus) throw oraError('ORA-12899');
      return PASS;
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.names().filter((n) => n === 'staging.complete').length, 2);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, null);
    assert.deepEqual(logs.of('flexcube.staging.finalStatusRefused'), [
      { event: 'flexcube.staging.finalStatusRefused', error: 'ORA-12899' },
    ]);
  });

  it('leaves the row W (technical failure) when REIS answered but the answer cannot be stored', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    s.db.fault('staging.complete', () => {
      throw new Error('disk full');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(s.db.trigger(CIF), 'P');
    const [failure] = logs.of('flexcube.trigger.failed');
    assert.equal(failure.step, 'complete');
    assert.equal(failure.error, 'Error');
    assert.doesNotMatch(logs.text(), /disk full/);
  });

  it('skips the row when another instance inserted it first', async () => {
    const s = setup();
    newCif(s);
    s.db.fault('staging.insertNew', () => false);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), ['staging.insertNew']);
    assert.equal(s.db.trigger(CIF), 'U');
  });

  it('gives the claim back (W -> N) when FCUBS moved the trigger before it was picked', async () => {
    const s = setup();
    newCif(s);
    s.db.fault('trigger.markPicked', () => false);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 0);
    assert.equal(s.workflow.submitted.length, 0);
  });

  it("U on a KYC already submitted at a higher SEQ_NO than MOD_NO sends nothing (that submission is the KYC's)", async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 3);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 5, status: 'S', response: '{"status":"CLEAN"}' });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(s.db.row(KYC_REF, 3), undefined);
    assert.equal(s.workflow.submitted.length, 0);
    assert.deepEqual(
      logs.of('flexcube.trigger.alreadySent').map((l) => l.seqNo),
      [5],
    );
  });

  it('U after a CIF modification (higher MOD_NO) of a KYC already sent sends nothing: only R revalues', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 2);
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'S',
      response: '{"status":"CLEAN"}',
      finalStatus: 'CLEAN',
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(s.db.row(KYC_REF, 2), undefined);
    assert.equal(s.workflow.submitted.length, 0);
  });

  it('refuses a CIF revision that is not a positive integer (INVALID_CIF_MOD_NO)', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 0);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.deepEqual(s.afterQueries(), ['trigger.markError']);
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(logs.of('flexcube.trigger.refused')[0].reason, 'INVALID_CIF_MOD_NO');
  });

  it('logs nothing about the customer: no names, e-mail or REIS text', async () => {
    const s = setup();
    newCif(s);
    newCif(s, '00012346', 'KYC-T-0003');
    s.details.details.set('KYC-T-0003', new Error('Testfirstname not found'));
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.PENDING));

    await s.service.runOnce();

    const text = logs.text();
    for (const secret of [FIRST_NAME, LAST_NAME, RM_EMAIL, 'not found']) {
      assert.ok(!text.includes(secret), `log contains ${secret}`);
    }
  });
});

describe('TriggerSyncService: failures and retries', () => {
  beforeEach(() => logs.clear());

  it('retries a retryable failure until maxAttempts, then sets staging E and trigger E', async () => {
    const s = setup({ maxAttempts: 3 });
    newCif(s);
    s.workflow.willReturn(
      failed(FAILED_RETRYABLE, 'REIS_AUTH_REJECTED', 'REIS_AUTHENTICATE'),
      failed(DELIVERY_UNCERTAIN, 'REIS_ONBOARDING_TIMEOUT'),
      failed(FAILED_RETRYABLE, 'REIS_ONBOARDING_AUTH_REJECTED'),
    );

    // attempt 1: W -> N, RETRY_COUNT 1, trigger stays P
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, retrying: 1 }));
    let row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'N');
    assert.equal(row?.retryCount, 1);
    assert.deepEqual(parsed(row?.request), REIS_REQUEST);
    assert.deepEqual(parsed(row?.response), {
      error: 'REIS_AUTH_REJECTED',
      stage: 'REIS_AUTHENTICATE',
      detail: 'REIS_AUTH_REJECTED detail',
    });
    assert.equal(s.db.trigger(CIF), 'P');

    // attempt 2 comes from the retry pass: already picked, not staged again
    s.db.calls.length = 0;
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, retrying: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'details.load',
      'workflow.submit',
      'staging.scheduleRetry',
    ]);
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 2);

    // attempt 3 is the last one
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.equal(row?.retryCount, 3);
    assert.deepEqual(parsed(row?.response), {
      error: 'REIS_ONBOARDING_AUTH_REJECTED',
      stage: 'REIS_ONBOARDING',
      detail: 'REIS_ONBOARDING_AUTH_REJECTED detail',
      attempts: 3,
    });
    assert.equal(s.db.trigger(CIF), 'E');
    assert.deepEqual(
      logs.of('flexcube.trigger.item').map((l) => [l.attempt, l.outcome]),
      [
        [1, 'retrying'],
        [2, 'retrying'],
        [3, 'failed'],
      ],
    );

    // no marker of a data problem: nothing picks it up again
    assert.deepEqual(await s.service.runOnce(), summary({}));
  });

  it('treats an exception from the submission as an uncertain delivery and retries it', async () => {
    const s = setup({ maxAttempts: 2 });
    newCif(s);
    s.workflow.willReturn(new TypeError('Testfirstname boom'), new TypeError('boom'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, retrying: 1 }));
    assert.deepEqual(parsed(s.db.row(KYC_REF, 1)?.response), {
      error: 'TypeError',
      delivery: 'UNCERTAIN',
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.equal(row?.request, null);
    assert.deepEqual(parsed(row?.response), {
      error: 'TypeError',
      delivery: 'UNCERTAIN',
      attempts: 2,
    });
    assert.equal(s.db.trigger(CIF), 'E');
    assert.deepEqual(
      logs.of('flexcube.trigger.failed').map((l) => [l.step, l.error]),
      [
        ['submit', 'TypeError'],
        ['submit', 'TypeError'],
      ],
    );
    assert.ok(!logs.text().includes('boom'));
  });

  it('counts a failed retry bookkeeping as failed, not technical', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(new TypeError('boom'));
    s.db.fault('staging.scheduleRetry', () => {
      throw oraError('ORA-03113');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
  });

  it('refuses a revision whose attempts are used up (MAX_ATTEMPTS_REACHED): staging E, trigger E', async () => {
    const s = setup({ maxAttempts: 3 });
    s.db.addCif(CIF, KYC_REF, { trigger: 'P' });
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 3 });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.deepEqual(s.afterQueries(), ['staging.failNew', 'trigger.markError']);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'E');
    assert.deepEqual(parsed(s.db.row(KYC_REF, 1)?.response), { error: 'MAX_ATTEMPTS_REACHED' });
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(logs.of('flexcube.trigger.refused')[0].reason, 'MAX_ATTEMPTS_REACHED');
  });

  it('a validation failure of the workflow: staging E with stage VALIDATION (recheck marker), trigger E', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(failed(VALIDATION_FAILED, 'MISSING_REQUIRED_FIELD', 'VALIDATION'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.equal(row?.retryCount, 1);
    assert.equal(row?.request, null);
    assert.deepEqual(parsed(row?.response), {
      error: 'MISSING_REQUIRED_FIELD',
      stage: 'VALIDATION',
      detail: 'MISSING_REQUIRED_FIELD detail',
    });
    assert.ok(row?.response?.includes('"stage":"VALIDATION"'));
    assert.equal(s.db.trigger(CIF), 'E');
  });

  it('a REIS data refusal (4xx): staging E with the request and the REJECTED marker, trigger E', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(failed(FAILED_PERMANENT, 'REIS_ONBOARDING_HTTP_ERROR'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.deepEqual(parsed(row?.request), REIS_REQUEST);
    assert.ok(row?.response?.includes('"error":"REIS_ONBOARDING_HTTP_ERROR"'));
    assert.equal(s.db.trigger(CIF), 'E');
  });

  it('KYC details that cannot be read: staging E (stage VALIDATION), trigger E, nothing sent', async () => {
    const s = setup();
    s.db.addCif(CIF, KYC_REF);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.insertNew',
      'staging.claim',
      'details.load',
      'staging.fail',
      'trigger.markError',
    ]);
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.equal(row?.retryCount, 0);
    assert.deepEqual(parsed(row?.response), {
      error: 'KycDetailsNotFoundError',
      stage: 'VALIDATION',
    });
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(logs.of('flexcube.trigger.failed')[0].step, 'load');
  });

  it('checks the CUSTOMER_NO of the KYC details against the trigger CIF', async () => {
    const cases: [unknown, unknown][] = [
      ['00099999', { error: 'CifSourcesDisagreeError', stage: 'VALIDATION' }],
      [12345, { error: 'CifIdentityError', stage: 'VALIDATION' }],
      [` ${CIF} `, null],
    ];
    for (const [customerNo, stored] of cases) {
      const s = setup();
      newCif(s);
      s.details.details.set(
        KYC_REF,
        detailsOf(KYC_REF, (r) => Object.assign(r, { CUSTOMER_NO: customerNo })),
      );
      s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
      await s.service.runOnce();
      if (stored === null) {
        assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
        assert.equal(s.workflow.submitted[0].request.CUSTOMER_NO, CIF);
      } else {
        assert.deepEqual(parsed(s.db.row(KYC_REF, 1)?.response), stored);
        assert.equal(s.db.trigger(CIF), 'E');
        assert.equal(s.workflow.submitted.length, 0);
      }
    }
  });

  it('stores at most 60 characters of an error class name', async () => {
    const s = setup();
    newCif(s);
    const error = new Error('x');
    error.name = 'N'.repeat(70);
    s.details.details.set(KYC_REF, error);

    await s.service.runOnce();
    assert.deepEqual(parsed(s.db.row(KYC_REF, 1)?.response), {
      error: 'N'.repeat(60),
      stage: 'VALIDATION',
    });
  });
});

describe('TriggerSyncService: technical (database) failures', () => {
  beforeEach(() => logs.clear());

  it(`ends the pass after ${MAX_TECHNICAL_FAILURES} technical failures in a row; nothing is counted or set to E`, async () => {
    const s = setup();
    for (let n = 1; n <= 5; n++) newCif(s, `0000000${n}`, `KYC-T-10${n}`);
    s.db.fault('staging.claim', () => {
      throw oraError('ORA-03113');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 5, failed: 3 }));
    assert.deepEqual(
      s.afterQueries(),
      ['KYC-T-101', 'KYC-T-102', 'KYC-T-103'].flatMap(() => ['staging.insertNew', 'staging.claim']),
    );
    for (let n = 1; n <= 5; n++) assert.equal(s.db.trigger(`0000000${n}`), 'U');
    assert.equal(s.db.row('KYC-T-104', 1), undefined);
    assert.deepEqual(
      logs.of('flexcube.trigger.failed').map((l) => [l.kycRefNo, l.step, l.error]),
      [
        ['KYC-T-101', 'claim', 'ORA-03113'],
        ['KYC-T-102', 'claim', 'ORA-03113'],
        ['KYC-T-103', 'claim', 'ORA-03113'],
      ],
    );
  });

  it('counts technical failures in a row only: a successful item resets the count', async () => {
    const s = setup();
    for (let n = 1; n <= 7; n++) newCif(s, `0000000${n}`, `KYC-T-10${n}`);
    s.db.fault('staging.claim', (key) => {
      if ((key as { kycRefNo: string }).kycRefNo === 'KYC-T-103') return PASS;
      throw oraError('ORA-03113');
    });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 7, sent: 1, failed: 5 }));
    assert.equal(s.db.row('KYC-T-103', 1)?.status, 'S');
    assert.equal(s.db.row('KYC-T-107', 1), undefined);
  });

  it('a database error before REIS gives the claim back without counting an attempt', async () => {
    const s = setup();
    newCif(s);
    s.db.fault('details.load', () => {
      throw oraError('ORA-00942');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 0);
    assert.equal(s.db.trigger(CIF), 'U');
    assert.equal(logs.of('flexcube.trigger.failed')[0].error, 'ORA-00942');
  });

  it('a database error while picking the trigger gives the claim back', async () => {
    const s = setup();
    newCif(s);
    s.db.fault('trigger.markPicked', () => {
      throw oraError('ORA-03113');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
    assert.equal(logs.of('flexcube.trigger.failed')[0].step, 'pick');
  });

  it('a database error on a picked retry counts an attempt so the retry pass finds it again', async () => {
    const s = setup();
    s.db.addCif(CIF, KYC_REF, { trigger: 'P' });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'N',
      retryCount: 1,
      request: '{"kept":true}',
    });
    s.db.fault('details.load', () => {
      throw oraError('ORA-03113');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'N');
    assert.equal(row?.retryCount, 2);
    assert.equal(row?.request, '{"kept":true}');
    assert.deepEqual(parsed(row?.response), { error: 'ORA-03113' });
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('an invalid bind (code defect, Oracle never called) is technical', async () => {
    const s = setup();
    newCif(s);
    newCif(s, '00012346', 'KYC-T-0003');
    const problems = [[':b has no value'], [':from is an Oracle reserved word (ORA-01745)']];
    s.db.fault('staging.claim', () => {
      throw new InvalidSqlBindsError(problems.shift() ?? []);
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 2, failed: 2 }));
    // logged by class name, or by the ORA code its problem text quotes
    assert.deepEqual(
      logs.of('flexcube.trigger.failed').map((l) => l.error),
      ['InvalidSqlBindsError', 'ORA-01745'],
    );
    assert.equal(s.db.trigger(CIF), 'U');
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
  });
});

describe('TriggerSyncService: rechecks (staging E, trigger E)', () => {
  beforeEach(() => logs.clear());

  /** Row and trigger as a validation failure / REIS refusal left them. */
  function failedEarlier(s: Setup, row: { request?: string | null; response: object }) {
    s.db.addCif(CIF, KYC_REF, { trigger: 'E' });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'E',
      retryCount: 1,
      request: row.request ?? null,
      response: JSON.stringify(row.response),
    });
  }

  it('no starvation: rechecks that stay unchanged go to the back (RES_DATE), every one is checked in turn', async () => {
    const s = setup({ batchSize: 2 });
    const refs = ['KYC-R1', 'KYC-R2', 'KYC-R3', 'KYC-R4', 'KYC-R5'];
    refs.forEach((ref, i) => {
      const cif = `9990000${i}`;
      s.db.addCif(cif, ref, { trigger: 'E' });
      s.details.details.set(ref, detailsOf(ref));
      // REIS refused exactly what the data still builds: unchanged, the row waits
      s.db.addRow({
        kycRefNo: ref,
        seqNo: 1,
        status: 'E',
        retryCount: 1,
        request: JSON.stringify({
          systemId: cif,
          profession: individualRequest().individual?.PROFESSION ?? null,
        }),
        response: JSON.stringify({ error: 'REIS_ONBOARDING_HTTP_ERROR' }),
      });
    });
    const seen: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const before = s.workflow.previewed.length;
      await s.service.runOnce();
      seen.push(...s.workflow.previewed.slice(before).map((r) => r.KYC_REF_NO as string));
    }
    assert.deepEqual(new Set(seen), new Set(refs), 'all five checked within three passes of two');
    assert.deepEqual(
      seen.slice(0, 4),
      ['KYC-R1', 'KYC-R2', 'KYC-R3', 'KYC-R4'],
      'oldest first, then the next',
    );
    assert.equal(s.workflow.submitted.length, 0, 'nothing sent: the data did not change');
  });

  it('rechecks never take the slots of new revisions: each selection has its own batch', async () => {
    const s = setup({ batchSize: 1 });
    failedEarlier(s, { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });
    newCif(s, '99900099', 'KYC-NEW', 1);
    s.workflow.willReturn(
      failed(VALIDATION_FAILED, 'MISSING_REQUIRED_FIELD', 'VALIDATION'),
      onboarded(ReisOnboardingStatus.CLEAN),
    );
    const r = await s.service.runOnce();
    assert.equal(r.found, 2);
    assert.ok(s.workflow.submitted.some((x) => x.request.KYC_REF_NO === 'KYC-NEW'));
  });

  it('a recheck that keeps failing the same way is logged once, then at debug', async () => {
    const s = setup();
    failedEarlier(s, { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });
    for (let i = 0; i < 3; i++) {
      s.workflow.willReturn(failed(VALIDATION_FAILED, 'MISSING_REQUIRED_FIELD', 'VALIDATION'));
    }
    logs.clear();
    for (let i = 0; i < 3; i++) await s.service.runOnce();
    const levels = (event: string) =>
      logs
        .all()
        .filter((e) => (e.message as { event?: string })?.event === event)
        .map((e) => e.level);
    assert.deepEqual(levels('flexcube.trigger.item'), ['log', 'debug', 'debug']);
    assert.deepEqual(levels('flexcube.trigger.run'), ['log', 'debug', 'debug']);

    // corrected data: reported again
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(levels('flexcube.trigger.item').at(-1), 'log');
  });

  it('sends a validation failure again once the data is valid (reclaim, pick E -> P, S)', async () => {
    const s = setup();
    failedEarlier(s, { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.reclaimFailed',
      'details.load',
      'trigger.markPicked',
      'workflow.submit',
      'staging.complete',
    ]);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 0);
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(logs.of('flexcube.trigger.item')[0].recheck, true);
  });

  it('a validation failure that is still invalid goes back to E (trigger P -> E)', async () => {
    const s = setup();
    failedEarlier(s, { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });
    s.workflow.willReturn(failed(VALIDATION_FAILED, 'MISSING_REQUIRED_FIELD', 'VALIDATION'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'E');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 1);
    assert.equal(s.db.trigger(CIF), 'E');
  });

  it('does not resend a request REIS refused while the FLEXCUBE data is unchanged (unclaimFailed)', async () => {
    const s = setup();
    failedEarlier(s, {
      request: JSON.stringify({ systemId: CIF, profession: 'ENG' }),
      response: { error: 'REIS_ONBOARDING_HTTP_ERROR', stage: 'REIS_ONBOARDING' },
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.reclaimFailed',
      'details.load',
      'workflow.preview',
      'staging.unclaimFailed',
    ]);
    assert.equal(s.workflow.previewed[0].CUSTOMER_NO, CIF);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'E');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 0);
    assert.equal(s.db.trigger(CIF), 'E');

    // the data is corrected in FLEXCUBE: the next recheck sends it
    s.details.details.set(
      KYC_REF,
      detailsOf(KYC_REF, (r) => (r.individual!.PROFESSION = 'DOC')),
    );
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('sends again when the refused request cannot be read', async () => {
    const s = setup();
    failedEarlier(s, {
      request: 'not json',
      response: { error: 'REIS_ONBOARDING_HTTP_ERROR' },
    });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.previewed.length, 0);
  });

  it('rechecks rows of the older poller marker {"duplicate":"PREVIOUS_ATTEMPT_FAILED"}', async () => {
    const s = setup();
    failedEarlier(s, { response: { duplicate: 'PREVIOUS_ATTEMPT_FAILED' } });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
  });

  it('puts the row back to E when the trigger moved during the recheck, or on a database error', async () => {
    const moved = setup();
    failedEarlier(moved, { response: { stage: 'VALIDATION' } });
    moved.db.fault('trigger.markPicked', () => false);
    assert.deepEqual(await moved.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(moved.db.row(KYC_REF, 1)?.status, 'E');

    const broken = setup();
    failedEarlier(broken, { response: { stage: 'VALIDATION' } });
    broken.db.fault('details.load', () => {
      throw oraError('ORA-03113');
    });
    assert.deepEqual(await broken.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(broken.db.row(KYC_REF, 1)?.status, 'E');
    assert.equal(broken.db.trigger(CIF), 'E');
  });

  it('skips a recheck whose row can no longer be reclaimed', async () => {
    const s = setup();
    failedEarlier(s, { response: { stage: 'VALIDATION' } });
    s.db.fault('staging.reclaimFailed', () => false);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), ['staging.reclaimFailed']);
  });
});

describe('TriggerSyncService: a revision REIS already answered (U again)', () => {
  beforeEach(() => logs.clear());

  function sentEarlier(s: Setup, response: string, finalStatus: string | null = null) {
    s.db.addCif(CIF, KYC_REF);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'S', response, finalStatus });
  }

  it('sends nothing twice: marks a stored PENDING answer and sets the trigger back to P', async () => {
    const s = setup();
    sentEarlier(s, '{"status":"PENDING","riskCalculationId":9001,"reisId":"247"}');

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'staging.alreadySent',
      'staging.markPendingAnswer',
      'workflow.storedAnswer',
      'trigger.markPicked',
    ]);
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, 'PENDING');
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(s.workflow.submitted.length, 0);
    assert.deepEqual(
      logs.of('flexcube.trigger.alreadySent').map((l) => [l.kycRefNo, l.seqNo]),
      [[KYC_REF, 1]],
    );
  });

  it('repairs a row that only says {"duplicate":...} with the answer kept on the local case', async () => {
    const s = setup();
    sentEarlier(s, '{"duplicate":"AWAITING_FINAL_STATUS"}');
    const answer = {
      status: 'PENDING',
      riskCalculationId: '9001',
      reisId: '247',
      restoredFromCase: true,
    };
    s.workflow.answers.set(`${KYC_REF}#1`, answer);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, 'PENDING');
    assert.deepEqual(parsed(s.db.row(KYC_REF, 1)?.response), answer);
  });

  it('keeps a final word already written and a real REIS answer', async () => {
    const s = setup();
    sentEarlier(s, '{"status":"CLEAN","reisId":"247"}', 'CLEAN');
    s.workflow.answers.set(`${KYC_REF}#1`, { status: 'CLEAN' });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, 'CLEAN');
    assert.equal(s.db.row(KYC_REF, 1)?.response, '{"status":"CLEAN","reisId":"247"}');
  });

  it('refuses a revision that is staged but not answered (REVISION_ALREADY_STAGED): trigger E', async () => {
    const s = setup();
    s.db.addCif(CIF, KYC_REF);
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'E',
      response: '{"error":"MAX_ATTEMPTS_REACHED"}',
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'staging.alreadySent',
      'staging.stillOpen',
      'trigger.markError',
    ]);
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(logs.of('flexcube.trigger.refused')[0].reason, 'REVISION_ALREADY_STAGED');
  });
});

describe('TriggerSyncService: a worker that died between the claim and the pick', () => {
  beforeEach(() => logs.clear());

  // (The selection rules below are the fake's copy of customer-trigger.source.ts and staging-submission.repository.ts;
  // the real SQL conditions are pinned in staging-sql.test.ts.)

  it('keeps the trigger U while the row is claimed, then sends the revision once recoverStale hands it back', async () => {
    const s = setup();
    newCif(s);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'W' }); // claimed (N -> W), then the worker died
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    // every pass before STALE_CLAIM_MINUTES: nothing sent, nothing set to E
    for (let pass = 0; pass < 2; pass++) {
      assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    }
    assert.deepEqual(
      s.afterQueries(),
      [1, 2].flatMap(() => ['staging.claim', 'staging.alreadySent', 'staging.stillOpen']),
    );
    assert.equal(s.db.trigger(CIF), 'U');
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(s.workflow.submitted.length, 0);
    assert.deepEqual(
      logs.of('flexcube.trigger.stillOpen').map((l) => [l.kycRefNo, l.seqNo]),
      [
        [KYC_REF, 1],
        [KYC_REF, 1],
      ],
    );
    assert.deepEqual(logs.of('flexcube.trigger.refused'), []);

    // the claim is handed back as N (an attempt is counted): the ready pass claims, picks and sends it
    s.staging.expireClaims();
    s.db.calls.length = 0;
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'details.load',
      'trigger.markPicked',
      'workflow.submit',
      'staging.complete',
    ]);
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'S');
    assert.equal(row?.retryCount, 1);
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(s.workflow.submitted.length, 1);
    assert.equal(logs.of('flexcube.trigger.item').at(-1)?.attempt, 2);

    // done: no pass selects it again
    assert.deepEqual(await s.service.runOnce(), summary({}));
  });

  it('two workers: while one holds the claim the other sends nothing and leaves the trigger alone', async () => {
    const a = setup();
    newCif(a);
    const otherWorkflow = new ScriptedWorkflow();
    const b = new TriggerSyncService(
      new FakeTriggerSource(a.db) as unknown as CustomerTriggerSource,
      a.details as unknown as FlexcubeKycSource,
      new FakeStaging(a.db) as unknown as StagingSubmissionRepository,
      otherWorkflow,
      {
        batchSize: 20,
        maxAttempts: 3,
        retryDelayMs: 60_000,
        recheckDelayMs: 300_000,
        cifAllowlist: new Set<string>(),
      },
    );
    let otherPass: unknown;
    // B's whole pass runs while A holds the claim and has not picked the trigger yet
    a.db.fault(
      'details.load',
      async () => {
        otherPass = await b.runOnce();
        return PASS;
      },
      1,
    );
    a.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await a.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(otherPass, summary({ found: 1, skipped: 1 }));
    assert.equal(otherWorkflow.submitted.length, 0);
    assert.equal(a.workflow.submitted.length, 1);
    assert.equal(a.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(a.db.trigger(CIF), 'P');
  });

  it('leaves the trigger U when another claim won and gave the row back (N): the next pass sends it', async () => {
    const s = setup();
    newCif(s);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N' });
    s.db.fault('staging.claim', () => false, 1);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.trigger(CIF), 'U');

    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('a handed-back claim does not use up the last attempt: with maxAttempts 1 the revision is still sent once', async () => {
    const s = setup({ maxAttempts: 1 });
    newCif(s);
    // recoverStale counted the dead claim as an attempt, although REIS was never called
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 1 });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.submitted.length, 1);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.deepEqual(logs.of('flexcube.trigger.refused'), []);
  });

  it('still refuses a row another program left at W (not our MSGID: nothing would hand it back)', async () => {
    const s = setup();
    newCif(s);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'W', msgId: 'LEGACY-0001' });
    s.staging.expireClaims();

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'staging.alreadySent',
      'staging.stillOpen',
      'trigger.markError',
    ]);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(logs.of('flexcube.trigger.refused')[0].reason, 'REVISION_ALREADY_STAGED');
  });

  it('a revision the earlier poller refused while it was claimed (N, trigger E, no marker) waits for U again', async () => {
    // What the code before this fix left behind: no pass selects such a row, the fix does not repair it by itself.
    const s = setup();
    s.db.addCif(CIF, KYC_REF, { trigger: 'E' });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 1 });

    assert.deepEqual(await s.service.runOnce(), summary({}));

    // once FCUBS sets the trigger back to U, the ready pass sends it
    s.db.triggers.get(CIF)!.readyToScan = 'U';
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(s.db.trigger(CIF), 'P');
  });

  /** A recheck claimed its row (E -> W, RETRY_COUNT 0) and the worker died; the trigger is `trigger`. */
  function recheckClaimed(s: Setup, trigger: string, row: { request?: string; response: object }) {
    s.db.addCif(CIF, KYC_REF, { trigger });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'W',
      retryCount: 0,
      request: row.request ?? null,
      response: JSON.stringify(row.response),
    });
  }

  it('a recheck that died before it picked the trigger (E) is rechecked again once its claim is handed back', async () => {
    const s = setup();
    recheckClaimed(s, 'E', { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });

    assert.deepEqual(await s.service.runOnce(), summary({})); // claimed: no pass takes it
    assert.equal(s.db.trigger(CIF), 'E');

    s.staging.expireClaims();
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.reclaimFailed',
      'details.load',
      'trigger.markPicked',
      'workflow.submit',
      'staging.complete',
    ]);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
    assert.equal(s.db.row(KYC_REF, 1)?.retryCount, 0);
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(logs.of('flexcube.trigger.item')[0].recheck, true);
  });

  it('an interrupted recheck of a REIS refusal still does not resend the request while the data is unchanged', async () => {
    const s = setup();
    recheckClaimed(s, 'E', {
      request: JSON.stringify({ systemId: CIF, profession: 'ENG' }),
      response: { error: 'REIS_ONBOARDING_HTTP_ERROR', stage: 'REIS_ONBOARDING' },
    });
    s.staging.expireClaims();

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.reclaimFailed',
      'details.load',
      'workflow.preview',
      'staging.unclaimFailed',
    ]);
    assert.equal(s.workflow.submitted.length, 0);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'E');
    assert.equal(s.db.trigger(CIF), 'E');
  });

  it('a recheck that died after it picked the trigger (P) is finished by the retry pass, not rechecked', async () => {
    const s = setup();
    recheckClaimed(s, 'P', { response: { error: 'MISSING_REQUIRED_FIELD', stage: 'VALIDATION' } });
    s.staging.expireClaims();
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'staging.claim',
      'details.load',
      'workflow.submit',
      'staging.complete',
    ]);
    assert.equal(logs.of('flexcube.trigger.item')[0].recheck, false);
    assert.equal(s.db.trigger(CIF), 'P');
  });
});

describe('TriggerSyncService: DUPLICATE answers of the workflow', () => {
  beforeEach(() => logs.clear());

  const restored: [DuplicateReason, Partial<KycCase>, string | null][] = [
    [
      'ALREADY_CLEAN',
      { reisOnboardingStatus: ReisOnboardingStatus.CLEAN, finalStatus: ReisFinalStatus.CUSTOMER },
      'CLEAN',
    ],
    ['AWAITING_FINAL_STATUS', { reisOnboardingStatus: ReisOnboardingStatus.PENDING }, 'PENDING'],
    [
      'ALREADY_REJECTED',
      { reisOnboardingStatus: ReisOnboardingStatus.REJECT, finalStatus: ReisFinalStatus.BLOCKED },
      'BLOCKED',
    ],
    [
      'ALREADY_FINALIZED',
      { reisOnboardingStatus: ReisOnboardingStatus.PENDING, finalStatus: ReisFinalStatus.CUSTOMER },
      'CLEAN',
    ],
    ['ALREADY_FINALIZED', {}, null],
  ];
  for (const [reason, over, word] of restored) {
    it(`${reason} (${String(over.reisOnboardingStatus)}/${String(over.finalStatus)}) restores the answer from the case: S, ${String(word)}`, async () => {
      const s = setup();
      newCif(s);
      const caseOver = { ...over, riskCalculationId: '9001', reisId: '247' };
      s.workflow.willReturn(duplicate(reason, caseOver));

      assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
      const row = s.db.row(KYC_REF, 1);
      assert.equal(row?.status, 'S');
      assert.equal(row?.finalStatus, word);
      assert.deepEqual(parsed(row?.response), {
        status: over.reisOnboardingStatus ?? null,
        riskCalculationId: '9001',
        reisId: '247',
        restoredFromCase: true,
      });
      assert.equal(s.db.trigger(CIF), 'P');
    });
  }

  it('IN_PROGRESS: staging E with {"duplicate":"IN_PROGRESS"} (counted), trigger E', async () => {
    const s = setup();
    newCif(s);
    s.workflow.willReturn(duplicate('IN_PROGRESS'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'E');
    assert.equal(row?.retryCount, 1);
    assert.equal(row?.response, '{"duplicate":"IN_PROGRESS"}');
    assert.equal(s.db.trigger(CIF), 'E');
  });
});

describe('TriggerSyncService: claim ownership (final review fix)', () => {
  beforeEach(() => logs.clear());

  /** Another worker takes the row over while this one waits for REIS: recovered as stale, claimed again. */
  const takeOver = (s: Setup, seqNo: number) => {
    const row = s.db.row(KYC_REF, seqNo);
    assert.ok(row);
    s.db.seconds += 600;
    row.status = 'W';
    row.claimedAt = s.db.now();
  };

  it('a worker that lost its claim during the send writes nothing: neither the row nor the trigger', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 1);
    s.workflow.willReturn(failed(KycRequestStatus.FAILED_PERMANENT, 'REIS_ONBOARDING_HTTP_ERROR'));
    const submit = s.workflow.submit.bind(s.workflow);
    s.workflow.submit = async (request, options) => {
      takeOver(s, 1);
      return submit(request, options);
    };
    await s.service.runOnce();
    const row = s.db.row(KYC_REF, 1);
    assert.equal(row?.status, 'W', "the new owner's claim is untouched");
    assert.equal(row?.response, null);
    assert.equal(s.db.trigger(CIF), 'P', 'not turned into E by the old owner');
  });

  it('a lost claim on the data-error path (afterFailure): no E on the row, no E on the trigger', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 1);
    let loads = 0;
    s.db.fault('details.load', () => {
      loads++;
      takeOver(s, 1);
      throw new KycDetailsNotFoundError('KYC');
    });
    await s.service.runOnce();
    assert.ok(loads > 0);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(s.db.trigger(CIF), 'U');
    assert.equal(logs.of('flexcube.trigger.claimLost').length, 1);
  });

  it('attempts used up, but the row was claimed meanwhile: neither the row nor the trigger is touched', async () => {
    const s = setup({ maxAttempts: 3 });
    s.db.addCif(CIF, KYC_REF, { trigger: 'P' });
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 3 });
    s.db.fault('staging.failNew', () => {
      const row = s.db.row(KYC_REF, 1)!;
      row.status = 'W';
      row.claimedAt = s.db.now();
      return PASS;
    });
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(logs.of('flexcube.trigger.claimHeldElsewhere').length, 1);
    assert.ok(!s.afterQueries().includes('trigger.markError'));
  });

  it('attempts used up, but RETRY_COUNT or REQ_DATE changed since the retry pass read it: nothing is touched', async () => {
    for (const change of [
      (r: StagingRow) => (r.retryCount += 1),
      (r: StagingRow) => (r.claimedAt = 999),
    ]) {
      const s = setup({ maxAttempts: 3 });
      s.db.addCif(CIF, KYC_REF, { trigger: 'P' });
      s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 3 });
      s.db.fault('staging.failNew', () => {
        change(s.db.row(KYC_REF, 1)!);
        return PASS;
      });
      await s.service.runOnce();
      assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
      assert.equal(s.db.trigger(CIF), 'P');
    }
  });

  it('attempts used up and the database fails on failNew: technical, the trigger is not touched', async () => {
    const s = setup({ maxAttempts: 3 });
    s.db.addCif(CIF, KYC_REF, { trigger: 'P' });
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 3 });
    s.db.fault('staging.failNew', () => {
      throw oraError('ORA-03113');
    });
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'N');
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('a stale token never writes again: the row recovered and claimed anew (same repository object)', async () => {
    const s = setup();
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 0 });
    const key = { kycRefNo: KYC_REF, seqNo: 1 };
    const first = await s.staging.claim(key);
    assert.ok(first);
    s.staging.expireClaims();
    assert.equal(await s.staging.recoverStale(5), 1);
    const second = await s.staging.claim(key);
    assert.ok(second);
    assert.notEqual(second.at, first.at);
    assert.equal(await s.staging.release(first), false);
    assert.equal(await s.staging.release(first), false, 'repeated: still refused');
    assert.equal(await s.staging.fail(first, { error: 'X' }), false);
    await assert.rejects(s.staging.scheduleRetry(first, { response: {} }), /no longer ours/);
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
    assert.equal(await s.staging.release(second), true);
  });

  it("no two claims share a token: a claim in the same second as the row's REQ_DATE waits", async () => {
    const s = setup();
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 0 });
    const key = { kycRefNo: KYC_REF, seqNo: 1 };
    const first = await s.staging.claim(key);
    assert.ok(first);
    assert.equal(await s.staging.release(first), true);
    assert.equal(s.db.row(KYC_REF, 1)?.claimedAt, s.db.now(), 'release keeps REQ_DATE');
    assert.equal(await s.staging.claim(key), null, 'same second');
    assert.equal(
      await s.staging.release(first),
      false,
      'the released claim cannot release a new one',
    );
    s.db.seconds += 1;
    const next = await s.staging.claim(key);
    assert.ok(next);
    assert.notEqual(next.at, first.at);
  });

  it('two workers claim the same row: one token, one null; the loser cannot write', async () => {
    const s = setup();
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 1, status: 'N', retryCount: 0 });
    const key = { kycRefNo: KYC_REF, seqNo: 1 };
    const [a, b] = await Promise.all([s.staging.claim(key), s.staging.claim(key)]);
    assert.equal([a, b].filter((c) => c !== null).length, 1);
    assert.equal(
      await s.staging.failNew(key, { error: 'TEST' }, { retryCount: 0, reqDate: null }, 0),
      false,
      'a W row is never failed without its token',
    );
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'W');
  });

  it('the same paths with the claim still held behave as before (E on the row and the trigger)', async () => {
    const s = setup();
    newCif(s, CIF, KYC_REF, 1);
    s.workflow.willReturn(failed(KycRequestStatus.FAILED_PERMANENT, 'REIS_ONBOARDING_HTTP_ERROR'));
    await s.service.runOnce();
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'E');
    assert.equal(s.db.trigger(CIF), 'E');
  });
});

describe('TriggerSyncService: revaluation (trigger R)', () => {
  beforeEach(() => logs.clear());

  function sentClean(s: Setup, seqNo = 1, trigger = 'R') {
    s.db.addCif(CIF, KYC_REF, { modNo: 1, trigger });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo,
      status: 'S',
      request: '{"old":true}',
      response: '{"status":"CLEAN"}',
      finalStatus: 'CLEAN',
    });
  }

  it('sends a new submission at the highest SEQ_NO + 1 and keeps the previous one unchanged', async () => {
    const s = setup();
    sentClean(s, 2);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(s.afterQueries(), [
      'details.load',
      'workflow.preview',
      'staging.insertNew',
      'staging.claim',
      'details.load',
      'trigger.markPicked',
      'workflow.submit',
      'staging.complete',
    ]);
    assert.equal(s.workflow.submitted[0].seqNo, 3);
    assert.equal(s.db.row(KYC_REF, 3)?.status, 'S');
    assert.equal(s.db.row(KYC_REF, 2)?.request, '{"old":true}');
    assert.equal(s.db.row(KYC_REF, 2)?.finalStatus, 'CLEAN');
    assert.equal(s.db.trigger(CIF), 'P');
    assert.equal(logs.of('flexcube.trigger.item')[0].revaluation, true);
  });

  it('V1.6: a company revision gets the request REIS last answered (to end removed relationships); an individual not', async () => {
    for (const type of ['C', 'R'] as const) {
      const s = setup();
      s.details.corporate = true;
      s.db.addCif(CIF, KYC_REF, { modNo: 1, trigger: 'R', type });
      s.details.details.set(KYC_REF, detailsOf(KYC_REF));
      s.db.addRow({
        kycRefNo: KYC_REF,
        seqNo: 1,
        status: 'S',
        request: '{"seq":1}',
        response: '{"status":"CLEAN"}',
        finalStatus: 'CLEAN',
      });
      s.db.addRow({
        kycRefNo: KYC_REF,
        seqNo: 2,
        status: 'S',
        request: '{"seq":2}',
        response: '{"status":"CLEAN"}',
        finalStatus: 'CLEAN',
      });
      s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
      await s.service.runOnce();
      assert.equal(s.workflow.submitted[0].seqNo, 3);
      assert.equal(
        s.workflow.submitted[0].previousRequest,
        type === 'C' ? '{"seq":2}' : undefined,
        type,
      );
    }
  });

  it('fix: an R set again by FCUBS while an R is sent is not lost when that send fails (it stays R)', async () => {
    for (const result of [
      failed(KycRequestStatus.FAILED_PERMANENT, 'REIS_ONBOARDING_HTTP_ERROR'),
      failed(KycRequestStatus.VALIDATION_FAILED, 'MISSING_FIELD', 'VALIDATION'),
    ]) {
      const s = setup();
      sentClean(s);
      s.workflow.willReturn(result);
      const submit = s.workflow.submit.bind(s.workflow);
      s.workflow.submit = async (request, options) => {
        const t = s.db.triggers.get(CIF);
        if (t) t.readyToScan = 'R'; // FCUBS: a new revaluation while this one is with REIS
        return submit(request, options);
      };
      await s.service.runOnce();
      assert.equal(s.db.trigger(CIF), 'R', result.outcome === 'FAILED' ? result.code : '');
      assert.equal(s.db.row(KYC_REF, 2)?.status, 'E', 'the failed revision itself is closed');
    }
  });

  it('a failed R with no new signal meanwhile: the trigger goes to E as before', async () => {
    const s = setup();
    sentClean(s);
    s.workflow.willReturn(failed(KycRequestStatus.FAILED_PERMANENT, 'REIS_ONBOARDING_HTTP_ERROR'));
    await s.service.runOnce();
    assert.equal(s.db.trigger(CIF), 'E');
  });

  it('revalues a BLOCKED customer too (a block can come from data entered by mistake)', async () => {
    const s = setup();
    sentClean(s);
    const old = s.db.row(KYC_REF, 1);
    if (old) old.finalStatus = 'BLOCKED';
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.PENDING));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.db.row(KYC_REF, 2)?.finalStatus, 'PENDING');
    assert.equal(s.db.row(KYC_REF, 1)?.finalStatus, 'BLOCKED');
  });

  it("waits while the previous submission is in progress or waiting for REIS' decision", async () => {
    for (const previous of [
      { status: 'W' },
      { status: 'S', finalStatus: 'PENDING' },
      { status: 'S', finalStatus: null, response: '{"status":"PENDING"}' },
    ]) {
      const s = setup();
      sentClean(s);
      Object.assign(s.db.row(KYC_REF, 1) as object, previous);

      assert.deepEqual(await s.service.runOnce(), summary({}));
      assert.equal(s.db.trigger(CIF), 'R');
      assert.equal(s.db.row(KYC_REF, 2), undefined);
    }
  });

  it('a revaluation that fails validation is E and comes back through the recheck', async () => {
    const s = setup();
    sentClean(s);
    s.details.details.set(KYC_REF, new Error('KYC details not found'));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, failed: 1 }));
    assert.equal(s.db.row(KYC_REF, 2)?.status, 'E');
    assert.match(s.db.row(KYC_REF, 2)?.response ?? '', /"stage":"VALIDATION"/);
    assert.equal(s.db.trigger(CIF), 'E');
    assert.equal(s.db.row(KYC_REF, 1)?.status, 'S');
  });

  it('takes back its own N row when the claim was handed back before the trigger was picked', async () => {
    const s = setup();
    sentClean(s);
    s.db.addRow({ kycRefNo: KYC_REF, seqNo: 2, status: 'N', retryCount: 1 });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.submitted[0].seqNo, 2);
    assert.equal(s.db.row(KYC_REF, 3), undefined);
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('R after a refused or given-up submission (staging E) starts a new one', async () => {
    const s = setup();
    sentClean(s);
    Object.assign(s.db.row(KYC_REF, 1) as object, {
      status: 'E',
      finalStatus: null,
      response: '{"error":"REIS_TIMEOUT","attempts":3}',
    });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.submitted[0].seqNo, 2);
  });
});

describe('TriggerSyncService: a trigger that keeps coming back to R (UAT1, 08/12/2026)', () => {
  beforeEach(() => logs.clear());

  /** The request the scripted workflow builds from detailsOf(KYC_REF): what REIS received last time. */
  const SAME_AS_SENT = JSON.stringify({ systemId: CIF, profession: 'ENG' });

  function sent(s: Setup, request: string) {
    s.db.addCif(CIF, KYC_REF, { modNo: 1, trigger: 'R' });
    s.details.details.set(KYC_REF, detailsOf(KYC_REF));
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 1,
      status: 'S',
      request,
      response: '{"status":"CLEAN"}',
      finalStatus: 'CLEAN',
    });
  }

  it('R with data unchanged since the last request sent: nothing sent, nothing staged, trigger back to P', async () => {
    const s = setup();
    sent(s, SAME_AS_SENT);

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.deepEqual(s.afterQueries(), ['details.load', 'workflow.preview', 'trigger.markPicked']);
    assert.equal(s.workflow.submitted.length, 0);
    assert.equal(s.db.rowsOf(KYC_REF).length, 1);
    assert.equal(s.db.trigger(CIF), 'P');
    assert.deepEqual(
      logs.of('flexcube.trigger.revaluationUnchanged').map((l) => [l.kycRefNo, l.seqNo]),
      [[KYC_REF, 2]],
    );
  });

  it('a request stored with systemName "Flexcube" counts as unchanged once the adapter sends "FLEXCUBE"', async () => {
    const s = setup();
    sent(s, JSON.stringify({ systemId: CIF, profession: 'ENG', systemName: 'Flexcube' }));
    s.workflow.preview = async (r) => ({
      systemId: r.CUSTOMER_NO,
      profession: r.individual?.PROFESSION ?? null,
      systemName: 'FLEXCUBE',
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, skipped: 1 }));
    assert.equal(s.workflow.submitted.length, 0);
    assert.equal(s.db.trigger(CIF), 'P');
  });

  it('R after a submission whose attempts were given up (REIS 500) sends the same data again', async () => {
    const s = setup();
    sent(s, '{"before":"update"}');
    s.db.addRow({
      kycRefNo: KYC_REF,
      seqNo: 2,
      status: 'E',
      request: SAME_AS_SENT,
      response: '{"error":"REIS_ONBOARDING_HTTP_5XX","attempts":5}',
    });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.submitted[0].seqNo, 3);
  });

  it('FCUBS setting R again after every send: one submission, then nothing however many passes run', async () => {
    const s = setup();
    sent(s, '{"before":"correction"}');
    // REIS receives the request built from today's data (what preview() builds), stored as REQUEST
    s.workflow.willReturn({
      ...onboarded(ReisOnboardingStatus.CLEAN),
      reisRequest: JSON.parse(SAME_AS_SENT),
    } as KycSubmissionResult);

    for (let pass = 0; pass < 20; pass++) {
      await s.service.runOnce();
      const t = s.db.triggers.get(CIF);
      if (t) t.readyToScan = 'R'; // the external process flips it back at once
      s.db.seconds += 60; // well past the minimum gap
    }
    assert.equal(s.workflow.submitted.length, 1);
    assert.equal(s.db.rowsOf(KYC_REF).length, 2);
    assert.ok(logs.of('flexcube.trigger.revaluationUnchanged').length > 10);
  });

  it('a changed R within the minimum gap waits; after the gap it is sent', async () => {
    const s = setup({ revalueMinGapMs: 300_000 });
    sent(s, '{"first":true}');
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    await s.service.runOnce();
    assert.equal(s.workflow.submitted.length, 1);

    // the data changes again right after: the new R waits for the gap
    const t = s.db.triggers.get(CIF);
    if (t) t.readyToScan = 'R';
    s.details.details.set(
      KYC_REF,
      detailsOf(KYC_REF, (r) => (r.individual!.PROFESSION = 'DOC')),
    );
    s.db.seconds += 60;
    assert.deepEqual(await s.service.runOnce(), summary({}));
    assert.equal(s.db.trigger(CIF), 'R');

    s.db.seconds += 300;
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.equal(s.workflow.submitted.length, 2);
  });
});

describe('TriggerSyncService: SCAN_TIME', () => {
  beforeEach(() => logs.clear());

  it('writes SCAN_TIME right before the send when enabled, never when disabled', async () => {
    const on = setup({ scanTimeEnabled: true });
    newCif(on);
    on.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    await on.service.runOnce();
    const names = on.afterQueries();
    assert.equal(names.indexOf('trigger.markScanTime'), names.indexOf('workflow.submit') - 1);
    assert.ok(on.db.scanTimes.has(CIF));

    const off = setup();
    newCif(off);
    off.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    await off.service.runOnce();
    assert.ok(!off.afterQueries().includes('trigger.markScanTime'));
  });

  it('a failed SCAN_TIME write is logged and the customer is still sent', async () => {
    const s = setup({ scanTimeEnabled: true });
    newCif(s);
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));
    s.db.fault('trigger.markScanTime', () => {
      throw oraError('ORA-00904');
    });

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(
      logs.of('flexcube.trigger.scanTimeFailed').map((l) => l.error),
      ['ORA-00904'],
    );
  });
});

describe('TriggerSyncService: selection', () => {
  beforeEach(() => logs.clear());

  it('passes batch size, corporate support and the delays in whole seconds (rounded up)', async () => {
    const s = setup({ batchSize: 7, retryDelayMs: 1_500, recheckDelayMs: 300_000, now: () => 42 });
    s.details.corporate = true;

    assert.deepEqual(await s.service.runOnce(), summary({}));
    assert.deepEqual(
      s.db.calls.map((c) => [c.name, c.args]),
      [
        ['staging.recoverStale', [STALE_CLAIM_MINUTES]],
        ['details.refreshCorporateSupport', [42]],
        ['trigger.findReady', [7, true]],
        ['trigger.findRevaluations', [7, true, 300]],
        ['trigger.findRetryDue', [7, true, 2]],
        ['trigger.findRecheckDue', [7, true, 300]],
      ],
    );
    assert.deepEqual(logs.of('flexcube.trigger.run'), []);
  });

  it('logs recovered stale claims', async () => {
    const s = setup();
    s.staging.staleRows = 2;
    await s.service.runOnce();
    assert.deepEqual(
      logs.of('flexcube.trigger.staleRecovered').map((l) => l.recovered),
      [2],
    );
  });

  it('processes new revisions, then retries, then rechecks', async () => {
    const s = setup();
    newCif(s, '00000001', 'KYC-T-READY');
    s.db.addCif('00000002', 'KYC-T-RETRY', { trigger: 'P' });
    s.details.details.set('KYC-T-RETRY', detailsOf('KYC-T-RETRY'));
    s.db.addRow({ kycRefNo: 'KYC-T-RETRY', seqNo: 1, status: 'N', retryCount: 1 });
    s.db.addCif('00000003', 'KYC-T-RECHECK', { trigger: 'E' });
    s.details.details.set('KYC-T-RECHECK', detailsOf('KYC-T-RECHECK'));
    s.db.addRow({
      kycRefNo: 'KYC-T-RECHECK',
      seqNo: 1,
      status: 'E',
      response: '{"stage":"VALIDATION"}',
    });
    s.workflow.willReturn(
      onboarded(ReisOnboardingStatus.CLEAN),
      onboarded(ReisOnboardingStatus.CLEAN),
      onboarded(ReisOnboardingStatus.CLEAN),
    );

    assert.deepEqual(await s.service.runOnce(), summary({ found: 3, sent: 3 }));
    assert.deepEqual(
      s.workflow.submitted.map((x) => [x.request.KYC_REF_NO, x.request.CUSTOMER_NO]),
      [
        ['KYC-T-READY', '00000001'],
        ['KYC-T-RETRY', '00000002'],
        ['KYC-T-RECHECK', '00000003'],
      ],
    );
  });

  it('sends only allow-listed CIFs (exact text), from every selection', async () => {
    const s = setup({ cifAllowlist: new Set(['00000002']) });
    newCif(s, '00000001', 'KYC-T-201');
    newCif(s, '00000002', 'KYC-T-202');
    newCif(s, '00000003', 'KYC-T-203');
    s.db.addCif('00000004', 'KYC-T-204', { trigger: 'P' });
    s.db.addRow({ kycRefNo: 'KYC-T-204', seqNo: 1, status: 'N', retryCount: 1 });
    s.workflow.willReturn(onboarded(ReisOnboardingStatus.CLEAN));

    assert.deepEqual(await s.service.runOnce(), summary({ found: 1, sent: 1 }));
    assert.deepEqual(
      s.workflow.submitted.map((x) => x.request.CUSTOMER_NO),
      ['00000002'],
    );
    assert.equal(s.db.trigger('00000001'), 'U');
    assert.equal(s.db.row('KYC-T-201', 1), undefined);
    assert.equal(s.db.row('KYC-T-204', 1)?.status, 'N');

    const noZeros = setup({ cifAllowlist: new Set(['12345']) });
    newCif(noZeros, CIF);
    assert.deepEqual(await noZeros.service.runOnce(), summary({}));
  });
});

describe('createTriggerSync (FLEXCUBE_* configuration)', () => {
  const deps = (): TriggerSyncDeps => ({
    mapper: { map: () => assert.fail('not used') },
    transformer: { transform: async () => assert.fail('not used') },
    cases: new InMemoryKycCaseRepository(),
    reis: new FakeReis(),
    updater: new RecordingStatusUpdater(),
  });
  const flexcube = (env: Record<string, string> = {}) =>
    loadConfiguration({ FLEXCUBE_POLL_ENABLED: 'true', ...env }).flexcube;

  it('returns null when polling is off, even without a database', () => {
    assert.equal(createTriggerSync(null, deps(), loadConfiguration({}).flexcube), null);
  });

  it('refuses to start without the database, with a bad cut-off date or a bad allow-list', () => {
    assert.throws(
      () => createTriggerSync(null, deps(), flexcube()),
      (e: unknown) =>
        e instanceof FlexcubeSyncConfigError &&
        e.message === 'FLEXCUBE_POLL_ENABLED=true requires the FLEXCUBE database (FLEXCUBE_DB_*)',
    );
    const db = new RecordingSqlExecutor();
    assert.throws(
      () => createTriggerSync(db, deps(), flexcube({ FLEXCUBE_SYNC_START_DATE: '2026-02-30' })),
      /FLEXCUBE_SYNC_START_DATE must be an ISO date or timestamp \(or empty for no cut-off\)/,
    );
    for (const list of ['00012345,abc', '0001 2345', `${'1'.repeat(37)}`]) {
      assert.throws(
        () => createTriggerSync(db, deps(), flexcube({ FLEXCUBE_SYNC_CIF_ALLOWLIST: list })),
        /FLEXCUBE_SYNC_CIF_ALLOWLIST must list CIFs \(comma separated\)/,
      );
    }
    assert.throws(
      () => createTriggerSync(db, deps(), flexcube({ FLEXCUBE_STAGING_TABLE: 'X;DROP' })),
      /FLEXCUBE_STAGING_TABLE is not a valid Oracle table name/,
    );
    assert.throws(
      () => createTriggerSync(db, deps(), flexcube({ FLEXCUBE_STAGING_STATUS_IN_PROGRESS: 'w' })),
      /FLEXCUBE_STAGING_STATUS_IN_PROGRESS must be one uppercase letter/,
    );
    assert.throws(
      () => createTriggerSync(db, deps(), flexcube({ FLEXCUBE_KEYPERSON_TYPE_COLUMN: 'A.B' })),
      /FLEXCUBE_KEYPERSON_TYPE_COLUMN is not a valid Oracle column name/,
    );
  });

  it('wires the real source and repository: an empty pass issues valid SQL only', async () => {
    const db = new RecordingSqlExecutor();
    db.rowsAffected = 0;
    const sync = createTriggerSync(
      db,
      deps(),
      flexcube({
        FLEXCUBE_SYNC_START_DATE: '2026-11-01',
        FLEXCUBE_SYNC_CIF_ALLOWLIST: ' 00012345 , 00067890 ',
        FLEXCUBE_POLL_BATCH_SIZE: '500',
      }),
    );
    assert.ok(sync instanceof TriggerSyncService);

    assert.deepEqual(await sync.runOnce(), summary({}));
    assert.deepEqual(
      db.statements.map((x) => [x.kind, Object.keys(x.binds)]),
      [
        ['execute', ['targetStatus', 'sourceStatus', 'ageMinutes']],
        ['query', ['columnName']],
        ['query', ['readyStatus', 'since', 'maxRows']],
        [
          'query',
          [
            'newStatus',
            'revalueStatus',
            'claimedStatus',
            'doneStatus',
            'pendingWord',
            'pendingAnswer',
            'minGapSeconds',
            'maxRows',
          ],
        ],
        ['query', ['newStatus', 'delaySeconds', 'pickedStatus', 'maxRows']],
        [
          'query',
          [
            'errorStatus',
            'failedStatus',
            'newStatus',
            'validationMarker',
            'rejectedMarker',
            'refusedAgainMarker',
            'delaySeconds',
            'maxRows',
          ],
        ],
      ],
    );
    assert.deepEqual(db.statements[2].binds, {
      readyStatus: 'U',
      since: '2026-11-01T00:00:00',
      maxRows: 200,
    });
    assert.equal(db.statements[3].binds.claimedStatus, 'W');
    assert.equal(db.statements[4].binds.delaySeconds, 60);
    assert.equal(db.statements[5].binds.delaySeconds, 300);
  });
});
