import axios, { AxiosInstance } from 'axios';

/**
 * CBL National Alias Directory, through the bank's gateway (NAD_BASE_URL). Contract read from the UAT gateway
 * (14/12/2026): POST /api/v1/individuals/enroll, header X-API-Key, JSON body below. Validation answers are
 * 422 {"error":{"code":"VAL-101","errors":{"<field>":["..."]}}}; CBL documents 409 NAD-001 (already registered)
 * and 422 NAD-002.
 */
export const NAD_ENROLL_PATH = '/api/v1/individuals/enroll';

/**
 * Lookup (UAT gateway, 15/12/2026): GET ?schema=iban&id=LY... — `iban` is the only accepted schema. Registered:
 * 200 {"data":{"alias","account":{"name","type","iban","number","institution":{"name","code"}}}}. Unknown IBAN:
 * 422 VAL-101 errors.id ["The selected id does not exists in the system."]. The answer carries no national id
 * and no phone number, so it proves which ACCOUNT is registered, not which person.
 */
export const NAD_LOOKUP_PATH = '/api/v1/individuals/lookup';

export interface NadEnrollment {
  /** 12 digits, starts with 1 or 2 */
  nationalId: string;
  /** 10 digits, 091 / 092 / 093 / 094 */
  phoneNumber: string;
  passportNumber?: string;
  account: {
    /** 10 to 15 digits */
    number: string;
    name: string;
    /** starts with LY */
    iban: string;
    currency?: string;
  };
}

export type NadEnrollResult =
  | { kind: 'ENROLLED' }
  | { kind: 'ALREADY_ENROLLED'; code: string }
  /**
   * NAD refused the data: code (VAL-101 / NAD-002), the field names and NAD's own messages (e.g. "This phone number
   * is belongs for another individual."), never the values sent. Runs of 4+ digits in a message are masked.
   */
  | { kind: 'REFUSED'; httpStatus: number; code: string; fields: string[]; messages: string[] }
  /** anything else: network, timeout, 401 / 403, 5xx, unreadable answer */
  | { kind: 'ERROR'; code: string };

export type NadLookupResult =
  /** the IBAN is registered; the account fields as NAD returns them (never logged) */
  | { kind: 'FOUND'; iban: string; number: string; institutionCode: string }
  /** NAD answered that the IBAN is not registered */
  | { kind: 'NOT_FOUND' }
  /** no usable answer: network, timeout, 401 / 403, 5xx, another refusal, unreadable body */
  | { kind: 'ERROR'; code: string };

export interface INadClient {
  enroll(enrollment: NadEnrollment): Promise<NadEnrollResult>;
  lookupByIban(iban: string): Promise<NadLookupResult>;
}

interface NadErrorBody {
  error?: { code?: unknown; errors?: Record<string, unknown> };
}

export class NadClient implements INadClient {
  private readonly http: AxiosInstance;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    timeoutMs: number,
    http?: AxiosInstance,
  ) {
    this.http = http ?? axios.create({ timeout: timeoutMs });
  }

  async enroll(enrollment: NadEnrollment): Promise<NadEnrollResult> {
    try {
      const res = await this.http.request<unknown>({
        method: 'POST',
        url: `${this.baseUrl.replace(/\/+$/, '')}${NAD_ENROLL_PATH}`,
        data: enrollment,
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        validateStatus: () => true,
      });
      return interpretNadAnswer(res.status, res.data);
    } catch (error) {
      return { kind: 'ERROR', code: transportCode(error) };
    }
  }

  async lookupByIban(iban: string): Promise<NadLookupResult> {
    try {
      const res = await this.http.request<unknown>({
        method: 'GET',
        url: `${this.baseUrl.replace(/\/+$/, '')}${NAD_LOOKUP_PATH}`,
        params: { schema: 'iban', id: iban },
        headers: { 'X-API-Key': this.apiKey, Accept: 'application/json' },
        validateStatus: () => true,
      });
      return interpretNadLookup(res.status, res.data);
    } catch (error) {
      return { kind: 'ERROR', code: transportCode(error) };
    }
  }
}

const transportCode = (error: unknown): string =>
  (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'UNKNOWN');

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Maps a NAD lookup answer. Exported for tests. */
export function interpretNadLookup(status: number, data: unknown): NadLookupResult {
  const body = (typeof data === 'object' && data !== null ? data : {}) as {
    data?: { account?: { iban?: unknown; number?: unknown; institution?: { code?: unknown } } };
    error?: { code?: unknown; errors?: Record<string, unknown> };
  };
  if (status === 200) {
    const a = body.data?.account;
    const iban = text(a?.iban);
    const number = text(a?.number);
    const institutionCode = text(a?.institution?.code);
    if (!iban || !number || !institutionCode) return { kind: 'ERROR', code: 'LOOKUP_UNREADABLE' };
    return { kind: 'FOUND', iban, number, institutionCode };
  }
  if (status === 422) {
    const idErrors = body.error?.errors?.id;
    const list = Array.isArray(idErrors) ? idErrors : [idErrors];
    if (list.some((m) => typeof m === 'string' && /does not exist/i.test(m))) {
      return { kind: 'NOT_FOUND' };
    }
  }
  const code = safeNadCode(body.error?.code);
  return { kind: 'ERROR', code: `HTTP_${status}${code ? `:${code}` : ''}` };
}

/** Maps a NAD HTTP answer to an outcome. Exported for tests. */
export function interpretNadAnswer(status: number, data: unknown): NadEnrollResult {
  const body = (typeof data === 'object' && data !== null ? data : {}) as NadErrorBody;
  const code = safeNadCode(body.error?.code) ?? `HTTP_${status}`;
  if (status >= 200 && status < 300) return { kind: 'ENROLLED' };
  if (status === 409) return { kind: 'ALREADY_ENROLLED', code };
  if (status === 400 || status === 422) {
    const errors = body.error?.errors ?? {};
    const keys = Object.keys(errors).sort();
    const fields = keys.map(safeNadField);
    const messages = keys.flatMap((key) => {
      const list = Array.isArray(errors[key]) ? (errors[key] as unknown[]) : [errors[key]];
      return list
        .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        .map((m) => `${safeNadField(key)}: ${classifyNadMessage(m)}`);
    });
    return { kind: 'REFUSED', httpStatus: status, code, fields, messages };
  }
  return { kind: 'ERROR', code: `HTTP_${status}${code !== `HTTP_${status}` ? `:${code}` : ''}` };
}

/**
 * NAD's free text is never logged nor stored (it may quote the national id, the phone number, the IBAN or a name):
 * only a category of it. Unknown wording is UNCLASSIFIED; the field name says where to look.
 */
export function classifyNadMessage(message: string): string {
  const m = message.toLowerCase();
  if (/belongs? (for|to) another/.test(m)) return 'BELONGS_TO_ANOTHER_INDIVIDUAL';
  if (/does not exists?|not found/.test(m)) return 'NOT_FOUND';
  if (/already (been )?(taken|exists?|registered|enrolled)/.test(m)) return 'ALREADY_EXISTS';
  if (/required|must be present/.test(m)) return 'REQUIRED';
  if (/format|invalid|must (be|start|contain)|digits|characters|length/.test(m))
    return 'INVALID_FORMAT';
  return 'UNCLASSIFIED';
}

/** A field name as NAD sends it (account.iban, phoneNumber), or FIELD when it is anything else. */
export const safeNadField = (key: string): string =>
  /^[A-Za-z][A-Za-z0-9_.]{0,39}$/.test(key) ? key : 'FIELD';

/** NAD's error code (NAD-001, VAL-101) when it looks like a code, otherwise nothing. */
export const safeNadCode = (code: unknown): string | undefined =>
  typeof code === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(code) ? code : undefined;

/** NAD's message, short and without anything that looks like a number from the request (4+ digits). */
export function safeNadMessage(message: string): string {
  return message
    .replace(/\d{4,}/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

// ---- data rules, checked before anything is sent ----------------------------------------------

/** Libyan mobile number in NAD's form 09XXXXXXXX, from 09.., 9.., 2189.., 002189.. or +2189.. (spaces, dashes ignored). */
export function nadPhoneNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('218')) d = `0${d.slice(3)}`;
  if (/^9[1-4]\d{7}$/.test(d)) d = `0${d}`;
  return /^09[1-4]\d{7}$/.test(d) ? d : null;
}

export const nadNationalId = (raw: string | null | undefined): string | null => {
  const v = (raw ?? '').trim();
  return /^[12]\d{11}$/.test(v) ? v : null;
};

export type NadAccountNumberFormat = 'full' | 'without-branch';

/** The account number NAD accepts (10 to 15 digits). 'without-branch' drops the leading branch code. */
export function nadAccountNumber(
  account: string,
  branch: string,
  format: NadAccountNumberFormat,
): string | null {
  let v = account.trim();
  if (format === 'without-branch' && branch && v.startsWith(branch)) v = v.slice(branch.length);
  return /^\d{10,15}$/.test(v) ? v : null;
}

export const nadIban = (raw: string | null | undefined): string | null => {
  const v = (raw ?? '').replace(/\s/g, '').toUpperCase();
  return /^LY\d{2}[0-9A-Z]{5,30}$/.test(v) ? v : null;
};
