import { Logger } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { NotificationKind } from '../persistence/obdx-notification';
import { ISmsSender, SendError } from './senders';

/**
 * Masafa SMS gateway (Masafa SMS API Technical Specification, 2026, received 24/12/2026):
 *  - POST {base}/api/Token {username, password} -> {token, tokenType: "Bearer", expiresIn}; an active token is returned
 *    again (isNew: false), so asking for it is cheap. Kept in memory; a 401 UNAUTHORIZED_TOKEN gets a new one once.
 *  - POST {base}/api/sms/send, Authorization: Bearer, {phoneNumber, message, clientRequestId, senderID?}
 *    -> 200 {status: "success", code: "ACCEPTED", transactionID}.
 *  - clientRequestId (and the Idempotency-Key header) make the gateway answer a repeated request from its cache for
 *    24 hours (409 DUPLICATE_REQUEST): it is the notification key, so the same message never reaches the phone twice.
 * Outcomes (see SendOutcome): a refusal the gateway documents as happening before acceptance (400, 401, 402, 403, 429,
 * 502) or a connection that never opened is NOT_SENT; a timeout, a reset connection, any other status or an unreadable
 * answer is UNKNOWN. Never logs the phone number, the text, the token or the password.
 */
export const MASAFA_TOKEN_PATH = '/api/Token';
export const MASAFA_SEND_PATH = '/api/sms/send';

export interface MasafaOptions {
  baseUrl: string;
  username: string;
  password: string;
  senderId?: string;
  /** HTTP timeout of one call (MASAFA_TIMEOUT_MS). */
  timeoutMs: number;
}

/** Refusals documented as happening before the gateway accepts the message (Masafa spec 6.1). */
const REFUSED_BEFORE_ACCEPTANCE = new Set([400, 401, 402, 403, 429, 502]);

/** Network errors raised before the request could be written: nothing left the adapter. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** 09XXXXXXXX (the form the adapter keeps) -> 2189XXXXXXXX, the gateway's international form. */
export const masafaPhoneNumber = (phone: string): string =>
  /^09\d{8}$/.test(phone) ? `218${phone.slice(1)}` : phone;

/** clientRequestId: the notification key, limited to letters, digits, '-' and '_'. */
export const masafaRequestId = (key: string): string =>
  `aiib-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`;

export class MasafaSmsSender implements ISmsSender {
  readonly channel = 'masafa';
  /** Token call, send, and one more token + send after a 401. */
  readonly timeoutMs: number;
  private readonly logger = new Logger('ObdxSms');
  private readonly http: AxiosInstance;
  private token: string | undefined;

  constructor(
    private readonly options: MasafaOptions,
    http?: AxiosInstance,
  ) {
    this.timeoutMs = 4 * options.timeoutMs;
    this.http =
      http ??
      axios.create({ baseURL: options.baseUrl.replace(/\/+$/, ''), timeout: options.timeoutMs });
  }

  async send(
    phoneNumber: string,
    text: string,
    kind: NotificationKind,
    requestKey: string,
  ): Promise<void> {
    const clientRequestId = masafaRequestId(requestKey);
    let answer = await this.post(phoneNumber, text, clientRequestId);
    if (answer.status === 401) {
      // expired / unknown token: a new one, then the same request (same clientRequestId, so never sent twice)
      this.token = undefined;
      answer = await this.post(phoneNumber, text, clientRequestId);
    }
    const body = (answer.data ?? {}) as {
      status?: unknown;
      code?: unknown;
      transactionID?: unknown;
    };
    const code = typeof body.code === 'string' ? body.code : undefined;
    if (answer.status === 200 && body.status === 'success') {
      this.logger.log({
        event: 'obdx.sms.accepted',
        kind,
        clientRequestId,
        transactionId: typeof body.transactionID === 'string' ? body.transactionID : undefined,
      });
      return;
    }
    if (answer.status === 409 && code === 'DUPLICATE_REQUEST') {
      // already processed by the gateway for this clientRequestId: the earlier send stands
      this.logger.log({ event: 'obdx.sms.alreadyAccepted', kind, clientRequestId });
      return;
    }
    const reason = `MASAFA_${answer.status}${code ? `_${code}` : ''}`;
    throw new SendError(
      reason,
      REFUSED_BEFORE_ACCEPTANCE.has(answer.status) ? 'NOT_SENT' : 'UNKNOWN',
    );
  }

  /** One send call; throws SendError for network failures, returns the HTTP answer otherwise. */
  private async post(
    phoneNumber: string,
    text: string,
    clientRequestId: string,
  ): Promise<{ status: number; data: unknown }> {
    const token = await this.bearer();
    const body: Record<string, unknown> = {
      phoneNumber: masafaPhoneNumber(phoneNumber),
      message: text,
      clientRequestId,
    };
    if (this.options.senderId) body.senderID = this.options.senderId;
    try {
      const res = await this.http.post(MASAFA_SEND_PATH, body, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': clientRequestId,
        },
        validateStatus: () => true,
      });
      return { status: res.status, data: res.data };
    } catch (error) {
      throw networkError(error, 'SEND');
    }
  }

  /** The cached token, or a new one. A failure here surely sent nothing. */
  private async bearer(): Promise<string> {
    if (this.token) return this.token;
    let res: { status: number; data: unknown };
    try {
      res = await this.http.post(
        MASAFA_TOKEN_PATH,
        { username: this.options.username, password: this.options.password },
        { headers: { 'Content-Type': 'application/json' }, validateStatus: () => true },
      );
    } catch (error) {
      const e = networkError(error, 'TOKEN');
      throw new SendError(e.code, 'NOT_SENT');
    }
    const body = (res.data ?? {}) as { token?: unknown; code?: unknown };
    if (res.status !== 200 || typeof body.token !== 'string' || body.token === '') {
      const code = typeof body.code === 'string' ? `_${body.code}` : '';
      throw new SendError(`MASAFA_TOKEN_${res.status}${code}`, 'NOT_SENT');
    }
    this.token = body.token;
    return this.token;
  }
}

function networkError(error: unknown, step: 'TOKEN' | 'SEND'): SendError {
  const code = (error as AxiosError)?.code ?? 'ERROR';
  return new SendError(`MASAFA_${step}_${code}`, NOT_CONNECTED.has(code) ? 'NOT_SENT' : 'UNKNOWN');
}
