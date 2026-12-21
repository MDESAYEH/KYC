/**
 * Reconciliation (phase 3) after the final review fixes H-1, H-2, H-3, H-4, M-2, M-4 (21/12/2026).
 * The SQL is EXECUTED on SQLite fixtures (STTM_CUST_ACCOUNT, STTB_RECORD_LOG, STTM_CUSTOMER_CUSTOM, staging,
 * STTM_DATES) through a dialect that only swaps the date functions and the row limit; the Oracle text is checked
 * separately. No Oracle, no SOAP, no NAD, no SMS.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { DataSource } from 'typeorm';
import { logs } from './support/logs';
import { InMemoryNotifications } from './support/in-memory-notifications';
import { InMemoryObdxAccounts } from './support/in-memory-obdx-accounts';
import { loadConfiguration } from '../src/config/configuration';
import { IFlexcubeSqlExecutor, SqlBinds, SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { extractBindNames, ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import { AuthorizeAccountResult, IFcubsIaClient } from '../src/obdx-auth/fcubs-ia.client';
import { INadClient, NadEnrollResult } from '../src/obdx-auth/nad.client';
import { NadDataSource } from '../src/obdx-auth/nad-data.source';
import { ObdxAccountAuthService } from '../src/obdx-auth/obdx-account-auth.service';
import {
  createObdxAccountAuth,
  ObdxAuthConfigError,
  reconConfigProblems,
} from '../src/obdx-auth/obdx-auth.module';
import { ObdxNadService } from '../src/obdx-auth/obdx-nad.service';
import {
  classifyReconCandidate,
  ObdxReconcileService,
  ObdxReconOptions,
} from '../src/obdx-auth/obdx-recon.service';
import {
  branchBusinessDatesSql,
  minusDays,
  ObdxReconSource,
  ReconCandidate,
  ReconDialect,
  reconPageSql,
} from '../src/obdx-auth/obdx-recon.source';
import { ObdxNotifyService } from '../src/obdx-notify/obdx-notify.service';
import { NotifySource } from '../src/obdx-notify/notify.source';
import { DEFAULT_SMS_TEXTS, IComplianceMailer, ISmsSender } from '../src/obdx-notify/senders';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { IObdxAccountRepository } from '../src/persistence/obdx-account';
import { INotificationRepository, NotificationKind } from '../src/persistence/obdx-notification';
import { TypeOrmNotificationRepository } from '../src/persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

const T = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';
const SINCE = '2026-12-22T08:00:00';
const BUSINESS_SINCE = '2026-05-01';

/** Same SQL as production; SQLite spellings for the date functions and the row limit only. */
const SQLITE: ReconDialect = {
  date: (b) => `:${b}`,
  timestamp: (b) => `replace(:${b}, 'T', ' ')`,
  day: (c) => `substr(${c}, 1, 10)`,
  firstRows: (q, n) => `${q} LIMIT :${n}`,
};

const NOT_RESTRICTED = {
  AC_STAT_NO_DR: 'N',
  AC_STAT_NO_CR: 'N',
  AC_STAT_BLOCK: 'N',
  AC_STAT_STOP_PAY: 'N',
  AC_STAT_DORMANT: 'N',
  AC_STAT_FROZEN: 'N',
  AC_STAT_DE_POST: 'N',
  AC_STAT_CB_DORMANT: 'N',
  ACCOUNT_AUTO_CLOSED: 'N',
};

/** A FLEXCUBE in miniature, synthetic data only. */
class Flexcube {
  readonly db = new Database(':memory:');
  queries = 0;
  /** throw on the n-th page query (1-based), to stop a read in the middle */
  failPageAt: number | null = null;
  failDates = false;
  private pageQueries = 0;

  constructor() {
    this.db.exec(`
      CREATE TABLE STTM_CUST_ACCOUNT (BRANCH_CODE TEXT, CUST_AC_NO TEXT, CUST_NO TEXT, MOD_NO INTEGER,
        RECORD_STAT TEXT, AUTH_STAT TEXT, CHECKER_ID TEXT, AC_STAT_NO_DR TEXT, AC_STAT_NO_CR TEXT, AC_STAT_BLOCK TEXT,
        AC_STAT_STOP_PAY TEXT, AC_STAT_DORMANT TEXT, AC_STAT_FROZEN TEXT, AC_STAT_DE_POST TEXT,
        AC_STAT_CB_DORMANT TEXT, ACCOUNT_AUTO_CLOSED TEXT, PRIMARY KEY (BRANCH_CODE, CUST_AC_NO));
      CREATE TABLE STTB_RECORD_LOG (FUNCTION_ID TEXT, KEY_ID TEXT, ACTION_CODE TEXT, MOD_NO INTEGER, MAKER_ID TEXT,
        MAKER_DT_STAMP TEXT);
      CREATE TABLE STTM_CUSTOMER_CUSTOM (CUSTOMER_NO TEXT, KYC_REF_NO TEXT, READY_TO_SCAN TEXT,
        PRIMARY KEY (CUSTOMER_NO, KYC_REF_NO));
      CREATE TABLE ${T} (KYC_REF_NO TEXT, SEQ_NO INTEGER, REIS_FINAL_STATUS TEXT, RES_DATE TEXT);
      CREATE TABLE STTM_DATES (BRANCH_CODE TEXT PRIMARY KEY, TODAY TEXT);
    `);
  }

  readonly executor: IFlexcubeSqlExecutor = {
    execute: async () => {
      throw new Error('the reconciliation never writes to FLEXCUBE');
    },
    query: async (sql: string, binds: SqlBinds): Promise<SqlRow[]> => {
      this.queries++;
      if (sql.includes('FROM STTM_DATES') && this.failDates) throw new Error('ORA-00942: no grant');
      if (sql.includes('FROM STTM_CUST_ACCOUNT a')) {
        this.pageQueries++;
        if (this.failPageAt === this.pageQueries) throw new Error('ORA-03113: end-of-file');
      }
      const used = new Set([...sql.matchAll(/:([A-Za-z_]\w*)/g)].map((m) => m[1]));
      const own = Object.fromEntries(Object.entries(binds).filter(([k]) => used.has(k)));
      return this.db.prepare(sql).all(own) as SqlRow[];
    },
  };

  source(branches: string[] = []): ObdxReconSource {
    return new ObdxReconSource(this.executor, T, 'FCATOP', branches, SQLITE);
  }

  businessDate(branch: string, today: string): this {
    this.db.prepare(`INSERT INTO STTM_DATES VALUES (?, ?)`).run(branch, `${today} 00:00:00`);
    return this;
  }

  /** an authorized OBDX account: created by FCATOP on business day `createdOn` */
  account(o: {
    branch?: string;
    account: string;
    customer?: string;
    createdOn: string;
    checker?: string;
    modNo?: number;
    recordStat?: string;
    authStat?: string;
    flags?: Partial<typeof NOT_RESTRICTED> | Record<string, string | null>;
    maker?: string;
  }): this {
    const branch = o.branch ?? '001';
    const f = { ...NOT_RESTRICTED, ...(o.flags ?? {}) };
    this.db
      .prepare(`INSERT INTO STTM_CUST_ACCOUNT VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        branch,
        o.account,
        o.customer ?? '99905908',
        o.modNo ?? 1,
        o.recordStat ?? 'O',
        o.authStat ?? 'A',
        o.checker ?? 'TEST004',
        f.AC_STAT_NO_DR,
        f.AC_STAT_NO_CR,
        f.AC_STAT_BLOCK,
        f.AC_STAT_STOP_PAY,
        f.AC_STAT_DORMANT,
        f.AC_STAT_FROZEN,
        f.AC_STAT_DE_POST,
        f.AC_STAT_CB_DORMANT,
        f.ACCOUNT_AUTO_CLOSED,
      );
    this.db
      .prepare(`INSERT INTO STTB_RECORD_LOG VALUES ('IADCUSAC', ?, 'NEW', 1, ?, ?)`)
      .run(
        `~STTM_CUST_ACCOUNT~${branch}~${o.account}~`,
        o.maker ?? 'FCATOP',
        `${o.createdOn} 10:15:00`,
      );
    return this;
  }

  /** a KYC record of the customer with its decisions (seq, status, answer time on the database clock) */
  kyc(
    customer: string,
    ref: string,
    decisions: [number, string | null, string][],
    ready = 'P',
  ): this {
    this.db.prepare(`INSERT INTO STTM_CUSTOMER_CUSTOM VALUES (?, ?, ?)`).run(customer, ref, ready);
    for (const [seq, status, at] of decisions) {
      this.db.prepare(`INSERT INTO ${T} VALUES (?, ?, ?, ?)`).run(ref, seq, status, at);
    }
    return this;
  }
}

const AFTER = '2026-12-22 09:00:00'; // a CLEAN after go-live
const BEFORE = '2026-12-01 09:00:00'; // a CLEAN before go-live

const scope = (over: Partial<ObdxReconOptions['scope']> = {}) => ({
  since: SINCE,
  businessSince: BUSINESS_SINCE,
  lookbackDays: 30,
  pageSize: 200,
  maxPages: 50,
  ...over,
});

const options = (over: Partial<ObdxReconOptions> = {}): ObdxReconOptions => ({
  scope: scope(),
  intervalMs: 900_000,
  dryRun: false,
  adapterCheckers: ['TEST004'],
  ...over,
});

describe('reconciliation SQL (Oracle text)', () => {
  it('read-only, binds only, no SYSDATE, keyset page per branch, business dates from STTM_DATES', () => {
    const sql = reconPageSql(T);
    assert.doesNotMatch(sql, /\b(UPDATE|INSERT|DELETE|MERGE)\b/i);
    assert.doesNotMatch(sql, /SYSDATE|SYSTIMESTAMP|CURRENT_DATE/i, 'H-1: never the database clock');
    assert.match(sql, /a\.BRANCH_CODE = :branch/);
    assert.match(sql, /\(:afterAccount IS NULL OR a\.CUST_AC_NO > :afterAccount\)/);
    assert.match(sql, /ORDER BY a\.CUST_AC_NO\) WHERE ROWNUM <= :pageSize/);
    assert.match(sql, /r\.MAKER_DT_STAMP >= TO_DATE\(:windowStart, 'YYYY-MM-DD'\)/);
    assert.match(sql, /COUNT\(\*\) FROM STTM_CUSTOMER_CUSTOM k/, 'H-4: number of KYC records');
    assert.match(sql, /a\.AC_STAT_FROZEN/, 'M-4');
    for (const s of [sql, branchBusinessDatesSql(2)]) {
      const binds = extractBindNames(s).map((b) => b.toUpperCase());
      assert.deepEqual(
        binds.filter((b) => ORACLE_RESERVED_WORDS.has(b)),
        [],
      );
    }
    assert.match(
      branchBusinessDatesSql(2),
      /FROM STTM_DATES\s+WHERE BRANCH_CODE IN \(:branch0, :branch1\)/,
    );
    assert.doesNotMatch(branchBusinessDatesSql(0), /WHERE/);
    assert.throws(() => reconPageSql('A B'));
  });

  it('both statements are in the SQL catalog with the OBDX authorization, even while off', async () => {
    const names = (
      await collectSqlCatalog({
        stagingTable: T,
        inProgressStatus: 'W',
        keypersonTypeColumn: 'K',
        obdxAuth: { makerId: 'FCATOP' },
      })
    ).map((e) => e.name);
    assert.ok(names.includes('obdx.recon.businessDates'));
    assert.ok(names.includes('obdx.recon.page'));
  });

  it('minusDays is calendar arithmetic on the date only', () => {
    assert.equal(minusDays('2026-05-31', 30), '2026-05-01');
    assert.equal(minusDays('2026-03-01', 1), '2026-02-28');
    assert.equal(minusDays('2028-03-01', 1), '2028-02-29');
  });
});

describe('H-1: each branch is read from its own business date', () => {
  it('branches on different (and late) business dates; the database clock plays no part', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .businessDate('002', '2026-05-20') // EOD not run yet on 002
      .account({ account: '0019990000000101', createdOn: '2026-05-30' })
      .account({ account: '0019990000000102', createdOn: '2026-04-30' }) // 001: before 2026-05-01 window
      .account({ branch: '002', account: '0029990000000201', createdOn: '2026-04-25' }); // 002: 2026-04-20..
    const s = new ObdxReconcileService(
      fx.source(['001', '002']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options({ scope: scope({ businessSince: '2026-01-01' }) }),
    );
    const scan = await s.scan();
    assert.equal(scan.complete, true);
    assert.deepEqual(
      scan.items.map((i) => i.candidate.account),
      ['0019990000000101', '0029990000000201'],
    );
  });

  it('a configured branch without a business date is not read, and the run says so', async () => {
    logs.clear();
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' })
      .account({ branch: '004', account: 'B1', createdOn: '2026-05-30' });
    const r = await new ObdxReconcileService(
      fx.source(['001', '004']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options({ scope: scope({ businessSince: '2026-01-01' }) }),
    ).runOnce();
    assert.equal(r.complete, false);
    assert.deepEqual(r.incomplete, ['004:NO_BUSINESS_DATE']);
    assert.equal(r.unknown, 1);
    assert.equal(logs.of('obdx.recon.incomplete')[0].branch, '004');
  });

  it('no business dates at all (no grant): nothing read, nothing written, never a SYSDATE fallback', async () => {
    const fx = new Flexcube().account({ account: 'A1', createdOn: '2026-05-30' });
    fx.failDates = true;
    const accounts = new InMemoryObdxAccounts();
    const r = await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      new InMemoryNotifications(),
      options(),
    ).runOnce();
    assert.equal(r.complete, false);
    assert.deepEqual(r.incomplete, ['*:BUSINESS_DATES_UNAVAILABLE:ORA-00942']);
    assert.equal(r.candidates, 0);
    assert.equal(accounts.rows.size, 0);
  });

  it('no branch configured: every branch STTM_DATES knows', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .businessDate('003', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' })
      .account({ branch: '003', account: 'C1', createdOn: '2026-05-30' });
    const scan = await new ObdxReconcileService(
      fx.source(),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
    ).scan();
    assert.deepEqual(
      scan.items.map((i) => `${i.candidate.branch}/${i.candidate.account}`),
      ['001/A1', '003/C1'],
    );
  });
});

describe('H-2: keyset pagination, nothing lost, nothing twice', () => {
  const many = (fx: Flexcube, n: number, branch = '001') => {
    for (let i = 1; i <= n; i++) {
      fx.account({
        branch,
        account: `${branch}9990${String(i).padStart(9, '0')}`,
        createdOn: '2026-05-30',
      });
    }
  };

  for (const n of [250, 400, 1001, 1500]) {
    it(`${n} authorized accounts, a third known to the adapter: every unknown one exactly once`, async () => {
      const fx = new Flexcube().businessDate('001', '2026-05-31');
      many(fx, n);
      const accounts = new InMemoryObdxAccounts();
      for (let i = 3; i <= n; i += 3) {
        await accounts.recordAuthorized(
          {
            branch: '001',
            account: `0019990${String(i).padStart(9, '0')}`,
            customerNo: '99905908',
          },
          new Date(0),
        );
      }
      const scan = await new ObdxReconcileService(
        fx.source(['001']),
        accounts,
        new InMemoryNotifications(),
        options(),
      ).scan();
      const keys = scan.items.map((i) => i.candidate.account);
      assert.equal(scan.complete, true);
      assert.equal(scan.candidates, n);
      assert.equal(new Set(keys).size, keys.length, 'no duplicate');
      assert.equal(keys.length, n - Math.floor(n / 3));
      assert.equal(scan.pages, Math.floor(n / 200) + 1);
      assert.deepEqual([...keys].sort(), keys, 'stable order');
    });
  }

  it('the page limit is reached: the run is INCOMPLETE, in the result and in the log', async () => {
    logs.clear();
    const fx = new Flexcube().businessDate('001', '2026-05-31');
    many(fx, 1001);
    const r = await new ObdxReconcileService(
      fx.source(['001']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options({ dryRun: true, scope: scope({ maxPages: 3 }) }),
    ).runOnce();
    assert.equal(r.complete, false);
    assert.deepEqual(r.incomplete, ['001:MAX_PAGES']);
    assert.equal(r.candidates, 600);
    assert.equal(logs.of('obdx.recon.incomplete')[0].reason, 'MAX_PAGES');
    assert.equal(logs.of('obdx.recon.pass')[0].complete, false);
  });

  it('a read failure in the middle: the pages read are kept, the branch is INCOMPLETE, the next branch goes on', async () => {
    const fx = new Flexcube().businessDate('001', '2026-05-31').businessDate('002', '2026-05-31');
    many(fx, 500);
    many(fx, 10, '002');
    fx.failPageAt = 3;
    const scan = await new ObdxReconcileService(
      fx.source(['001', '002']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
    ).scan();
    assert.equal(scan.complete, false);
    assert.deepEqual(scan.incomplete, ['001:READ_FAILED:ORA-03113']);
    assert.equal(scan.items.filter((i) => i.candidate.branch === '001').length, 400);
    assert.equal(scan.items.filter((i) => i.candidate.branch === '002').length, 10);
  });

  it('restart and second run: the accounts written are known, nothing is written twice', async () => {
    const fx = new Flexcube().businessDate('001', '2026-05-31');
    many(fx, 450);
    fx.kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]]);
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    const run = () =>
      new ObdxReconcileService(fx.source(['001']), accounts, notifications, options()).runOnce();
    assert.equal((await run()).reviewManual, 450);
    const again = await run();
    assert.equal(again.unknown, 0);
    assert.equal(accounts.rows.size, 450);
    assert.equal(notifications.rows.size, 450);
  });
});

describe('H-3: nothing is completed automatically', () => {
  it('the adapter user (shared TEST004) proves nothing: REVIEW_MANUAL, no NAD, message HELD', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30', checker: 'TEST004' })
      .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]]);
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    const r = await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      notifications,
      options(),
    ).runOnce();
    assert.equal(r.reviewManual, 1);
    const row = accounts.rows.get('001/A1');
    assert.equal(row?.nadStatus, 'REVIEW_MANUAL');
    assert.equal(row?.nadError, 'RECON:ADAPTER_USER_UNPROVEN:TEST004');
    assert.deepEqual(await accounts.findNadDue(new Date(8e15), 10), []);
    assert.equal(notifications.rows.get('ACCOUNT_OPENED:001/A1')?.status, 'HELD');
    assert.deepEqual(await notifications.findAccountsToAnnounce(new Date(0), 10), []);
  });

  it('crash before SOAP, then a person authorizes with the shared user, then restart: no NAD, review', async () => {
    // the adapter never recorded the account (it stopped before the call); FLEXCUBE shows it authorized by TEST004
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30', checker: 'TEST004' })
      .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]]);
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    const nad = new FakeNad();
    const auth = new ObdxAccountAuthService(
      { findPending: async () => [] } as never,
      new FakeClient(),
      { source: 'FCAT', userId: 'TEST004', batchSize: 10, maxAttempts: 3, retryDelayMs: 1000 },
      accounts,
      nadService(accounts, nad),
      new ObdxReconcileService(fx.source(['001']), accounts, notifications, options()),
    );
    const r = await auth.runOnce();
    assert.equal(r.recon?.reviewManual, 1);
    assert.deepEqual(nad.enrolled, [], 'NAD never called for it');
    assert.equal(accounts.rows.get('001/A1')?.nadStatus, 'REVIEW_MANUAL');
  });

  it('inside the pass: the account the pass authorized gets NAD, the lost one is reviewed', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'NEW1', customer: 'C1', createdOn: '2026-05-30' })
      .account({ account: 'LOST1', customer: 'C2', createdOn: '2026-05-30' })
      .kyc('C1', 'K1', [[1, 'CLEAN', AFTER]])
      .kyc('C2', 'K2', [[1, 'CLEAN', AFTER]]);
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    const nad = new FakeNad();
    const auth = new ObdxAccountAuthService(
      {
        findPending: async () => [{ branch: '001', account: 'NEW1', modNo: 1, customerNo: 'C1' }],
      } as never,
      new FakeClient(),
      { source: 'FCAT', userId: 'TEST004', batchSize: 10, maxAttempts: 3, retryDelayMs: 1000 },
      accounts,
      nadService(accounts, nad),
      new ObdxReconcileService(fx.source(['001']), accounts, notifications, options()),
    );
    const r = await auth.runOnce();
    assert.equal(r.authorized, 1);
    assert.equal(r.recon?.unknown, 1, 'NEW1 recorded by the pass itself');
    assert.equal(r.nad?.enrolled, 1, 'only NEW1');
    assert.equal(accounts.rows.get('001/LOST1')?.nadStatus, 'REVIEW_MANUAL');
    assert.equal(
      notifications.rows.has('ACCOUNT_OPENED:001/NEW1'),
      false,
      'normal message untouched',
    );
  });

  it('settings: the OBDX maker can never be listed as an adapter user', () => {
    const c = loadConfiguration({
      OBDX_AUTH_ENABLED: 'true',
      OBDX_AUTH_USER_ID: 'TEST004',
      OBDX_RECON_ENABLED: 'true',
      OBDX_RECON_SINCE: SINCE,
      OBDX_RECON_BUSINESS_SINCE: BUSINESS_SINCE,
      OBDX_RECON_ADAPTER_CHECKERS: 'TEST004,fcatop',
    });
    assert.ok(
      reconConfigProblems(c.obdxRecon, c.obdxAuth).some((p) => p.includes('OBDX_AUTH_MAKER_ID')),
    );
  });
});

describe('H-4: the CLEAN that counts', () => {
  const judge = async (build: (fx: Flexcube) => void) => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' });
    build(fx);
    const scan = await new ObdxReconcileService(
      fx.source(['001']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
    ).scan();
    return scan.items[0];
  };
  const cases: [string, (fx: Flexcube) => void, string, string][] = [
    [
      'latest SEQ CLEAN after go-live',
      (fx) =>
        fx.kyc('99905908', 'K1', [
          [1, 'BLOCKED', BEFORE],
          [2, 'CLEAN', AFTER],
        ]),
      'REVIEW_MANUAL',
      'ADAPTER_USER_UNPROVEN:TEST004',
    ],
    [
      'old CLEAN, newer BLOCKED',
      (fx) =>
        fx.kyc('99905908', 'K1', [
          [1, 'CLEAN', AFTER],
          [2, 'BLOCKED', AFTER],
        ]),
      'REVIEW_NOT_CLEAN',
      'NO_VALID_CLEAN',
    ],
    [
      'old CLEAN, newer PENDING',
      (fx) =>
        fx.kyc('99905908', 'K1', [
          [1, 'CLEAN', AFTER],
          [2, 'PENDING', AFTER],
        ]),
      'REVIEW_NOT_CLEAN',
      'NO_VALID_CLEAN',
    ],
    [
      'old CLEAN, newer revision not answered yet',
      (fx) =>
        fx.kyc('99905908', 'K1', [
          [1, 'CLEAN', AFTER],
          [2, null, AFTER],
        ]),
      'REVIEW_NOT_CLEAN',
      'NO_VALID_CLEAN',
    ],
    [
      'two rows on the latest SEQ, CLEAN and BLOCKED',
      (fx) =>
        fx.kyc('99905908', 'K1', [
          [2, 'CLEAN', AFTER],
          [2, 'BLOCKED', AFTER],
        ]),
      'REVIEW_NOT_CLEAN',
      'NO_VALID_CLEAN',
    ],
    [
      'revaluation on its way (R)',
      (fx) => fx.kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]], 'R'),
      'REVIEW_NOT_CLEAN',
      'OPEN_REVISION',
    ],
    [
      'CLEAN older than go-live',
      (fx) => fx.kyc('99905908', 'K1', [[1, 'CLEAN', BEFORE]]),
      'REVIEW_NOT_CLEAN',
      'NO_VALID_CLEAN',
    ],
    ['no KYC', () => undefined, 'REVIEW_NOT_CLEAN', 'NO_KYC'],
    [
      'two KYC records, one CLEAN one BLOCKED: undetermined reference',
      (fx) =>
        fx
          .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]])
          .kyc('99905908', 'K2', [[1, 'BLOCKED', AFTER]]),
      'REVIEW_NOT_CLEAN',
      'MULTIPLE_KYC',
    ],
    [
      'two KYC records, both CLEAN: still undetermined',
      (fx) =>
        fx
          .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]])
          .kyc('99905908', 'K2', [[1, 'CLEAN', AFTER]]),
      'REVIEW_NOT_CLEAN',
      'MULTIPLE_KYC',
    ],
  ];
  for (const [name, build, decision, reason] of cases) {
    it(name, async () => {
      const item = await judge(build);
      assert.equal(item.decision, decision);
      assert.equal(item.reason.split(';')[0], reason);
    });
  }

  it('several accounts of the same customer: each judged and held on its own', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' })
      .account({ account: 'A2', createdOn: '2026-05-30', checker: 'AIIB0040' })
      .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]]);
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      notifications,
      options(),
    ).runOnce();
    assert.deepEqual(
      [...accounts.rows.values()].map((a) => [a.accountKey, a.nadError]),
      [
        ['001/A1', 'RECON:ADAPTER_USER_UNPROVEN:TEST004'],
        ['001/A2', 'RECON:CHECKER:AIIB0040'],
      ],
    );
    assert.equal(notifications.rows.size, 2);
  });
});

describe('M-2: history or new', () => {
  it('created on the go-live business day: UNDETERMINED, listed, never written', async () => {
    logs.clear();
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'GOLIVE', createdOn: BUSINESS_SINCE })
      .account({ account: 'OLD', createdOn: '2026-04-30' })
      .account({ account: 'NEW', createdOn: '2026-05-02' })
      .kyc('99905908', 'K1', [[1, 'CLEAN', BEFORE]]);
    const accounts = new InMemoryObdxAccounts();
    const r = await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      new InMemoryNotifications(),
      options({ scope: scope({ lookbackDays: 366 }) }),
    ).runOnce();
    assert.equal(r.undetermined, 1);
    assert.equal(
      r.reviewNotClean,
      1,
      'NEW, an old customer whose CLEAN is older than go-live: reviewed',
    );
    assert.deepEqual(
      [...accounts.rows.keys()],
      ['001/NEW'],
      'OLD never read, GOLIVE never written',
    );
    assert.equal(logs.of('obdx.recon.undetermined')[0].reason, 'GO_LIVE_DAY');
  });

  it('creation day unreadable: UNDETERMINED', () => {
    const c = candidate({ createdOn: null });
    assert.deepEqual(classifyReconCandidate(c, [], BUSINESS_SINCE), {
      decision: 'UNDETERMINED',
      reason: 'CREATION_DAY_UNKNOWN',
    });
  });
});

describe('M-4: restricted, closed, modified accounts', () => {
  it('every restriction flag from the DDL; a value that is not N is a restriction, null is unknown', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .kyc('99905908', 'K1', [[1, 'CLEAN', AFTER]])
      .account({ account: 'FROZEN', createdOn: '2026-05-30', flags: { AC_STAT_FROZEN: 'Y' } })
      .account({
        account: 'DORMANT',
        createdOn: '2026-05-30',
        flags: { AC_STAT_DORMANT: 'Y', AC_STAT_NO_DR: 'Y' },
      })
      .account({ account: 'NULLPOST', createdOn: '2026-05-30', flags: { AC_STAT_DE_POST: null } })
      .account({ account: 'CLOSED', createdOn: '2026-05-30', recordStat: 'C' })
      .account({ account: 'MODIFIED', createdOn: '2026-05-30', modNo: 2 })
      .account({ account: 'PLAIN', createdOn: '2026-05-30' });
    const scan = await new ObdxReconcileService(
      fx.source(['001']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
    ).scan();
    const reasons = Object.fromEntries(scan.items.map((i) => [i.candidate.account, i.reason]));
    assert.equal(reasons.FROZEN, 'RESTRICTED:FROZEN=Y;ADAPTER_USER_UNPROVEN:TEST004');
    assert.equal(reasons.DORMANT, 'RESTRICTED:NO_DR=Y,DORMANT=Y;ADAPTER_USER_UNPROVEN:TEST004');
    assert.equal(reasons.NULLPOST, 'RESTRICTED:DE_POST=?;ADAPTER_USER_UNPROVEN:TEST004');
    assert.equal(reasons.CLOSED, 'RECORD_STAT:C;ADAPTER_USER_UNPROVEN:TEST004');
    assert.equal(reasons.MODIFIED, 'MOD_NO:2;ADAPTER_USER_UNPROVEN:TEST004');
    assert.equal(reasons.PLAIN, 'ADAPTER_USER_UNPROVEN:TEST004');
    assert.ok(scan.items.every((i) => i.decision === 'REVIEW_MANUAL'));
  });

  it('not authorized (AUTH_STAT U) or not created by OBDX: never read', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'UNAUTH', createdOn: '2026-05-30', authStat: 'U' })
      .account({ account: 'BRANCH', createdOn: '2026-05-30', maker: 'AIIB0040' });
    const scan = await new ObdxReconcileService(
      fx.source(['001']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
    ).scan();
    assert.deepEqual(scan.items, []);
  });
});

describe('dry run and order of the writes', () => {
  it('dry run: no write, reads only (FLEXCUBE execute would throw)', async () => {
    logs.clear();
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' })
      .account({ account: 'A2', createdOn: BUSINESS_SINCE });
    const forbidden = () => {
      throw new Error('write in dry run');
    };
    const accounts = {
      knownKeys: async () => new Set<string>(),
      recordForReview: forbidden,
      recordAuthorized: forbidden,
    } as unknown as IObdxAccountRepository;
    const notifications = new Proxy(
      {},
      { get: () => forbidden },
    ) as unknown as INotificationRepository;
    const r = await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      notifications,
      options({ dryRun: true }),
    ).runOnce();
    assert.deepEqual([r.reviewNotClean, r.undetermined, r.errors], [1, 1, 0]);
    assert.equal(logs.of('obdx.recon.dryRun').length, 1);
  });

  it('the message is held BEFORE the account row is written', async () => {
    const order: string[] = [];
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'A1', createdOn: '2026-05-30' });
    await new ObdxReconcileService(
      fx.source(['001']),
      {
        knownKeys: async () => new Set<string>(),
        recordForReview: async () => {
          order.push('account');
          return true;
        },
      } as unknown as IObdxAccountRepository,
      {
        hold: async () => {
          order.push('hold');
          return true;
        },
      } as unknown as INotificationRepository,
      options(),
    ).runOnce();
    assert.deepEqual(order, ['hold', 'account']);
  });

  it('runs at most once per interval', async () => {
    const fx = new Flexcube().businessDate('001', '2026-05-31');
    let now = 1_000_000;
    const s = new ObdxReconcileService(
      fx.source(['001']),
      new InMemoryObdxAccounts(),
      new InMemoryNotifications(),
      options(),
      () => now,
    );
    assert.ok(await s.runIfDue());
    now += 899_999;
    assert.equal(await s.runIfDue(), null);
    now += 1;
    assert.ok(await s.runIfDue());
  });
});

const candidate = (over: Partial<ReconCandidate> = {}): ReconCandidate => ({
  branch: '001',
  account: '0019990099081170',
  cursor: '0019990099081170',
  customerNo: '99905908',
  modNo: 1,
  recordStat: 'O',
  checkerId: 'TEST004',
  createdOn: '2026-05-30',
  kycCount: 1,
  latestClean: true,
  openRevision: false,
  restrictions: { FROZEN: 'N' },
  ...over,
});

class FakeClient implements IFcubsIaClient {
  async authorizeAccount(): Promise<AuthorizeAccountResult> {
    return { status: 'SUCCESS', errors: [], warnings: [] };
  }
}

class FakeNad implements INadClient {
  enrolled: string[] = [];
  async enroll(e: { account: { iban: string; number: string } }): Promise<NadEnrollResult> {
    this.enrolled.push(e.account.number);
    return { kind: 'ENROLLED' };
  }
  async lookupByIban(): Promise<{ kind: 'NOT_FOUND' }> {
    return { kind: 'NOT_FOUND' };
  }
}

const nadService = (accounts: InMemoryObdxAccounts, nad: FakeNad) =>
  new ObdxNadService(
    accounts,
    new NadDataSource(
      {
        execute: async () => ({ rowsAffected: 0 }),
        query: async (): Promise<SqlRow[]> => [
          {
            CUST_AC_NO: '0019990000000101',
            IBAN_AC_NO: 'LY00999048000020100120361',
            AC_DESC: 'TEST',
            CCY: 'LYD',
            NATIONALITY: 'LY',
            NATIONAL_ID: '119990000001',
            PHONE_NUMBER: '0912345678',
          },
        ],
      },
      'STTM_CUST_PERSONAL.P_NATIONAL_ID',
      'STTM_KYC_RETAIL.MOBILE_TEL_NO',
    ),
    nad,
    {
      batchSize: 10,
      maxAttempts: 3,
      retryDelayMs: 1000,
      accountNumberFormat: 'without-branch',
      libyansOnly: true,
      institutionCode: '028',
    },
  );

class NoSms implements ISmsSender {
  readonly channel = 'test';
  sent: NotificationKind[] = [];
  async send(_p: string, _t: string, kind: NotificationKind) {
    this.sent.push(kind);
  }
}
class NoMail implements IComplianceMailer {
  readonly channel = 'test';
  async notifyPending() {}
}

describe('held and reviewed accounts never get the "account opened" SMS', () => {
  it('through the real notification service', async () => {
    const fx = new Flexcube()
      .businessDate('001', '2026-05-31')
      .account({ account: 'LOST', createdOn: '2026-05-30' })
      .account({ account: 'MANUAL', createdOn: '2026-05-30', checker: 'AIIB0040' });
    const accounts = new InMemoryObdxAccounts();
    const notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    await new ObdxReconcileService(
      fx.source(['001']),
      accounts,
      notifications,
      options(),
      () => 1,
    ).runOnce();
    await accounts.recordAuthorized(
      { branch: '001', account: 'NORMAL', customerNo: 'C9' },
      new Date(2),
    );
    const sms = new NoSms();
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (sql: string): Promise<SqlRow[]> =>
        sql.includes('MOBILE_TEL_NO') ? [{ MOBILE_TEL_NO: '912345678' }] : [],
    };
    await new ObdxNotifyService(
      new NotifySource(db, T, 'FCATOP'),
      notifications,
      sms,
      new NoMail(),
      {
        since: '1970-01-01T00:00:00',
        batchSize: 50,
        maxAttempts: 2,
        retryDelayMs: 1000,
        texts: DEFAULT_SMS_TEXTS,
        stuckAfterMs: 900_000,
      },
      () => 10,
    ).runOnce();
    assert.deepEqual(sms.sent, ['ACCOUNT_OPENED'], 'only the normal account');
    assert.equal(notifications.rows.get('ACCOUNT_OPENED:001/NORMAL')?.status, 'SENT');
  });
});

describe('repositories (TypeORM on the migrations) behave like the test fakes', () => {
  const impls: {
    name: string;
    open(): Promise<{
      accounts: IObdxAccountRepository;
      notifications: INotificationRepository;
      close(): Promise<void>;
    }>;
  }[] = [
    {
      name: 'TypeORM',
      async open() {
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
        return {
          accounts: new TypeOrmObdxAccountRepository(ds),
          notifications: new TypeOrmNotificationRepository(ds),
          close: () => ds.destroy(),
        };
      },
    },
    {
      name: 'in memory',
      async open() {
        const accounts = new InMemoryObdxAccounts();
        return {
          accounts,
          notifications: new InMemoryNotifications(() => [...accounts.rows.values()]),
          close: async () => undefined,
        };
      },
    },
  ];
  for (const impl of impls) {
    it(`${impl.name}: known keys, review rows, held messages, announcements`, async () => {
      const { accounts, notifications, close } = await impl.open();
      try {
        const at = new Date(1000);
        await accounts.recordAuthorized({ branch: '001', account: 'A', customerNo: 'C1' }, at);
        assert.equal(
          await accounts.recordForReview(
            { branch: '001', account: 'R', customerNo: 'C2' },
            'REVIEW_MANUAL',
            'RECON:CHECKER:X',
            at,
          ),
          true,
        );
        assert.equal(
          await accounts.recordForReview(
            { branch: '001', account: 'A', customerNo: 'C1' },
            'REVIEW_NOT_CLEAN',
            'RECON:NO_VALID_CLEAN',
            at,
          ),
          false,
          'an account recorded already keeps its row',
        );
        assert.deepEqual([...(await accounts.knownKeys(['001/A', '001/R', '001/Z']))].sort(), [
          '001/A',
          '001/R',
        ]);
        assert.deepEqual(await accounts.knownKeys([]), new Set());
        assert.deepEqual(
          (await accounts.findNadDue(new Date(5000), 10)).map((r) => r.accountKey),
          ['001/A'],
          'a review row is never due for NAD',
        );
        const held = {
          kind: 'ACCOUNT_OPENED' as const,
          customerNo: 'C3',
          ref: '001/H',
          channel: 'x',
        };
        assert.equal(await notifications.hold(held, 'RECON:RECONCILED', at), true);
        assert.equal(await notifications.hold(held, 'again', at), false);
        assert.equal(
          await notifications.claimNew(held, at),
          false,
          'a held message cannot be claimed',
        );
        assert.deepEqual(await notifications.findRetryDue(new Date(10_000), 10), []);
        await accounts.recordAuthorized({ branch: '001', account: 'H', customerNo: 'C3' }, at);
        assert.deepEqual(
          (await notifications.findAccountsToAnnounce(new Date(0), 10)).map((a) => a.accountKey),
          ['001/A'],
          'not the review row, not the held one',
        );
      } finally {
        await close();
      }
    });
  }
});

describe('reconciliation settings', () => {
  it('off and dry run by default, 15 minutes, 200 rows a page, 50 pages, adapter user by default', () => {
    const c = loadConfiguration({ OBDX_AUTH_USER_ID: 'FCATAUT' });
    assert.equal(c.obdxRecon.enabled, false);
    assert.equal(c.obdxRecon.dryRun, true);
    assert.equal(c.obdxRecon.intervalMs, 900_000);
    assert.deepEqual(c.obdxRecon.adapterCheckers, ['FCATAUT']);
    assert.equal(c.obdxRecon.maxRows, 200);
    assert.equal(c.obdxRecon.maxPages, 50);
    assert.equal(loadConfiguration({ OBDX_RECON_MAX_PAGES: '0' }).obdxRecon.maxPages, 1);
    assert.equal(
      loadConfiguration({ OBDX_RECON_INTERVAL_MS: '1000' }).obdxRecon.intervalMs,
      60_000,
      'never more often than a minute',
    );
  });

  it('on: needs the authorization, both go-live boundaries and a valid user list', () => {
    const c = loadConfiguration({
      OBDX_RECON_ENABLED: 'true',
      OBDX_RECON_BUSINESS_SINCE: '2026-02-30',
      OBDX_RECON_ADAPTER_CHECKERS: 'BAD USER',
    });
    const p = reconConfigProblems(c.obdxRecon, c.obdxAuth);
    for (const name of [
      'OBDX_AUTH_ENABLED',
      'OBDX_RECON_SINCE',
      'OBDX_RECON_BUSINESS_SINCE',
      'OBDX_RECON_ADAPTER_CHECKERS',
    ]) {
      assert.ok(
        p.some((x) => x.includes(name)),
        name,
      );
    }
    const good = loadConfiguration({
      OBDX_AUTH_ENABLED: 'true',
      OBDX_AUTH_USER_ID: 'FCATAUT',
      OBDX_RECON_ENABLED: 'true',
      OBDX_RECON_SINCE: '2026-12-22T08:00:00',
      OBDX_RECON_BUSINESS_SINCE: '2026-05-31',
    });
    assert.deepEqual(reconConfigProblems(good.obdxRecon, good.obdxAuth), []);
  });

  it('turned on without the authorization: the service refuses to start', () => {
    const c = loadConfiguration({ OBDX_RECON_ENABLED: 'true' });
    assert.throws(
      () =>
        createObdxAccountAuth(null, c.obdxAuth, T, new InMemoryObdxAccounts(), undefined, {
          config: c.obdxRecon,
          notifications: new InMemoryNotifications(),
        }),
      ObdxAuthConfigError,
    );
  });
});
