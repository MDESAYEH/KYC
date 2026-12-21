/**
 * Final independent review of the four phases (21/12/2026): cases the branch tests did not cover. Test code only,
 * no application change. A `todo` test documents a finding of the review: it runs, its failure is reported as TODO
 * and does not fail the suite, until the fix is approved.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DataSource } from 'typeorm';
import { logs } from './support/logs';
import { loadConfiguration } from '../src/config/configuration';
import { SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { IFcubsIaClient } from '../src/obdx-auth/fcubs-ia.client';
import { createObdxAccountAuth } from '../src/obdx-auth/obdx-auth.module';
import { ObdxReconcileService } from '../src/obdx-auth/obdx-recon.service';
import { ObdxReconSource, ReconCandidate } from '../src/obdx-auth/obdx-recon.source';
import { buildDailyReport } from '../src/report/daily-report';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { IObdxAccountRepository } from '../src/persistence/obdx-account';
import { INotificationRepository } from '../src/persistence/obdx-notification';
import { TypeOrmNotificationRepository } from '../src/persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { localSource, reconScanOf } from '../src/tools/daily-report';

const T = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';

async function migrated(): Promise<DataSource> {
  const ds = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: ENTITIES,
    migrations: MIGRATIONS,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  await ds.runMigrations();
  return ds;
}

const candidate = (over: Partial<ReconCandidate> = {}): ReconCandidate => {
  const c: ReconCandidate = {
    branch: '001',
    account: '0019990099081170',
    cursor: '',
    customerNo: '99905908',
    modNo: 1,
    recordStat: 'O',
    checkerId: 'FCATAUT',
    createdOn: '2026-05-30',
    kycCount: 1,
    latestClean: true,
    openRevision: false,
    restrictions: { FROZEN: 'N' },
    ...over,
  };
  return { ...c, cursor: c.account };
};

/** A source with one branch and one page holding `rows`. */
const source = (rows: ReconCandidate[]) =>
  ({
    configuredBranches: ['001'],
    businessDates: async () => new Map([['001', '2026-05-31']]),
    page: async (q: { afterAccount: string | null }) =>
      q.afterAccount === null ? rows.map((r) => ({ ...r })) : [],
  }) as unknown as ObdxReconSource;

const reconOptions = {
  since: '2026-12-22T00:00:00',
  businessSince: '2026-05-01',
  pageSize: 10,
  maxPages: 5,
};

describe('final review: database compatibility', () => {
  it('every new status and the longest error codes fit the existing columns', async () => {
    const ds = await migrated();
    try {
      const width = async (table: string, column: string) => {
        const cols: { name: string; type: string }[] = await ds.query(
          `PRAGMA table_info(${table})`,
        );
        const type = cols.find((c) => c.name === column)?.type ?? '';
        return Number(/\((\d+)\)/.exec(type)?.[1]);
      };
      const nadStatus = await width('obdx_account', 'nad_status');
      for (const s of [
        'VERIFY_PENDING',
        'NAD_CONFLICT',
        'REVIEW_MANUAL',
        'REVIEW_NOT_CLEAN',
        'ALREADY_ENROLLED',
      ]) {
        assert.ok(s.length <= nadStatus, `${s} fits nad_status(${nadStatus})`);
      }
      const notifStatus = await width('obdx_notification', 'status');
      for (const s of ['HELD', 'UNKNOWN', 'SENDING', 'GAVE_UP'])
        assert.ok(s.length <= notifStatus, s);
      const nadError = await width('obdx_account', 'nad_error');
      for (const e of [
        'NAD_409_MISMATCH:iban,number,institution',
        'NAD_409_UNVERIFIED:HTTP_503:SOME-LONG-GATEWAY-CODE',
        'RECON:CHECKER:ABCDEFGHIJKL',
        'RECON:RECORD_STAT:C',
      ]) {
        assert.ok(e.length <= nadError, e);
      }
      assert.equal(await width('obdx_notification', 'last_error'), 200);
      const checks: { sql: string }[] = await ds.query(
        `SELECT sql FROM sqlite_master WHERE name IN ('obdx_account', 'obdx_notification')`,
      );
      for (const c of checks)
        assert.doesNotMatch(c.sql, /CHECK\s*\(/i, 'no CHECK constraint on statuses');
    } finally {
      await ds.destroy();
    }
  });

  it('rollback to main 30e7159: its queries never act on the new statuses', async () => {
    const ds = await migrated();
    try {
      const at = '2026-12-21 10:00:00.000';
      await ds.query(
        `INSERT INTO obdx_account (account_key, branch, account, customer_no, authorized_at, nad_status, nad_attempts)
         VALUES ('001/V', '001', 'V', 'C1', ?, 'VERIFY_PENDING', 1), ('001/X', '001', 'X', 'C2', ?, 'NAD_CONFLICT', 1),
                ('001/M', '001', 'M', 'C3', ?, 'REVIEW_MANUAL', 0), ('001/N', '001', 'N', 'C4', ?, 'REVIEW_NOT_CLEAN', 0),
                ('001/R', '001', 'R', 'C5', ?, 'PENDING', 0)`,
        [at, at, at, at, at],
      );
      await ds.query(
        `INSERT INTO obdx_notification (notification_key, kind, customer_no, ref, channel, status, attempts)
         VALUES ('ACCOUNT_OPENED:001/M', 'ACCOUNT_OPENED', 'C3', '001/M', 'reconciliation', 'HELD', 0),
                ('ACCOUNT_OPENED:001/N', 'ACCOUNT_OPENED', 'C4', '001/N', 'reconciliation', 'HELD', 0),
                ('ACCOUNT_OPENED:001/R', 'ACCOUNT_OPENED', 'C5', '001/R', 'reconciliation', 'HELD', 0),
                ('BLOCKED:K1#1', 'BLOCKED', 'C6', 'K1#1', 'log', 'UNKNOWN', 1)`,
      );
      // main 30e7159, TypeOrmObdxAccountRepository.findNadDue
      const nadDue = await ds.query(
        `SELECT account_key FROM obdx_account WHERE nad_status = 'PENDING' AND (nad_next_at IS NULL OR nad_next_at <= ?)`,
        ['2027-01-01 00:00:00.000'],
      );
      assert.deepEqual(
        nadDue.map((r: SqlRow) => r.account_key),
        ['001/R'],
        'VERIFY_PENDING is left untouched by main (set it to PENDING by hand to retry)',
      );
      // main 30e7159, TypeOrmNotificationRepository.findRetryDue
      const retry = await ds.query(`SELECT 1 FROM obdx_notification WHERE status = 'FAILED'`);
      assert.equal(retry.length, 0, 'HELD / UNKNOWN never retried by main');
      // main 30e7159, findAccountsToAnnounce (no review filter): the HELD row is what protects
      const announce = await ds.query(
        `SELECT a.account_key FROM obdx_account a WHERE a.authorized_at >= ?
           AND NOT EXISTS (SELECT 1 FROM obdx_notification n WHERE n.notification_key = 'ACCOUNT_OPENED:' || a.account_key)
         ORDER BY a.account_key`,
        ['2026-12-01 00:00:00.000'],
      );
      assert.deepEqual(
        announce.map((r: SqlRow) => r.account_key),
        ['001/V', '001/X'],
        'main announces only accounts without a HELD row; reviewed ones keep it',
      );
      // main 30e7159 claimNew: the primary key refuses a second ACCOUNT_OPENED / BLOCKED row
      await assert.rejects(
        ds.query(
          `INSERT INTO obdx_notification (notification_key, kind, customer_no, ref, channel, status, attempts)
           VALUES ('BLOCKED:K1#1', 'BLOCKED', 'C6', 'K1#1', 'log', 'SENDING', 0)`,
        ),
        /UNIQUE|PRIMARY/,
      );
    } finally {
      await ds.destroy();
    }
  });
});

describe('final review: reconciliation', () => {
  const withRepos = async (
    fn: (r: {
      accounts: IObdxAccountRepository;
      notifications: INotificationRepository;
      ds: DataSource;
    }) => Promise<void>,
  ) => {
    const ds = await migrated();
    try {
      await fn({
        accounts: new TypeOrmObdxAccountRepository(ds),
        notifications: new TypeOrmNotificationRepository(ds),
        ds,
      });
    } finally {
      await ds.destroy();
    }
  };

  it('dry run: no write at all, not even through a failing repository', async () => {
    const forbidden = () => {
      throw new Error('write in dry run');
    };
    const accounts = {
      knownKeys: async () => new Set<string>(),
      recordAuthorized: forbidden,
      recordForReview: forbidden,
      recordNad: forbidden,
      findNadDue: async () => [],
    } as unknown as IObdxAccountRepository;
    const notifications = new Proxy(
      {},
      { get: () => forbidden },
    ) as unknown as INotificationRepository;
    const r = await new ObdxReconcileService(
      source([
        candidate(),
        candidate({ account: 'B', checkerId: 'AIIB0040' }),
        candidate({ account: 'C', latestClean: false }),
      ]),
      accounts,
      notifications,
      {
        scope: { ...reconOptions, lookbackDays: 30 },
        intervalMs: 60_000,
        dryRun: true,
        adapterCheckers: ['FCATAUT'],
      },
    ).runOnce();
    assert.deepEqual([r.reviewManual, r.reviewNotClean, r.errors], [2, 1, 0]);
  });

  it('turned off: no reconciliation SQL ever reaches FLEXCUBE', async () => {
    const sqls: string[] = [];
    const executor = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (sql: string): Promise<SqlRow[]> => {
        sqls.push(sql);
        return [];
      },
    };
    await withRepos(async ({ accounts, notifications }) => {
      const c = loadConfiguration({
        OBDX_AUTH_ENABLED: 'true',
        OBDX_AUTH_SERVICE_URL: 'http://fcubs.invalid/FCUBSIAService/FCUBSIAService',
        OBDX_AUTH_USER_ID: 'FCATAUT',
        OBDX_RECON_SINCE: '2026-12-22T00:00:00',
        OBDX_RECON_BUSINESS_SINCE: '2026-05-31',
      });
      const auth = createObdxAccountAuth(executor, c.obdxAuth, T, accounts, undefined, {
        config: c.obdxRecon,
        notifications,
      });
      assert.ok(auth);
      (auth as unknown as { client: IFcubsIaClient }).client = {
        authorizeAccount: async () => {
          throw new Error('no SOAP in tests');
        },
      };
      const r = await auth.runOnce();
      assert.equal(r.recon, undefined);
      assert.ok(sqls.length > 0, 'the normal pass ran');
      assert.ok(
        !sqls.some((s) => s.includes('FROM STTM_CUST_ACCOUNT a')),
        'no reconciliation query',
      );
    });
  });

  it('stopped between the HELD row and the account row: the next run completes it, no orphan, no duplicate', async () => {
    await withRepos(async ({ accounts, notifications, ds }) => {
      const realReview = accounts.recordForReview.bind(accounts);
      let crash = true;
      accounts.recordForReview = async (...a) => {
        if (crash) throw new Error('process stopped');
        return realReview(...a);
      };
      const run = () =>
        new ObdxReconcileService(
          source([candidate({ checkerId: 'AIIB0040' })]),
          accounts,
          notifications,
          {
            scope: { ...reconOptions, lookbackDays: 30 },
            intervalMs: 60_000,
            dryRun: false,
            adapterCheckers: ['FCATAUT'],
          },
        ).runOnce();
      assert.equal((await run()).errors, 1);
      assert.deepEqual(await ds.query(`SELECT status FROM obdx_notification`), [
        { status: 'HELD' },
      ]);
      assert.deepEqual(await ds.query(`SELECT 1 FROM obdx_account`), [], 'half done');
      crash = false;
      assert.equal((await run()).errors, 0);
      assert.deepEqual(await ds.query(`SELECT nad_status FROM obdx_account`), [
        { nad_status: 'REVIEW_MANUAL' },
      ]);
      assert.equal((await ds.query(`SELECT 1 FROM obdx_notification`)).length, 1, 'one HELD row');
      await run();
      assert.equal((await ds.query(`SELECT 1 FROM obdx_account`)).length, 1);
    });
  });

  it('several accounts of the same customer: judged and held one by one', async () => {
    await withRepos(async ({ accounts, notifications, ds }) => {
      await new ObdxReconcileService(
        source([candidate({ account: 'A1' }), candidate({ account: 'A2', checkerId: 'AIIB0040' })]),
        accounts,
        notifications,
        {
          scope: { ...reconOptions, lookbackDays: 30 },
          intervalMs: 60_000,
          dryRun: false,
          adapterCheckers: ['FCATAUT'],
        },
      ).runOnce();
      assert.deepEqual(
        await ds.query(`SELECT account_key, nad_status FROM obdx_account ORDER BY account_key`),
        [
          { account_key: '001/A1', nad_status: 'REVIEW_MANUAL' },
          { account_key: '001/A2', nad_status: 'REVIEW_MANUAL' },
        ],
      );
      assert.equal(
        (await ds.query(`SELECT 1 FROM obdx_notification WHERE status = 'HELD'`)).length,
        2,
      );
    });
  });

  it('M-3: the daily report lists the held "account opened" messages with their reason', async () => {
    await withRepos(async ({ accounts, notifications, ds }) => {
      await new ObdxReconcileService(source([candidate()]), accounts, notifications, {
        scope: { ...reconOptions, lookbackDays: 30 },
        intervalMs: 60_000,
        dryRun: false,
        adapterCheckers: ['FCATAUT'],
      }).runOnce();
      const flexcube = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
      const sections = await buildDailyReport(
        flexcube,
        localSource(ds),
        { stagingTable: T, pendingHours: 24, windowHours: 24, maxRows: 50, now: new Date() },
        () => 'ERR',
      );
      const held = sections.find((s) => s.title.startsWith('Messages held'));
      assert.deepEqual(
        held?.rows.map((r) => [r.notification_key, r.reason, r.nad_status]),
        [['ACCOUNT_OPENED:001/0019990099081170', 'RECON:REVIEW_MANUAL', 'REVIEW_MANUAL']],
      );
    });
  });
});

describe('final review: concurrency (two instances on one database)', () => {
  it('two reconciliations at the same time: one review row and one HELD row per account', async () => {
    const ds = await migrated();
    try {
      const rows = Array.from({ length: 30 }, (_, i) =>
        candidate({ account: `00199900000${String(i).padStart(5, '0')}` }),
      );
      const make = () =>
        new ObdxReconcileService(
          source(rows),
          new TypeOrmObdxAccountRepository(ds),
          new TypeOrmNotificationRepository(ds),
          {
            scope: { ...reconOptions, pageSize: 100, lookbackDays: 30 },
            intervalMs: 60_000,
            dryRun: false,
            adapterCheckers: [],
          },
        );
      const [a, b] = await Promise.all([make().runOnce(), make().runOnce()]);
      assert.equal(a.errors + b.errors, 0);
      assert.equal((await ds.query(`SELECT 1 FROM obdx_account`)).length, 30);
      assert.equal(
        (await ds.query(`SELECT 1 FROM obdx_notification WHERE status = 'HELD'`)).length,
        30,
      );
    } finally {
      await ds.destroy();
    }
  });

  it('the normal path and the reconciliation on the same account: the first row stays, no SMS either way', async () => {
    const ds = await migrated();
    try {
      const accounts = new TypeOrmObdxAccountRepository(ds);
      const notifications = new TypeOrmNotificationRepository(ds);
      const recon = new ObdxReconcileService(
        source([candidate({ account: 'RACE' })]),
        accounts,
        notifications,
        {
          scope: { ...reconOptions, lookbackDays: 30 },
          intervalMs: 60_000,
          dryRun: false,
          adapterCheckers: [],
        },
      );
      await Promise.all([
        recon.runOnce(),
        accounts.recordAuthorized(
          { branch: '001', account: 'RACE', customerNo: '99905908' },
          new Date(),
        ),
      ]);
      assert.equal((await ds.query(`SELECT 1 FROM obdx_account`)).length, 1);
      const announced = await notifications.findAccountsToAnnounce(new Date(0), 10);
      const held = await ds.query(`SELECT 1 FROM obdx_notification WHERE status = 'HELD'`);
      // either the reconciliation saw it first (HELD, review) or the normal path did (announced, no HELD): never both
      assert.equal(announced.length + held.length, 1);
    } finally {
      await ds.destroy();
    }
  });

  it('two message passes at the same time: each message claimed once', async () => {
    const ds = await migrated();
    try {
      const repo = new TypeOrmNotificationRepository(ds);
      const n = { kind: 'BLOCKED' as const, customerNo: 'C1', ref: 'K#1', channel: 'log' };
      const claims = await Promise.all([
        repo.claimNew(n, new Date()),
        repo.claimNew(n, new Date()),
      ]);
      assert.deepEqual(claims.sort(), [false, true]);
    } finally {
      await ds.destroy();
    }
  });
});

describe('final review: report scan wiring', () => {
  it('only with OBDX authorization and both go-live boundaries; it reads, it never writes', async () => {
    const ds = await migrated();
    try {
      const writes: string[] = [];
      const db = {
        execute: async (sql: string) => {
          writes.push(sql);
          return { rowsAffected: 0 };
        },
        query: async (sql: string): Promise<SqlRow[]> =>
          sql.includes('FROM STTM_DATES') ? [{ BRANCH_CODE: '001', TODAY: '2026-05-31' }] : [],
      };
      assert.equal(reconScanOf(loadConfiguration({}), db, ds), undefined);
      const c = loadConfiguration({
        OBDX_AUTH_ENABLED: 'true',
        OBDX_AUTH_BRANCHES: '001',
        OBDX_RECON_SINCE: '2026-12-22T08:00:00',
        OBDX_RECON_BUSINESS_SINCE: '2026-05-01',
      });
      const scan = reconScanOf(c, db, ds);
      assert.ok(scan, 'available even while the reconciliation itself is off');
      const r = await scan();
      assert.equal(r.complete, true);
      assert.deepEqual(writes, []);
      assert.deepEqual(await ds.query(`SELECT 1 FROM obdx_account`), []);
    } finally {
      await ds.destroy();
    }
  });
});

describe('final review: messages', () => {
  it('TypeORM: a retry claim refreshes updated_at, so it is not taken for an interrupted send', async () => {
    const ds = await migrated();
    try {
      const repo = new TypeOrmNotificationRepository(ds);
      const t = (m: number) => new Date(Date.UTC(2026, 11, 22, 10, m, 0));
      const n = { kind: 'BLOCKED' as const, customerNo: 'C1', ref: 'K#1', channel: 'log' };
      await repo.claimNew(n, t(0));
      await repo.markFailed('BLOCKED:K#1', 'GatewayRefused', t(5));
      assert.equal(await repo.claimRetry('BLOCKED:K#1', t(30)), true);
      assert.deepEqual(await repo.findStuckSending(t(29), 10), [], 'measured from the retry claim');
      assert.equal((await repo.findStuckSending(t(30), 10)).length, 1);
    } finally {
      await ds.destroy();
    }
  });

  it('a SENDING row left by main before the upgrade goes to UNKNOWN, never resent', async () => {
    const ds = await migrated();
    try {
      // main wrote updated_at with the database default (CURRENT_TIMESTAMP, UTC, no milliseconds)
      await ds.query(
        `INSERT INTO obdx_notification (notification_key, kind, customer_no, ref, channel, status, attempts, updated_at)
         VALUES ('BLOCKED:OLD#1', 'BLOCKED', 'C1', 'OLD#1', 'log', 'SENDING', 0, '2026-12-20 08:00:00')`,
      );
      const repo = new TypeOrmNotificationRepository(ds);
      const before = new Date(Date.UTC(2026, 11, 21, 10, 0, 0));
      const stuck = await repo.findStuckSending(before, 10);
      assert.equal(stuck.length, 1);
      assert.equal(await repo.markStuckUnknown('BLOCKED:OLD#1', before, before), true);
      assert.deepEqual(await repo.findRetryDue(new Date('2030-01-01'), 10), []);
    } finally {
      await ds.destroy();
    }
  });

  it('nothing personal in the new log events', async () => {
    logs.clear();
    await new ObdxReconcileService(
      source([candidate({ latestClean: false })]),
      {
        knownKeys: async () => new Set<string>(),
        recordForReview: async () => true,
        recordAuthorized: async () => undefined,
      } as unknown as IObdxAccountRepository,
      { hold: async () => true } as unknown as INotificationRepository,
      {
        scope: { ...reconOptions, lookbackDays: 30 },
        intervalMs: 60_000,
        dryRun: false,
        adapterCheckers: ['FCATAUT'],
      },
    ).runOnce();
    const [e] = logs.of('obdx.recon.authorizedWithoutClean');
    assert.deepEqual(Object.keys(e).sort(), [
      'account',
      'branch',
      'customerNo',
      'decision',
      'event',
      'reason',
    ]);
  });
});
