import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { ReisCustomerCallRequest } from '../src/reis/dto';
import { ReisAuthClient } from '../src/reis/reis-auth.client';
import { ReisOnboardingClient } from '../src/reis/reis-onboarding.client';
import { ReisConfig } from '../src/reis/reis.config';
import { REIS_PATHS } from '../src/reis/reis.constants';
import {
  ReisAuthenticationError,
  ReisHttpStatusError,
  ReisMalformedResponseError,
} from '../src/reis/reis.errors';
import { ReisOnboardingStatus } from '../src/reis/reis-status';
import {
  ReisCallContext,
  ReisHttpTransport,
  ReisRawResponse,
} from '../src/reis/transport/reis-http.transport';

/** Answers postJson from a script and records every call (no HTTP). */
class ScriptedTransport {
  readonly calls: {
    operation: string;
    path: string;
    body: unknown;
    headers: Record<string, string>;
    context: ReisCallContext;
  }[] = [];
  private readonly answers: ReisRawResponse[] = [];

  answer(...answers: ReisRawResponse[]): this {
    this.answers.push(...answers);
    return this;
  }

  async postJson(
    operation: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
    context: ReisCallContext = {},
  ): Promise<ReisRawResponse> {
    this.calls.push({ operation, path, body, headers, context });
    const next = this.answers.shift();
    if (!next) throw new Error('ScriptedTransport: no answer scripted');
    return next;
  }
}

const CONFIG = {
  baseUrl: 'https://reis.test',
  tenant: 'tenant-1',
  userName: 'api-user',
  password: 'not-a-real-password',
  timeoutMs: 1000,
  systemName: 'Flexcube',
} as ReisConfig;

const json = (
  status: number,
  body: unknown,
  contentType = 'application/json',
): ReisRawResponse => ({
  status,
  body: typeof body === 'string' ? body : JSON.stringify(body),
  contentType,
});

const PAYLOAD = {
  systemName: 'Flexcube',
  systemId: '99905818',
  formId: 1,
  items: { entity_type: 'PP' },
  relations: [],
} as unknown as ReisCustomerCallRequest;

function setup() {
  const transport = new ScriptedTransport();
  const http = transport as unknown as ReisHttpTransport;
  const auth = new ReisAuthClient(http, CONFIG);
  return { transport, auth, onboarding: new ReisOnboardingClient(auth, http) };
}

describe('ReisAuthClient', () => {
  beforeEach(() => logs.clear());

  it('posts the configured credentials and returns the token', async () => {
    const s = setup();
    s.transport.answer(json(200, { token: 'tok-1' }));

    assert.equal(await s.auth.authenticate({ correlationId: 'c-1' }), 'tok-1');
    assert.deepEqual(s.transport.calls, [
      {
        operation: 'authenticate',
        path: REIS_PATHS.authenticate,
        body: { user_name: 'api-user', password: 'not-a-real-password' },
        headers: {},
        context: { correlationId: 'c-1' },
      },
    ]);
    assert.ok(!logs.text().includes('tok-1'));
    assert.ok(!logs.text().includes('not-a-real-password'));
  });

  for (const status of [401, 403]) {
    it(`HTTP ${status}: ReisAuthenticationError (credentials refused)`, async () => {
      const s = setup();
      s.transport.answer(json(status, { message: 'denied' }));
      await assert.rejects(s.auth.authenticate({ correlationId: 'c-2' }), (error) => {
        assert.ok(error instanceof ReisAuthenticationError);
        assert.equal(error.operation, 'authenticate');
        assert.equal(error.httpStatus, status);
        assert.equal(error.correlationId, 'c-2');
        return true;
      });
    });
  }

  it('another non-2xx: ReisHttpStatusError with a bounded diagnostic of the body', async () => {
    const s = setup();
    s.transport.answer(json(503, { message: 'maintenance' }));
    await assert.rejects(s.auth.authenticate(), (error) => {
      assert.ok(error instanceof ReisHttpStatusError);
      assert.equal(error.operation, 'authenticate');
      assert.equal(error.httpStatus, 503);
      assert.deepEqual(error.responseDetails, {
        contentType: 'application/json',
        body: 'message=maintenance',
        truncated: false,
      });
      return true;
    });
  });

  it('a 2xx without a token: ReisMalformedResponseError', async () => {
    const s = setup();
    s.transport.answer(json(200, { token: ' ' }));
    await assert.rejects(s.auth.authenticate(), ReisMalformedResponseError);
  });
});

describe('ReisOnboardingClient', () => {
  beforeEach(() => logs.clear());

  it('authenticates afresh, sends the payload with x-auth-token and returns the parsed answer', async () => {
    const s = setup();
    s.transport.answer(
      json(200, { token: 'tok-2' }),
      json(200, { status: 'PENDING', reisId: 247, instruction: 'x' }),
    );

    const answer = await s.onboarding.onboard(PAYLOAD, { correlationId: 'c-3' });

    assert.deepEqual(answer, {
      status: ReisOnboardingStatus.PENDING,
      reisId: 247,
      instruction: 'x',
    });
    assert.deepEqual(
      s.transport.calls.map((c) => [c.operation, c.path, c.headers, c.context]),
      [
        ['authenticate', REIS_PATHS.authenticate, {}, { correlationId: 'c-3' }],
        [
          'searchOnboardCustomer',
          REIS_PATHS.searchOnboardCustomer,
          { 'x-auth-token': 'tok-2' },
          { correlationId: 'c-3' },
        ],
      ],
    );
    assert.equal(s.transport.calls[1].body, PAYLOAD);
    assert.ok(!logs.text().includes('tok-2'));
  });

  for (const status of [401, 403]) {
    it(`HTTP ${status} on the onboarding call: ReisAuthenticationError (token refused)`, async () => {
      const s = setup();
      s.transport.answer(json(200, { token: 'tok-3' }), json(status, ''));
      await assert.rejects(s.onboarding.onboard(PAYLOAD, { correlationId: 'c-4' }), (error) => {
        assert.ok(error instanceof ReisAuthenticationError);
        assert.equal(error.operation, 'searchOnboardCustomer');
        assert.equal(error.httpStatus, status);
        assert.equal(error.correlationId, 'c-4');
        return true;
      });
    });
  }

  it('HTTP 422: ReisHttpStatusError carrying REIS reason (redacted, bounded)', async () => {
    const s = setup();
    s.transport.answer(
      json(200, { token: 'tok-4' }),
      json(422, { errorCode: 'E42', email: 'someone@example.com' }),
    );
    await assert.rejects(s.onboarding.onboard(PAYLOAD), (error) => {
      assert.ok(error instanceof ReisHttpStatusError);
      assert.equal(error.operation, 'searchOnboardCustomer');
      assert.equal(error.httpStatus, 422);
      assert.deepEqual(error.responseDetails, {
        contentType: 'application/json',
        body: 'errorCode=E42',
        truncated: false,
      });
      return true;
    });
  });

  it('V1.6 relation call: same endpoint, its own token, HTTP 200 is enough (the body is not read)', async () => {
    const s = setup();
    s.transport.answer(json(200, { token: 'tok-r' }), json(200, 'not json at all', 'text/plain'));
    const relation = {
      systemName: 'FLEXCUBE',
      systemId: '99905818-P1',
      formId: 3 as const,
      items: { entity_type: 'PP' },
    } as never;
    await s.onboarding.onboardRelation(relation, { correlationId: 'c-r' });
    assert.deepEqual(
      s.transport.calls.map((c) => [c.operation, c.path, c.headers]),
      [
        ['authenticate', REIS_PATHS.authenticate, {}],
        ['searchOnboardRelation', REIS_PATHS.searchOnboardCustomer, { 'x-auth-token': 'tok-r' }],
      ],
    );
    assert.equal(s.transport.calls[1].body, relation);
    assert.ok(!logs.text().includes('tok-r'));
  });

  it('V1.6 relation call refused (422): ReisHttpStatusError of searchOnboardRelation', async () => {
    const s = setup();
    s.transport.answer(json(200, { token: 't' }), json(422, { errorCode: 'E1' }));
    await assert.rejects(
      s.onboarding.onboardRelation({
        systemName: 'F',
        systemId: 'x',
        formId: 4,
        items: {},
      } as never),
      (error) => {
        assert.ok(error instanceof ReisHttpStatusError);
        assert.equal(error.operation, 'searchOnboardRelation');
        return true;
      },
    );
  });

  it('V1.6 disable call: upsert-connexions-customer with the list, HTTP 200 is enough', async () => {
    const s = setup();
    s.transport.answer(json(200, { token: 'tok-d' }), json(200, ''));
    const entries = [
      {
        comment: 'Disable relation from FLEXCUBE system',
        ownerSystemId: '99905818',
        ownerSystemName: 'FLEXCUBE',
        relatedSystemId: '99905818-P1',
        relatedSystemName: 'FLEXCUBE',
        relationEndDate: '2026-12-22',
        relationShipIds: [7],
      },
    ];
    await s.onboarding.disableRelations(entries);
    assert.deepEqual(
      s.transport.calls.map((c) => [c.operation, c.path]),
      [
        ['authenticate', REIS_PATHS.authenticate],
        ['disableRelations', '/customers/v1/upsert-connexions-customer'],
      ],
    );
    assert.equal(s.transport.calls[1].body, entries);
  });

  it('an authentication failure stops before the onboarding call', async () => {
    const s = setup();
    s.transport.answer(json(401, ''));
    await assert.rejects(s.onboarding.onboard(PAYLOAD), ReisAuthenticationError);
    assert.equal(s.transport.calls.length, 1);
  });
});
