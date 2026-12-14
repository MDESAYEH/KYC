import axios, { AxiosInstance } from 'axios';

/**
 * Oracle FLEXCUBE FCUBSIAService (SOAP), operation AuthorizeIACustAcc in its IO form: only the key (branch, account,
 * MOD_NO) is sent and FLEXCUBE authorizes the unauthorized customer account. Contract read from the UAT1 WSDL / XSD
 * (14/12/2026): AUTHORIZEIACUSTACC_IOPK_REQ = FCUBS_HEADER + FCUBS_BODY/Cust-Account-IO (BRN, ACC, MODNO);
 * the answer carries FCUBS_HEADER/MSGSTAT (SUCCESS / WARNING / FAILURE) and FCUBS_ERROR_RESP / FCUBS_WARNING_RESP.
 * Finexta (Abhilash): SUCCESS is success, anything else is a failure; an account already authorized is a failure.
 */
export const FCUBS_IA_NAMESPACE = 'http://fcubs.ofss.com/service/FCUBSIAService';
const SOAP_ENV = 'http://schemas.xmlsoap.org/soap/envelope/';

export interface AuthorizeAccountRequest {
  /** FCUBS_HEADER/SOURCE: the external system declared in FLEXCUBE (FCAT). */
  source: string;
  /** FCUBS_HEADER/USERID: the FLEXCUBE user that authorizes. The bank chose FCATOP, the OBDX maker
   * itself (Tarek, 14/12/2026): FLEXCUBE already lets FCATOP authorize OBDX records (FIRST_CHECKER_ID). */
  userId: string;
  /** FCUBS_HEADER/ENTITY, when the installation needs it. */
  entity?: string;
  /** FCUBS_HEADER/MSGID: our own id for this call (a UUID). */
  msgId: string;
  branch: string;
  account: string;
  /** MOD_NO of the unauthorized record: FLEXCUBE refuses the call if the account changed meanwhile. */
  modNo: number | null;
}

export interface FcubsMessage {
  code: string;
  description: string;
}

export interface AuthorizeAccountResult {
  /** MSGSTAT, or FAULT for a SOAP fault, or UNKNOWN when the answer has no MSGSTAT. */
  status: 'SUCCESS' | 'WARNING' | 'FAILURE' | 'FAULT' | 'UNKNOWN';
  errors: FcubsMessage[];
  warnings: FcubsMessage[];
}

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const el = (name: string, value: string | number | undefined | null): string =>
  value === undefined || value === null || value === ''
    ? ''
    : `<fcub:${name}>${escapeXml(String(value))}</fcub:${name}>`;

/** The SOAP envelope, elements in the XSD sequence order. */
export function buildAuthorizeAccountRequest(r: AuthorizeAccountRequest): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soapenv:Envelope xmlns:soapenv="${SOAP_ENV}" xmlns:fcub="${FCUBS_IA_NAMESPACE}">` +
    `<soapenv:Header/><soapenv:Body><fcub:AUTHORIZEIACUSTACC_IOPK_REQ><fcub:FCUBS_HEADER>` +
    el('SOURCE', r.source) +
    el('UBSCOMP', 'FCUBS') +
    el('MSGID', r.msgId) +
    el('USERID', r.userId) +
    el('ENTITY', r.entity) +
    el('BRANCH', r.branch) +
    el('SERVICE', 'FCUBSIAService') +
    el('OPERATION', 'AuthorizeIACustAcc') +
    `</fcub:FCUBS_HEADER><fcub:FCUBS_BODY><fcub:Cust-Account-IO>` +
    el('BRN', r.branch) +
    el('ACC', r.account) +
    el('MODNO', r.modNo) +
    `</fcub:Cust-Account-IO></fcub:FCUBS_BODY></fcub:AUTHORIZEIACUSTACC_IOPK_REQ></soapenv:Body></soapenv:Envelope>`
  );
}

const unescapeXml = (value: string): string =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const text = (xml: string, tag: string): string | undefined => {
  const m = new RegExp(`<(?:[\\w.-]+:)?${tag}>([^<]*)</(?:[\\w.-]+:)?${tag}>`).exec(xml);
  return m ? unescapeXml(m[1].trim()) : undefined;
};

const pairs = (xml: string, code: string, desc: string): FcubsMessage[] => {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${code}>([^<]*)</(?:[\\w.-]+:)?${code}>\\s*<(?:[\\w.-]+:)?${desc}>([^<]*)</(?:[\\w.-]+:)?${desc}>`,
    'g',
  );
  return [...xml.matchAll(re)].map((m) => ({
    code: unescapeXml(m[1].trim()),
    description: unescapeXml(m[2].trim()),
  }));
};

/** Reads MSGSTAT and the error / warning codes, whatever namespace prefixes FLEXCUBE uses. */
export function parseAuthorizeAccountResponse(xml: string): AuthorizeAccountResult {
  const errors = pairs(xml, 'ECODE', 'EDESC');
  const warnings = pairs(xml, 'WCODE', 'WDESC');
  const fault = text(xml, 'faultstring');
  if (fault !== undefined) {
    return {
      status: 'FAULT',
      errors: [{ code: 'SOAP_FAULT', description: fault }, ...errors],
      warnings,
    };
  }
  const stat = text(xml, 'MSGSTAT');
  const status = stat === 'SUCCESS' || stat === 'WARNING' || stat === 'FAILURE' ? stat : 'UNKNOWN';
  return { status, errors, warnings };
}

export interface IFcubsIaClient {
  authorizeAccount(request: AuthorizeAccountRequest): Promise<AuthorizeAccountResult>;
}

/** Thrown when the service could not be reached or answered without a SOAP body (nothing is known). */
export class FcubsIaTransportError extends Error {
  constructor(readonly code: string) {
    super(`FCUBSIAService call failed: ${code}`);
    this.name = 'FcubsIaTransportError';
  }
}

export class FcubsIaClient implements IFcubsIaClient {
  private readonly http: AxiosInstance;

  constructor(
    private readonly serviceUrl: string,
    timeoutMs: number,
    http?: AxiosInstance,
  ) {
    this.http = http ?? axios.create({ timeout: timeoutMs });
  }

  async authorizeAccount(request: AuthorizeAccountRequest): Promise<AuthorizeAccountResult> {
    let body: string;
    try {
      const res = await this.http.request<string>({
        method: 'POST',
        url: this.serviceUrl,
        data: buildAuthorizeAccountRequest(request),
        headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""' },
        responseType: 'text',
        transformResponse: (d: unknown) => d,
        // a SOAP fault comes back as HTTP 500 with a body: read it instead of throwing
        validateStatus: () => true,
      });
      body = typeof res.data === 'string' ? res.data : '';
      if (!/Envelope/.test(body)) throw new FcubsIaTransportError(`HTTP_${res.status}`);
    } catch (error) {
      if (error instanceof FcubsIaTransportError) throw error;
      const code =
        (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'UNKNOWN');
      throw new FcubsIaTransportError(code);
    }
    return parseAuthorizeAccountResponse(body);
  }
}
