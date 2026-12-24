import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { AxiosInstance } from 'axios';
import { logs } from './support/logs';
import { loadConfiguration } from '../src/config/configuration';
import { createObdxNotify, obdxNotifyConfigProblems } from '../src/obdx-notify/obdx-notify.module';
import { ObdxNotifyService } from '../src/obdx-notify/obdx-notify.service';
import {
  MASAFA_SEND_PATH,
  MASAFA_TOKEN_PATH,
  MasafaSmsSender,
  masafaPhoneNumber,
  masafaRequestId,
} from '../src/obdx-notify/masafa-sms.sender';
import { SendError } from '../src/obdx-notify/senders';
import { InMemoryNotifications } from './support/in-memory-notifications';

type Answer = { status: number; data?: unknown } | { error: string };
type Call = { path: string; body: Record<string, unknown>; headers: Record<string, string> };

/** Scripted gateway: answers are consumed in order; every call is recorded (synthetic data only). */
function gateway(answers: Answer[]) {
  const calls: Call[] = [];
  const http = {
    post: async (
      path: string,
      body: Record<string, unknown>,
      config: { headers: Record<string, string> },
    ) => {
      calls.push({ path, body, headers: config.headers });
      const next = answers.shift();
      if (!next) throw new Error('no scripted answer');
      if ('error' in next) throw Object.assign(new Error(next.error), { code: next.error });
      return { status: next.status, data: next.data };
    },
  } as unknown as AxiosInstance;
  return { http, calls };
}

const TOKEN_OK = { status: 200, data: { token: 'tkn-1', tokenType: 'Bearer', status: 'success' } };
const ACCEPTED = {
  status: 200,
  data: { status: 'success', code: 'ACCEPTED', transactionID: 'msf_1' },
};
const OPTIONS = { baseUrl: 'https://gw.test', username: 'u', password: 'p', timeoutMs: 1000 };

async function outcome(p: Promise<void>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return e instanceof SendError ? `${e.outcome}:${e.code}` : `THROWN:${String(e)}`;
  }
}

describe('Masafa SMS sender (spec 2026, received 24/12/2026)', () => {
  beforeEach(() => logs.clear());

  it('token then send: international number, text, clientRequestId and Idempotency-Key from the message key', async () => {
    const g = gateway([TOKEN_OK, ACCEPTED]);
    const s = new MasafaSmsSender({ ...OPTIONS, senderId: 'AIIB' }, g.http);
    assert.equal(
      await outcome(s.send('0912345678', 'نص', 'ACCOUNT_OPENED', 'ACCOUNT_OPENED:001/A1')),
      'OK',
    );
    assert.deepEqual(
      g.calls.map((c) => c.path),
      [MASAFA_TOKEN_PATH, MASAFA_SEND_PATH],
    );
    assert.deepEqual(g.calls[0].body, { username: 'u', password: 'p' });
    const send = g.calls[1];
    assert.equal(send.headers.Authorization, 'Bearer tkn-1');
    assert.deepEqual(send.body, {
      phoneNumber: '218912345678',
      message: 'نص',
      clientRequestId: 'aiib-ACCOUNT_OPENED-001-A1',
      senderID: 'AIIB',
    });
    assert.equal(send.headers['Idempotency-Key'], 'aiib-ACCOUNT_OPENED-001-A1');
    // nothing secret or personal in the log
    const text = JSON.stringify(logs.all());
    for (const secret of ['0912345678', '218912345678', 'نص', 'tkn-1', '"p"']) {
      assert.ok(!text.includes(secret), `log must not hold ${secret}`);
    }
  });

  it('the token is kept: a second message asks for none', async () => {
    const g = gateway([TOKEN_OK, ACCEPTED, ACCEPTED]);
    const s = new MasafaSmsSender(OPTIONS, g.http);
    await s.send('0912345678', 'a', 'BLOCKED', 'BLOCKED:K#1');
    await s.send('0922345678', 'b', 'BLOCKED', 'BLOCKED:K#2');
    assert.deepEqual(
      g.calls.map((c) => c.path),
      [MASAFA_TOKEN_PATH, MASAFA_SEND_PATH, MASAFA_SEND_PATH],
    );
  });

  it('401 on send: a new token, then the same request with the same clientRequestId', async () => {
    const g = gateway([
      TOKEN_OK,
      { status: 401, data: { status: 'error', code: 'UNAUTHORIZED_TOKEN' } },
      { status: 200, data: { token: 'tkn-2' } },
      ACCEPTED,
    ]);
    const s = new MasafaSmsSender(OPTIONS, g.http);
    assert.equal(await outcome(s.send('0912345678', 'a', 'BLOCKED', 'BLOCKED:K#1')), 'OK');
    const sends = g.calls.filter((c) => c.path === MASAFA_SEND_PATH);
    assert.equal(sends.length, 2);
    assert.equal(sends[1].headers.Authorization, 'Bearer tkn-2');
    assert.equal(sends[0].body.clientRequestId, sends[1].body.clientRequestId);
  });

  it('409 DUPLICATE_REQUEST: the earlier send stands (no error, never sent again)', async () => {
    const g = gateway([TOKEN_OK, { status: 409, data: { code: 'DUPLICATE_REQUEST' } }]);
    const s = new MasafaSmsSender(OPTIONS, g.http);
    assert.equal(await outcome(s.send('0912345678', 'a', 'BLOCKED', 'BLOCKED:K#1')), 'OK');
  });

  it('refusals before acceptance are NOT_SENT; anything else is UNKNOWN', async () => {
    const cases: [Answer, string][] = [
      [
        { status: 400, data: { code: 'INVALID_PHONE_NUMBER' } },
        'NOT_SENT:MASAFA_400_INVALID_PHONE_NUMBER',
      ],
      [
        { status: 402, data: { code: 'INSUFFICIENT_BALANCE' } },
        'NOT_SENT:MASAFA_402_INSUFFICIENT_BALANCE',
      ],
      [{ status: 403, data: { code: 'IP_NOT_ALLOWED' } }, 'NOT_SENT:MASAFA_403_IP_NOT_ALLOWED'],
      [
        { status: 429, data: { code: 'DAILY_LIMIT_EXCEEDED' } },
        'NOT_SENT:MASAFA_429_DAILY_LIMIT_EXCEEDED',
      ],
      [{ status: 502, data: { code: 'GATEWAY_ERROR' } }, 'NOT_SENT:MASAFA_502_GATEWAY_ERROR'],
      [{ status: 500, data: {} }, 'UNKNOWN:MASAFA_500'],
      [{ status: 200, data: 'not json' }, 'UNKNOWN:MASAFA_200'],
      [{ error: 'ECONNABORTED' }, 'UNKNOWN:MASAFA_SEND_ECONNABORTED'],
      [{ error: 'ECONNRESET' }, 'UNKNOWN:MASAFA_SEND_ECONNRESET'],
      [{ error: 'ECONNREFUSED' }, 'NOT_SENT:MASAFA_SEND_ECONNREFUSED'],
    ];
    for (const [answer, expected] of cases) {
      const g = gateway([TOKEN_OK, answer]);
      const s = new MasafaSmsSender(OPTIONS, g.http);
      assert.equal(await outcome(s.send('0912345678', 'a', 'BLOCKED', 'BLOCKED:K#1')), expected);
    }
  });

  it('a token failure surely sent nothing', async () => {
    for (const [answer, expected] of [
      [
        { status: 401, data: { code: 'INVALID_CREDENTIALS' } },
        'NOT_SENT:MASAFA_TOKEN_401_INVALID_CREDENTIALS',
      ],
      [{ error: 'ECONNABORTED' }, 'NOT_SENT:MASAFA_TOKEN_ECONNABORTED'],
    ] as [Answer, string][]) {
      const g = gateway([answer]);
      const s = new MasafaSmsSender(OPTIONS, g.http);
      assert.equal(await outcome(s.send('0912345678', 'a', 'BLOCKED', 'BLOCKED:K#1')), expected);
      assert.equal(g.calls.filter((c) => c.path === MASAFA_SEND_PATH).length, 0);
    }
  });

  it('number and request id formats', () => {
    assert.equal(masafaPhoneNumber('0941234567'), '218941234567');
    assert.equal(masafaRequestId('UNDER_REVIEW:001ZKYC1#2'), 'aiib-UNDER_REVIEW-001ZKYC1-2');
  });

  it('configuration: channel masafa needs the user and the password; https only; the timeout fits the stuck limit', () => {
    const missing = loadConfiguration({
      OBDX_NOTIFY_ENABLED: 'true',
      OBDX_NOTIFY_SINCE: '2026-12-24',
      OBDX_NOTIFY_CHANNEL: 'masafa',
      MASAFA_BASE_URL: 'http://gw.test',
    }).obdxNotify;
    assert.deepEqual(obdxNotifyConfigProblems(missing), [
      'MASAFA_USERNAME is required for OBDX_NOTIFY_CHANNEL=masafa',
      'MASAFA_PASSWORD is required for OBDX_NOTIFY_CHANNEL=masafa',
      'MASAFA_BASE_URL must be an https URL',
    ]);
    const good = loadConfiguration({
      OBDX_NOTIFY_ENABLED: 'true',
      OBDX_NOTIFY_SINCE: '2026-12-24',
      OBDX_NOTIFY_CHANNEL: 'masafa',
      MASAFA_USERNAME: 'u',
      MASAFA_PASSWORD: 'p',
    }).obdxNotify;
    assert.equal(good.masafa.baseUrl, 'https://rasaelV2.almasafa.ly');
    assert.deepEqual(obdxNotifyConfigProblems(good), []);
    const db = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    assert.ok(
      createObdxNotify(db, new InMemoryNotifications(), good, 'STAGING', 'FCATOP') instanceof
        ObdxNotifyService,
    );
  });
});
