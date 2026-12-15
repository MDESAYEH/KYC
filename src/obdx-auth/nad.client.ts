import axios, { AxiosInstance } from 'axios';

/**
 * CBL National Alias Directory, through the bank's gateway (NAD_BASE_URL). Contract read from the UAT gateway
 * (14/12/2026): POST /api/v1/individuals/enroll, header X-API-Key, JSON body below. Validation answers are
 * 422 {"error":{"code":"VAL-101","errors":{"<field>":["..."]}}}; CBL documents 409 NAD-001 (already registered)
 * and 422 NAD-002.
 */
export const NAD_ENROLL_PATH = '/api/v1/individuals/enroll';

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

export interface INadClient {
  enroll(enrollment: NadEnrollment): Promise<NadEnrollResult>;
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
      const code =
        (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'UNKNOWN');
      return { kind: 'ERROR', code };
    }
  }
}

/** Maps a NAD HTTP answer to an outcome. Exported for tests. */
export function interpretNadAnswer(status: number, data: unknown): NadEnrollResult {
  const body = (typeof data === 'object' && data !== null ? data : {}) as NadErrorBody;
  const code = typeof body.error?.code === 'string' ? body.error.code : `HTTP_${status}`;
  if (status >= 200 && status < 300) return { kind: 'ENROLLED' };
  if (status === 409) return { kind: 'ALREADY_ENROLLED', code };
  if (status === 400 || status === 422) {
    const errors = body.error?.errors ?? {};
    const fields = Object.keys(errors).sort();
    const messages = fields.flatMap((field) => {
      const list = Array.isArray(errors[field]) ? (errors[field] as unknown[]) : [errors[field]];
      return list
        .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        .map((m) => `${field}: ${safeNadMessage(m)}`);
    });
    return { kind: 'REFUSED', httpStatus: status, code, fields, messages };
  }
  return { kind: 'ERROR', code: `HTTP_${status}${code !== `HTTP_${status}` ? `:${code}` : ''}` };
}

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
