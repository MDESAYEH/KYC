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
}

export interface ReportOptions {
  stagingTable: string;
  /** PENDING older than this is listed. */
  pendingHours: number;
  /** Window of the refused callbacks. */
  windowHours: number;
  /** OBDX maker: the pending accounts query runs only when OBDX authorization is on (it needs the grant). */
  obdxMakerId?: string;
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
      'REJECTED: NAD refused the data, fix it in FLEXCUBE then set nad_status back to PENDING. GAVE_UP: register by hand or fix the data. PENDING with attempts: retried automatically.',
      ['account_key', 'customer_no', 'nad_status', 'nad_attempts', 'nad_error', 'nad_at'],
      () => local.nadProblems(),
      describe,
    ),
  );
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
