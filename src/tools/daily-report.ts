import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { AppConfig, loadConfiguration } from '../config/configuration';
import { normalizeSyncStartDate } from '../flexcube/source/flexcube-kyc-source';
import { IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';
import { ObdxReconcileService } from '../obdx-auth/obdx-recon.service';
import { ObdxReconSource } from '../obdx-auth/obdx-recon.source';
import { TypeOrmNotificationRepository } from '../persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../persistence/typeorm-obdx-account.repository';
import { runCli } from '../config/run-cli';
import { oraCode } from '../flexcube/oracle-error';
import { createFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-status-updater.factory';
import { OracleSqlExecutor } from '../flexcube/staging/oracle-sql-executor';
import { buildDataSourceOptions } from '../persistence/database.config';
import {
  buildDailyReport,
  formatDailyReport,
  LocalReportSource,
  ReconScanReport,
} from '../report/daily-report';

/**
 * CLI: `npm run report:daily [-- --pending-hours 24 --window-hours 24]`  (READ ONLY)
 *
 * What needs a person today: submissions that failed (data to correct / REIS refusals), PENDING decisions older
 * than a day, webhooks that were not applied, OBDX accounts of CLEAN customers still unauthorized and NAD
 * registrations that fail. Prints markdown on stdout (to read, or to mail from cron). Identifiers, statuses and
 * technical reasons only: no names, national ids, phone numbers or IBANs.
 */
function argument(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Oracle returns column names in upper case; the report reads them in lower case. */
const lowerKeys = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
  rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v])));

export function localSource(ds: DataSource): LocalReportSource {
  // The adapter's own tables: SQLite (UAT1) or Oracle (production) bind and limit rows differently.
  const oracle = ds.options.type === 'oracle';
  const firstRows = oracle ? 'FETCH FIRST 200 ROWS ONLY' : 'LIMIT 200';
  const query = async (sql: string, params?: unknown[]) =>
    lowerKeys((await ds.query(sql, params)) as Record<string, unknown>[]);
  return {
    refusedWebhooks: (since) =>
      query(
        `SELECT received_at, incoming_customer_id AS reis_customer, system_id, incoming_status AS status,
                processing_result AS result, detail_code AS detail
           FROM webhook_event
          WHERE received_at >= ${oracle ? ':1' : '?'} AND processing_result NOT IN ('APPLIED', 'DUPLICATE')
          ORDER BY received_at DESC ${firstRows}`,
        [oracle ? since : since.toISOString().replace('T', ' ').slice(0, 23)],
      ),
    nadProblems: () =>
      query(
        `SELECT account_key, customer_no, nad_status, nad_attempts, nad_error, nad_at
           FROM obdx_account
          WHERE nad_status IN ('GAVE_UP', 'REJECTED', 'NAD_CONFLICT', 'VERIFY_PENDING')
             OR (nad_status = 'PENDING' AND nad_attempts > 0)
          ORDER BY nad_at DESC ${firstRows}`,
      ),
    reconReview: () =>
      query(
        `SELECT account_key, customer_no, nad_status, nad_error, authorized_at
           FROM obdx_account
          WHERE nad_status IN ('REVIEW_NOT_CLEAN', 'REVIEW_MANUAL')
          ORDER BY CASE nad_status WHEN 'REVIEW_NOT_CLEAN' THEN 0 ELSE 1 END, authorized_at DESC ${firstRows}`,
      ),
    notificationProblems: () =>
      query(
        `SELECT notification_key, customer_no, status, attempts, last_error, updated_at
           FROM obdx_notification
          WHERE status IN ('UNKNOWN', 'GAVE_UP')
          ORDER BY CASE status WHEN 'UNKNOWN' THEN 0 ELSE 1 END, updated_at DESC ${firstRows}`,
      ),
    heldMessages: () =>
      query(
        `SELECT n.notification_key, n.customer_no, n.last_error AS reason, a.nad_status, a.nad_error, n.updated_at
           FROM obdx_notification n
           LEFT JOIN obdx_account a ON n.kind = 'ACCOUNT_OPENED' AND a.account_key = n.ref
          WHERE n.status = 'HELD'
          ORDER BY n.updated_at DESC ${firstRows}`,
      ),
  };
}

/** The reconciliation's read-only scan, when its go-live boundaries are set (whether it is on or not). */
export function reconScanOf(
  config: AppConfig,
  db: IFlexcubeSqlExecutor,
  ds: DataSource,
): (() => Promise<ReconScanReport>) | undefined {
  const r = config.obdxRecon;
  const since = normalizeSyncStartDate(r.since);
  if (!config.obdxAuth.enabled || !since || !r.businessSince) return undefined;
  const accounts = new TypeOrmObdxAccountRepository(ds);
  const service = new ObdxReconcileService(
    new ObdxReconSource(
      db,
      config.flexcube.stagingTable,
      config.obdxAuth.makerId,
      config.obdxAuth.branches,
    ),
    accounts,
    new TypeOrmNotificationRepository(ds),
    {
      scope: {
        since,
        businessSince: r.businessSince,
        lookbackDays: r.lookbackDays,
        pageSize: r.maxRows,
        maxPages: r.maxPages,
      },
      intervalMs: r.intervalMs,
      dryRun: true,
      adapterCheckers: r.adapterCheckers,
    },
  );
  return () => service.scan();
}

async function main(): Promise<void> {
  const config = loadConfiguration();
  const db = createFlexcubeSqlExecutor(config.flexcube);
  if (!(db instanceof OracleSqlExecutor)) throw new Error('FLEXCUBE_DB_* is not configured');
  const ds = new DataSource({ ...buildDataSourceOptions(config.database, config.nodeEnv) });
  await ds.initialize();
  try {
    const now = new Date();
    const sections = await buildDailyReport(
      db,
      localSource(ds),
      {
        stagingTable: config.flexcube.stagingTable,
        pendingHours: argument('pending-hours', 24),
        windowHours: argument('window-hours', 24),
        obdxMakerId: config.obdxAuth.enabled ? config.obdxAuth.makerId : undefined,
        reconScan: reconScanOf(config, db, ds),
        maxRows: 100,
        now,
      },
      oraCode,
    );
    console.log(formatDailyReport(sections, now));
  } finally {
    await ds.destroy();
    await db.onModuleDestroy();
  }
}

if (require.main === module) runCli(main, oraCode);
