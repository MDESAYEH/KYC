import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../src/common/kyc-status';
import { StagingRowNotUpdatedError } from '../src/flexcube/staging/staging-flexcube-status-updater';
import { FinalStatusOutcome, FinalStatusResult, KycCase } from '../src/persistence/kyc-case';
import { ReisFinalStatus, ReisOnboardingStatus } from '../src/reis/reis-status';
import { HTTP_STATUS_FOR_RESULT } from '../src/webhook/customer-status.controller';
import { CustomerStatusService } from '../src/webhook/customer-status.service';
import {
  BearerWebhookSecurityStrategy,
  createWebhookSecurityStrategy,
  DenyAllWebhookSecurityStrategy,
  UnrestrictedDevWebhookSecurityStrategy,
  WebhookSecurityConfigError,
} from '../src/webhook/webhook-security';
import { IWebhookSecurityStrategy } from '../src/webhook/webhook.interfaces';
import { CIF, KYC_REF, kycCase } from './support/builders';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { InMemoryWebhookEvents, RecordingStatusUpdater } from './support/fakes';

/** Synthetic webhook token (only for these tests). */
const TOKEN = 'test-only-webhook-token-0123456789abcdef';
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

/** The in-memory repository, whose applyFinalStatus can be scripted to return a given outcome. */
class Cases extends InMemoryKycCaseRepository {
  next: FinalStatusResult | null = null;
  readonly applied: [string, ReisFinalStatus, number | null | undefined][] = [];

  override async applyFinalStatus(
    systemId: string,
    status: ReisFinalStatus,
    reisCustomerId?: number | null,
  ): Promise<FinalStatusResult> {
    this.applied.push([systemId, status, reisCustomerId]);
    return this.next ?? super.applyFinalStatus(systemId, status, reisCustomerId);
  }
}

function setup(security: IWebhookSecurityStrategy = new BearerWebhookSecurityStrategy(TOKEN)) {
  const cases = new Cases();
  const events = new InMemoryWebhookEvents();
  const updater = new RecordingStatusUpdater();
  const service = new CustomerStatusService(security, cases, events, updater);
  const call = (body: unknown, headers: Record<string, string | string[] | undefined> = AUTH) =>
    service.handle({ headers, remoteAddress: '10.0.0.9', body });
  return { cases, events, updater, service, call };
}

/** A case REIS answered PENDING (the only state a callback finalizes). */
const pending = (over: Partial<KycCase> = {}) =>
  kycCase({
    internalRequestStatus: KycRequestStatus.REIS_PENDING,
    reisOnboardingStatus: ReisOnboardingStatus.PENDING,
    reisId: '247',
    seqNo: 2,
    ...over,
  });

const callback = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: 'CUSTOMER',
  systemId: CIF,
  customerId: 247,
  systemName: 'Flexcube',
  ServiceType: 'CUSTOMER_STATUS',
  ...over,
});

describe('CustomerStatusService.handle: applying the REIS decision', () => {
  beforeEach(() => logs.clear());

  it('APPLIED: stores the decision, tells FLEXCUBE exactly once, audits APPLIED', async () => {
    const s = setup();
    const stored = s.cases.seed(pending());

    assert.deepEqual(await s.call(callback()), { result: 'APPLIED', eventId: 'evt-1' });

    assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.CUSTOMER, 247]]);
    assert.deepEqual(s.updater.updates, [
      {
        kycRefNo: KYC_REF,
        customerNo: CIF,
        finalStatus: ReisFinalStatus.CUSTOMER,
        seqNo: 2,
        reisCustomerId: 247,
        idempotencyKey: `${stored.internalId}:CUSTOMER`,
      },
    ]);
    const after = s.cases.get(stored.internalId);
    assert.equal(after?.internalRequestStatus, KycRequestStatus.FINALIZED);
    assert.equal(after?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(after?.reisCustomerId, 247);
    assert.equal(after?.flexcubeUpdateStatus, FlexcubeUpdateStatus.APPLIED);
    assert.equal(after?.flexcubeUpdateAttemptCount, 1);

    const [started] = s.events.started;
    assert.ok(started.receivedAt instanceof Date);
    assert.deepEqual(
      { ...started, receivedAt: undefined },
      {
        receivedAt: undefined,
        systemId: CIF,
        incomingStatus: 'CUSTOMER',
        incomingCustomerId: 247,
        systemName: 'Flexcube',
        serviceType: 'CUSTOMER_STATUS',
      },
    );
    assert.deepEqual(s.events.completed, [
      {
        eventId: 'evt-1',
        completion: { processingResult: 'APPLIED', kycCaseInternalId: stored.internalId },
      },
    ]);
    assert.deepEqual(
      logs.all().map((l) => [l.level, l.message]),
      [
        [
          'log',
          {
            event: 'customerStatus.processed',
            eventId: 'evt-1',
            result: 'APPLIED',
            internalId: stored.internalId,
          },
        ],
      ],
    );
  });

  it('BLOCKED is applied the same way', async () => {
    const s = setup();
    s.cases.seed(pending());

    assert.equal((await s.call(callback({ status: 'BLOCKED' }))).result, 'APPLIED');
    assert.deepEqual(
      s.updater.updates.map((u) => u.finalStatus),
      [ReisFinalStatus.BLOCKED],
    );
  });

  it('UPDATE_FAILED: the decision stays stored, the FLEXCUBE update is recorded as FAILED', async () => {
    const s = setup();
    const stored = s.cases.seed(pending());
    s.updater.failWith = new StagingRowNotUpdatedError();

    assert.deepEqual(await s.call(callback()), { result: 'UPDATE_FAILED', eventId: 'evt-1' });

    const after = s.cases.get(stored.internalId);
    assert.equal(after?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(after?.flexcubeUpdateStatus, FlexcubeUpdateStatus.FAILED);
    assert.equal(after?.flexcubeUpdateErrorCode, 'FLEXCUBE_UPDATE_FAILED');
    assert.equal(
      after?.flexcubeUpdateErrorMessage,
      'FLEXCUBE status update failed (StagingRowNotUpdatedError)',
    );
    assert.deepEqual(s.events.completed[0].completion, {
      processingResult: 'UPDATE_FAILED',
      kycCaseInternalId: stored.internalId,
      detailCode: 'FLEXCUBE_UPDATE_FAILED',
    });
    assert.equal(logs.all()[0].level, 'warn');
  });

  const audited: [FinalStatusOutcome, boolean, 'log' | 'warn'][] = [
    ['DUPLICATE', true, 'log'],
    ['CONFLICT', true, 'warn'],
    ['UNKNOWN_CASE', false, 'warn'],
    ['INCONSISTENT_STATE', true, 'warn'],
    ['RECONCILIATION_REQUIRED', true, 'warn'],
    ['CUSTOMER_ID_MISMATCH', true, 'warn'],
  ];
  for (const [outcome, withCase, level] of audited) {
    it(`${outcome}: audited with that result, nothing sent to FLEXCUBE`, async () => {
      const s = setup();
      const known = withCase ? s.cases.seed(pending()) : null;
      s.cases.next = { outcome, kycCase: known };

      assert.deepEqual(await s.call(callback()), { result: outcome, eventId: 'evt-1' });

      assert.deepEqual(s.events.completed, [
        {
          eventId: 'evt-1',
          completion: {
            processingResult: outcome,
            kycCaseInternalId: known?.internalId ?? null,
            detailCode: outcome,
          },
        },
      ]);
      assert.deepEqual(s.updater.updates, []);
      assert.ok(!s.cases.calls.includes('recordFlexcubeUpdateResult'));
      assert.equal(logs.all()[0].level, level);
    });
  }

  it('with the in-memory case semantics: a second identical callback is DUPLICATE, a different one CONFLICT', async () => {
    const s = setup();
    s.cases.seed(pending());

    assert.equal((await s.call(callback())).result, 'APPLIED');
    assert.equal((await s.call(callback())).result, 'DUPLICATE');
    assert.equal((await s.call(callback({ status: 'BLOCKED' }))).result, 'CONFLICT');
    assert.equal(s.updater.updates.length, 1);
  });
});

describe('CustomerStatusService.handle: security', () => {
  beforeEach(() => logs.clear());

  it('rejects a call without the bearer token before reading the body', async () => {
    const s = setup();
    let touched = false;
    const body = {
      get status() {
        touched = true;
        return 'CUSTOMER';
      },
    };

    const outcome = await s.call(body, { 'content-type': 'application/json' });

    assert.deepEqual(outcome, { result: 'SECURITY_REJECTED', eventId: 'evt-1' });
    assert.equal(touched, false);
    assert.deepEqual(s.cases.calls, []);
    assert.deepEqual(
      s.events.started.map((e) => ({ ...e, receivedAt: undefined })),
      [
        {
          receivedAt: undefined,
          processingResult: 'SECURITY_REJECTED',
          detailCode: 'SECURITY_REJECTED',
        },
      ],
    );
    assert.deepEqual(s.events.completed[0].completion, {
      processingResult: 'SECURITY_REJECTED',
      detailCode: 'SECURITY_REJECTED',
    });
  });

  it('logs who called and the shape of the credential, never the credential', async () => {
    const s = setup();
    const cases: [Record<string, string | string[] | undefined>, unknown, number][] = [
      [{ authorization: 'Bearer wrong-token' }, 'Bearer', 11],
      [{ authorization: TOKEN }, '(no scheme)', TOKEN.length],
      [{ authorization: ['Bearer x'] }, null, 0],
      [{}, null, 0],
    ];
    for (const [headers, scheme, length] of cases) {
      logs.clear();
      assert.equal((await s.call(callback(), headers)).result, 'SECURITY_REJECTED');
      const [rejected] = logs.of('customerStatus.securityRejected');
      assert.deepEqual(rejected, {
        event: 'customerStatus.securityRejected',
        remoteAddress: '10.0.0.9',
        headerNames: Object.keys(headers),
        authorizationScheme: scheme,
        credentialLength: length,
      });
      assert.ok(!logs.text().includes(TOKEN));
      assert.ok(!logs.text().includes('wrong-token'));
    }
  });

  it('a failing or non-boolean strategy never lets a call through; an async true does', async () => {
    const throwing = setup({
      authorize: () => {
        throw new Error('broken');
      },
    });
    assert.equal((await throwing.call(callback())).result, 'SECURITY_REJECTED');

    const truthy = setup({ authorize: () => 'yes' as unknown as boolean });
    assert.equal((await truthy.call(callback())).result, 'SECURITY_REJECTED');

    const asyncTrue = setup({ authorize: async () => true });
    asyncTrue.cases.seed(pending());
    assert.equal((await asyncTrue.call(callback(), {})).result, 'APPLIED');
  });

  it('auditMalformedRequest: INVALID with the given code, or SECURITY_REJECTED without the token', async () => {
    const s = setup();
    const ok = await s.service.auditMalformedRequest({ headers: AUTH }, 'MALFORMED_JSON');
    assert.deepEqual(ok, { result: 'INVALID', eventId: 'evt-1' });
    assert.deepEqual(
      s.events.started.map((e) => ({ ...e, receivedAt: undefined })),
      [{ receivedAt: undefined, detailCode: 'MALFORMED_JSON' }],
    );
    assert.deepEqual(s.events.completed[0].completion, {
      processingResult: 'INVALID',
      detailCode: 'MALFORMED_JSON',
    });

    const rejected = await s.service.auditMalformedRequest({ headers: {} }, 'MALFORMED_JSON');
    assert.equal(rejected.result, 'SECURITY_REJECTED');
  });
});

describe('CustomerStatusService.handle: callback shapes', () => {
  beforeEach(() => logs.clear());

  it('accepts "Status" for "status" (V1.5 attribute table), and both when they agree', async () => {
    const capital = setup();
    capital.cases.seed(pending());
    const body = callback({ Status: 'BLOCKED' });
    delete body.status;
    assert.equal((await capital.call(body)).result, 'APPLIED');
    assert.deepEqual(capital.cases.applied, [[CIF, ReisFinalStatus.BLOCKED, 247]]);
    assert.equal(capital.events.started[0].incomingStatus, 'BLOCKED');

    const both = setup();
    both.cases.seed(pending());
    assert.equal((await both.call(callback({ Status: 'CUSTOMER' }))).result, 'APPLIED');
  });

  it('"status" and "Status" with different values is INVALID', async () => {
    const s = setup();
    s.cases.seed(pending());

    assert.equal((await s.call(callback({ Status: 'BLOCKED' }))).result, 'INVALID');
    assert.deepEqual(s.cases.applied, []);
    assert.equal(s.events.started[0].detailCode, 'INVALID_PAYLOAD:status');
    assert.equal(s.events.started[0].incomingStatus, 'CUSTOMER');
  });

  for (const key of ['systemID', 'SystemId', 'system_id', 'SYSTEM_ID', 'System_Id']) {
    it(`takes the systemId spelled "${key}"`, async () => {
      const s = setup();
      s.cases.seed(pending());
      // no customerId: the case can only be found through the systemId spelling
      const body = callback({ [key]: CIF });
      delete body.systemId;
      delete body.customerId;

      assert.equal((await s.call(body)).result, 'APPLIED');
      assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.CUSTOMER, undefined]]);
      assert.equal(s.events.started[0].systemId, CIF);
      assert.ok(!s.cases.calls.includes('findByReisCustomerId'));
    });
  }

  it('takes a numeric systemId as text; the case is then found without the leading zeros', async () => {
    const s = setup();
    s.cases.seed(pending());

    assert.equal((await s.call(callback({ systemId: 12345 }))).result, 'APPLIED');
    assert.deepEqual(s.cases.applied, [['12345', ReisFinalStatus.CUSTOMER, 247]]);
    assert.equal(s.events.started[0].systemId, '12345');
  });

  it('a non-integer numeric systemId is INVALID', async () => {
    const s = setup();
    assert.equal((await s.call(callback({ systemId: 12.5 }))).result, 'INVALID');
    assert.equal(s.events.started[0].detailCode, 'INVALID_PAYLOAD:systemId');
  });

  it('CURRENT BEHAVIOUR: with two systemId spellings the first key of the body wins', async () => {
    const s = setup();
    s.cases.seed(pending());
    const body = { system_id: 'OTHER', ...callback() };

    assert.equal((await s.call(body)).result, 'UNKNOWN_CASE');
    assert.deepEqual(s.cases.applied, [['OTHER', ReisFinalStatus.CUSTOMER, 247]]);
  });

  it('REIS UAT shape (no systemId): finds the case by the REIS customer id', async () => {
    const s = setup();
    const stored = s.cases.seed(pending());
    const uat = {
      _hash: 'Testhashvalue',
      status: 'CUSTOMER',
      customerId: 247,
      systemName: 'Flexcube',
      ServiceType: 'CUSTOMER_STATUS',
      businessKey: '247',
    };

    assert.equal((await s.call(uat)).result, 'APPLIED');
    assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.CUSTOMER, 247]]);
    assert.equal(s.events.started[0].systemId, CIF);
    assert.equal(s.events.started[0].incomingCustomerId, 247);
    assert.equal(s.cases.get(stored.internalId)?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.ok(!logs.text().includes('Testhashvalue'));
  });

  it('the REIS customer id may come as text, or only as businessKey', async () => {
    for (const ids of [{ customerId: '247' }, { businessKey: '247' }, { businessKey: 247 }]) {
      const s = setup();
      s.cases.seed(pending());
      const body = { status: 'BLOCKED', ...ids };

      assert.equal((await s.call(body)).result, 'APPLIED', JSON.stringify(ids));
      assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.BLOCKED, 247]]);
      assert.equal(s.events.started[0].incomingCustomerId, 247);
    }
  });

  it('without systemId and without a single matching case the callback is INVALID', async () => {
    const unknown = setup();
    assert.equal((await unknown.call({ status: 'CUSTOMER', customerId: 999 })).result, 'INVALID');
    assert.equal(unknown.events.started[0].detailCode, 'INVALID_PAYLOAD:systemId');

    const asText = setup();
    assert.equal((await asText.call({ status: 'CUSTOMER', customerId: '999' })).result, 'INVALID');
    assert.equal(asText.events.started[0].detailCode, 'INVALID_PAYLOAD:systemId,customerId');
    assert.equal(asText.events.started[0].incomingCustomerId, null);

    const ambiguous = setup();
    ambiguous.cases.seed(pending());
    ambiguous.cases.seed(
      pending({
        internalId: '22222222-2222-4222-8222-222222222222',
        kycRefNo: 'K2',
        reisSystemId: '00099999',
      }),
    );
    assert.equal((await ambiguous.call({ status: 'CUSTOMER', customerId: 247 })).result, 'INVALID');

    const notAnId = setup();
    notAnId.cases.seed(pending());
    assert.equal(
      (await notAnId.call({ status: 'CUSTOMER', customerId: '24.7' })).result,
      'INVALID',
    );
    assert.ok(!notAnId.cases.calls.includes('findByReisCustomerId'));
  });

  const invalid: [string, unknown, string][] = [
    ['null body', null, 'INVALID_PAYLOAD:body'],
    ['array body', [callback()], 'INVALID_PAYLOAD:body'],
    ['text body', 'CUSTOMER', 'INVALID_PAYLOAD:body'],
    ['unknown status', callback({ status: 'APPROVED' }), 'INVALID_PAYLOAD:status'],
    ['onboarding status', callback({ status: 'CLEAN' }), 'INVALID_PAYLOAD:status'],
    ['blank systemId', callback({ systemId: '' }), 'INVALID_PAYLOAD:systemId'],
    ['text customerId', callback({ customerId: 'abc' }), 'INVALID_PAYLOAD:customerId'],
    ['other ServiceType', callback({ ServiceType: 'OTHER' }), 'INVALID_PAYLOAD:ServiceType'],
    ['numeric systemName', callback({ systemName: 7 }), 'INVALID_PAYLOAD:systemName'],
    [
      'several fields, in DTO order',
      callback({ ServiceType: 'X', status: 'X', systemId: 1.5 }),
      'INVALID_PAYLOAD:status,systemId,ServiceType',
    ],
  ];
  for (const [name, body, detailCode] of invalid) {
    it(`INVALID: ${name}`, async () => {
      const s = setup();
      s.cases.seed(pending());

      assert.deepEqual(await s.call(body), { result: 'INVALID', eventId: 'evt-1' });
      assert.deepEqual(s.cases.applied, []);
      assert.equal(s.events.started[0].detailCode, detailCode);
      assert.deepEqual(s.events.completed[0].completion, {
        processingResult: 'INVALID',
        detailCode,
      });
      const [logged] = logs.of('customerStatus.invalid');
      assert.deepEqual(logged.fields, detailCode.replace('INVALID_PAYLOAD:', '').split(','));
      assert.deepEqual(
        logged.received,
        typeof body === 'object' && body !== null && !Array.isArray(body) ? Object.keys(body) : [],
      );
    });
  }

  it('ignores unknown extra fields and nullable customerId', async () => {
    const s = setup();
    s.cases.seed(pending());
    assert.equal(
      (await s.call(callback({ customerId: null, extra: { nested: true }, _hash: 'x' }))).result,
      'APPLIED',
    );
    assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.CUSTOMER, null]]);
    assert.equal(s.events.started[0].incomingCustomerId, null);
  });
});

describe('webhook security strategy and HTTP status', () => {
  it('bearer: constant-time comparison of the exact token; scheme case-insensitive', () => {
    const bearer = new BearerWebhookSecurityStrategy(TOKEN);
    const allowed = (authorization: string | string[] | undefined) =>
      bearer.authorize({ headers: { authorization } });
    assert.equal(allowed(`Bearer ${TOKEN}`), true);
    assert.equal(allowed(`bearer   ${TOKEN}  `), true);
    for (const bad of [
      undefined,
      [`Bearer ${TOKEN}`],
      TOKEN,
      `Basic ${TOKEN}`,
      `Bearer ${TOKEN} extra`,
      `Bearer ${TOKEN}x`,
      `Bearer ${TOKEN.slice(1)}`,
    ]) {
      assert.equal(allowed(bad), false, String(bad));
    }
  });

  it('createWebhookSecurityStrategy: bearer needs 32+ characters; unset denies all; dev mode never in production', () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) };

    assert.ok(
      createWebhookSecurityStrategy('bearer', 'production', logger, ` ${TOKEN} `) instanceof
        BearerWebhookSecurityStrategy,
    );
    assert.throws(
      () => createWebhookSecurityStrategy('bearer', 'development', logger, ` ${'x'.repeat(31)} `),
      (e: unknown) =>
        e instanceof WebhookSecurityConfigError &&
        e.message ===
          'WEBHOOK_SECURITY_MODE=bearer requires WEBHOOK_BEARER_TOKEN of at least 32 characters.',
    );
    assert.throws(
      () => createWebhookSecurityStrategy('bearer', 'development', logger),
      WebhookSecurityConfigError,
    );

    const denyAll = createWebhookSecurityStrategy(undefined, 'production', logger);
    assert.ok(denyAll instanceof DenyAllWebhookSecurityStrategy);
    assert.equal(denyAll.authorize(), false);

    assert.ok(
      createWebhookSecurityStrategy('unrestricted-dev', 'development', logger) instanceof
        UnrestrictedDevWebhookSecurityStrategy,
    );
    assert.throws(
      () => createWebhookSecurityStrategy('unrestricted-dev', 'production', logger),
      /not allowed in production/,
    );
    assert.throws(
      () => createWebhookSecurityStrategy('Bearer', 'development', logger),
      /WEBHOOK_SECURITY_MODE "Bearer" is not supported/,
    );
    assert.deepEqual(warnings, [
      'Webhook security is not configured (WEBHOOK_SECURITY_MODE): /customerStatus will reject every call.',
      'Webhook security is UNRESTRICTED (development/test mode only).',
    ]);
  });

  it('maps every result to its HTTP status', () => {
    assert.deepEqual(HTTP_STATUS_FOR_RESULT, {
      APPLIED: 200,
      DUPLICATE: 200,
      UPDATE_FAILED: 200,
      INVALID: 400,
      SECURITY_REJECTED: 401,
      UNKNOWN_CASE: 404,
      CONFLICT: 409,
      INCONSISTENT_STATE: 409,
      RECONCILIATION_REQUIRED: 409,
      CUSTOMER_ID_MISMATCH: 409,
    });
  });
});

describe('CustomerStatusService.handle: callbacks around V1.6 and sends repeated (review 22/12/2026)', () => {
  beforeEach(() => logs.clear());

  /** V1.6 callback shape: systemId and systemName FLEXCUBE (upper case) are sent. */
  const v16 = (over: Record<string, unknown> = {}) => callback({ systemName: 'FLEXCUBE', ...over });

  it('with systemId (V1.6 shape): APPLIED on the PENDING revision', async () => {
    const s = setup();
    const stored = s.cases.seed(pending());
    assert.equal((await s.call(v16())).result, 'APPLIED');
    assert.deepEqual(s.cases.applied, [[CIF, ReisFinalStatus.CUSTOMER, 247]]);
    assert.equal(s.cases.get(stored.internalId)?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(s.updater.updates.length, 1);
  });

  it('without systemId: found by the REIS customer id; unknown id: INVALID, nothing applied', async () => {
    const s = setup();
    s.cases.seed(pending());
    const { systemId: _drop, ...noId } = v16();
    void _drop;
    assert.equal((await s.call(noId)).result, 'APPLIED');
    const other = setup();
    other.cases.seed(pending());
    assert.equal((await other.call({ ...noId, customerId: 999 })).result, 'INVALID');
    assert.equal(other.updater.updates.length, 0);
  });

  it('duplicate: the same decision again is DUPLICATE (200), FLEXCUBE told once', async () => {
    const s = setup();
    s.cases.seed(pending());
    assert.equal((await s.call(v16())).result, 'APPLIED');
    assert.equal((await s.call(v16())).result, 'DUPLICATE');
    assert.equal((await s.call(v16({ systemId: undefined }))).result, 'DUPLICATE');
    assert.equal(s.updater.updates.length, 1);
  });

  it('conflicting: another decision after one is applied is CONFLICT (409), the first stays', async () => {
    const s = setup();
    const stored = s.cases.seed(pending());
    assert.equal((await s.call(v16())).result, 'APPLIED');
    assert.equal((await s.call(v16({ status: 'BLOCKED' }))).result, 'CONFLICT');
    assert.equal(s.cases.get(stored.internalId)?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(s.updater.updates.length, 1);
  });

  it('conflicting customer id: CUSTOMER_ID_MISMATCH (409), nothing applied', async () => {
    const s = setup();
    s.cases.seed(pending({ reisCustomerId: 247 }));
    assert.equal((await s.call(v16({ customerId: 248 }))).result, 'CUSTOMER_ID_MISMATCH');
    assert.equal(s.updater.updates.length, 0);
  });

  it('late callback during an uncertain send: 409 (REIS retries), applied once the send is answered PENDING', async () => {
    const s = setup();
    const stored = s.cases.seed(
      pending({
        internalRequestStatus: KycRequestStatus.DELIVERY_UNCERTAIN,
        reisOnboardingStatus: null,
      }),
    );
    const first = await s.call(v16());
    assert.equal(first.result, 'RECONCILIATION_REQUIRED');
    assert.equal(HTTP_STATUS_FOR_RESULT[first.result], 409);
    assert.equal(s.cases.get(stored.internalId)?.finalStatus, null);
    assert.equal(s.updater.updates.length, 0);

    // the poller sends the revision again (same systemId; REIS updates, no second customer) and REIS answers PENDING
    await s.cases.recordOnboardingResult(stored.internalId, {
      reisOnboardingStatus: ReisOnboardingStatus.PENDING,
      riskCalculationId: '9001',
      reisId: '247',
      instruction: null,
      errorMessage: null,
    });
    // REIS' retry of the same callback is applied now
    assert.equal((await s.call(v16())).result, 'APPLIED');
    assert.equal(s.cases.get(stored.internalId)?.finalStatus, ReisFinalStatus.CUSTOMER);
    assert.equal(s.updater.updates.length, 1);
  });

  it('late callback after an immediate CLEAN answer: INCONSISTENT_STATE (409), the CLEAN stays', async () => {
    const s = setup();
    const stored = s.cases.seed(
      pending({
        internalRequestStatus: KycRequestStatus.REIS_CLEAN,
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
      }),
    );
    assert.equal((await s.call(v16({ status: 'BLOCKED' }))).result, 'INCONSISTENT_STATE');
    assert.equal(
      s.cases.get(stored.internalId)?.internalRequestStatus,
      KycRequestStatus.REIS_CLEAN,
    );
  });
});
