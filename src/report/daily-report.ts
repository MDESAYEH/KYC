import { IFlexcubeSqlExecutor, SqlRow } from '../flexcube/staging/flexcube-staging';
import { VALIDATION_MARKER } from '../flexcube/staging/staging-response-markers';
import { ObdxAccountSource } from '../obdx-auth/obdx-account.source';
import { failedSubmissionsSql, longPendingSql } from './daily-report.queries';

/** Rows the report reads from the adapter's own database (sqlite). */
export interface LocalReportSource {
  /** /customerStatus callbacks of the window that were not applied (not APPLIED / DUPLICATE). */
  refusedWebhooks(since: Date): Promise<SqlRow[]>;
  /** OBDX accounts whose NAD registration gave up or failed at least once and still waits. */
  nadProblems(): Promise<SqlRow[]>;
  /** Accounts the reconciliation found authorized in FLEXCUBE without the adapter, held for a person. */
  reconReview(): Promise<SqlRow[]>;
  /** Messages that may have been sent (UNKNOWN) or were given up: a person decides. */
  notificationProblems(): Promise<SqlRow[]>;
  /** Messages HELD (never sent automatically), with why they are held and the account's state (M-3). */
  heldMessages(): Promise<SqlRow[]>;
}

/** What the reconciliation would find now, read only (the scan of ObdxReconcileService, nothing written). */
export interface ReconScanReport {
  items: {
    candidate: { branch: string; account: string; customerNo: string };
    decision: string;
    reason: string;
  }[];
  complete: boolean;
  incomplete: string[];
}

export interface ReportOptions {
  stagingTable: string;
  /** PENDING older than this is listed. */
  pendingHours: number;
  /** Window of the refused callbacks. */
  windowHours: number;
  /** OBDX maker: the pending accounts query runs only when OBDX authorization is on (it needs the grant). */
  obdxMakerId?: string;
  /** When the reconciliation is configured: its read-only scan (accounts never recorded, and whether it is complete). */
  reconScan?: () => Promise<ReconScanReport>;
  maxRows: number;
  now: Date;
}

export interface ReportSection {
  title: string;
  /** what to do about the rows */
  action: string;
  columns: string[];
  rows: SqlRow[];
  /** set when the section could not be read (e.g. ORA-00942) */
  error?: string;
}

async function section(
  title: string,
  action: string,
  columns: string[],
  read: () => Promise<SqlRow[]>,
  describe: (e: unknown) => string,
): Promise<ReportSection> {
  try {
    return { title, action, columns, rows: await read() };
  } catch (error) {
    return { title, action, columns, rows: [], error: describe(error) };
  }
}

/** Builds every section; a section that fails is reported as such, the others still run. */
export async function buildDailyReport(
  flexcube: IFlexcubeSqlExecutor,
  local: LocalReportSource,
  o: ReportOptions,
  describe: (e: unknown) => string,
): Promise<ReportSection[]> {
  const failed = await section(
    'Submissions that failed (latest revision in E)',
    'DATA: correct the field in FLEXCUBE and authorize (sent again within a minute). OTHER: check the reason; R resends.',
    ['CUSTOMER_NO', 'KYC_REF_NO', 'SEQ_NO', 'RES_DATE', 'KIND', 'REASON'],
    () =>
      flexcube.query(failedSubmissionsSql(o.stagingTable), {
        validationMarker: VALIDATION_MARKER,
        dataKind: 'DATA',
        otherKind: 'OTHER',
        errorStatus: 'E',
        maxRows: o.maxRows,
      }),
    describe,
  );
  const pending = await section(
    `Waiting for the compliance decision for more than ${o.pendingHours} h (PENDING)`,
    'Compliance decides in REIS; the webhook closes them.',
    ['CUSTOMER_NO', 'KYC_REF_NO', 'SEQ_NO', 'RES_DATE', 'HOURS_WAITING'],
    () =>
      flexcube.query(longPendingSql(o.stagingTable), {
        pendingStatus: 'PENDING',
        hours: o.pendingHours,
        maxRows: o.maxRows,
      }),
    describe,
  );
  const webhooks = await section(
    `Webhooks not applied in the last ${o.windowHours} h`,
    'INVALID without systemId: a REIS customer not sent by the adapter. CUSTOMER_ID_MISMATCH / UNKNOWN_CASE: check with REIS.',
    ['received_at', 'reis_customer', 'system_id', 'status', 'result', 'detail'],
    () => local.refusedWebhooks(new Date(o.now.getTime() - o.windowHours * 3_600_000)),
    describe,
  );
  const sections = [failed, pending, webhooks];
  if (o.obdxMakerId) {
    sections.push(
      await section(
        'OBDX accounts of CLEAN customers still unauthorized',
        'Normally authorized within seconds: a row here means the authorization fails (see obdx.account.* in the log).',
        ['BRANCH_CODE', 'CUST_AC_NO', 'CUST_NO', 'MOD_NO'],
        async () =>
          (
            await new ObdxAccountSource(
              flexcube,
              o.stagingTable,
              o.obdxMakerId as string,
            ).findPending(o.maxRows)
          ).map((a) => ({
            BRANCH_CODE: a.branch,
            CUST_AC_NO: a.account,
            CUST_NO: a.customerNo,
            MOD_NO: a.modNo,
          })),
        describe,
      ),
    );
  }
  sections.push(
    await section(
      'NAD registrations failing or given up',
      'NAD_CONFLICT: NAD answered 409 but this account is not the one registered, check with NAD before any action. VERIFY_PENDING: a 409 waits for its lookup, retried automatically. REJECTED: NAD refused the data, fix it in FLEXCUBE then set nad_status back to PENDING. GAVE_UP: register by hand or fix the data. PENDING with attempts: retried automatically.',
      ['account_key', 'customer_no', 'nad_status', 'nad_attempts', 'nad_error', 'nad_at'],
      () => local.nadProblems(),
      describe,
    ),
  );
  sections.push(
    await section(
      'Accounts authorized outside the adapter (reconciliation)',
      'REVIEW_NOT_CLEAN: authorized without a valid CLEAN, check with compliance first. REVIEW_MANUAL: authorized by a person or changed since; no NAD and no SMS until reviewed. Not re-authorized.',
      ['account_key', 'customer_no', 'nad_status', 'nad_error', 'authorized_at'],
      () => local.reconReview(),
      describe,
    ),
  );
  sections.push(
    await section(
      'Messages with an unknown outcome or given up',
      'UNKNOWN: maybe delivered, never resent automatically; check the gateway, then set status SENT, or FAILED to send it again. GAVE_UP: surely not delivered after every attempt.',
      ['notification_key', 'customer_no', 'status', 'attempts', 'last_error', 'updated_at'],
      () => local.notificationProblems(),
      describe,
    ),
  );
  sections.push(
    await section(
      'Messages held (not sent automatically)',
      'HELD: the account was found by the reconciliation; the "account opened" SMS waits for the bank\'s late-message policy. reason = why it is held; nad_status / nad_error = the review of the account.',
      ['notification_key', 'customer_no', 'reason', 'nad_status', 'nad_error', 'updated_at'],
      () => local.heldMessages(),
      describe,
    ),
  );
  if (o.reconScan) {
    const scan = o.reconScan;
    sections.push(
      await section(
        'Reconciliation scan: authorized OBDX accounts the adapter never recorded',
        'Read only, nothing written by this report. INCOMPLETE rows: the scan stopped there (business date missing, page limit, read failure): accounts after it are not listed. UNDETERMINED: history or new cannot be told (go-live business day); REVIEW_*: what the reconciliation writes when it is on.',
        ['branch', 'account', 'customer_no', 'decision', 'reason'],
        async () => {
          const r = await scan();
          return [
            ...r.incomplete.map((x) => {
              const [branch, ...reason] = x.split(':');
              return {
                branch,
                account: '',
                customer_no: '',
                decision: 'INCOMPLETE',
                reason: reason.join(':'),
              };
            }),
            ...r.items.map((i) => ({
              branch: i.candidate.branch,
              account: i.candidate.account,
              customer_no: i.candidate.customerNo,
              decision: i.decision,
              reason: i.reason,
            })),
          ];
        },
        describe,
      ),
    );
  }
  return sections;
}

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : String(v);
  return s.replace(/\s+/g, ' ').replace(/\|/g, '/');
};

/** Plain-text (markdown) report, ready to read in a terminal or to mail. */
export function formatDailyReport(sections: ReportSection[], now: Date): string {
  const out = [`# KYC adapter - daily report (${cell(now)} UTC)`, ''];
  out.push(
    sections
      .map((s) => `- ${s.title}: ${s.error ? `NOT READ (${s.error})` : s.rows.length}`)
      .join('\n'),
    '',
  );
  for (const s of sections) {
    out.push(`## ${s.title} (${s.error ? 'not read' : s.rows.length})`, '');
    if (s.error) {
      out.push(`Could not be read: ${s.error}`, '');
      continue;
    }
    if (s.rows.length === 0) {
      out.push('None.', '');
      continue;
    }
    out.push(`_${s.action}_`, '');
    out.push(`| ${s.columns.join(' | ')} |`, `|${s.columns.map(() => '---').join('|')}|`);
    for (const r of s.rows) out.push(`| ${s.columns.map((c) => cell(r[c])).join(' | ')} |`);
    out.push('');
  }
  return out.join('\n');
}
