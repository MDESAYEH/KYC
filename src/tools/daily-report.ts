import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { loadConfiguration } from '../config/configuration';
import { runCli } from '../config/run-cli';
import { oraCode } from '../flexcube/oracle-error';
import { createFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-status-updater.factory';
import { OracleSqlExecutor } from '../flexcube/staging/oracle-sql-executor';
import { buildDataSourceOptions } from '../persistence/database.config';
import { buildDailyReport, formatDailyReport, LocalReportSource } from '../report/daily-report';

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
          WHERE nad_status IN ('GAVE_UP', 'REJECTED') OR (nad_status = 'PENDING' AND nad_attempts > 0)
          ORDER BY nad_at DESC ${firstRows}`,
      ),
  };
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
