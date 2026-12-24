import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { DataSource } from 'typeorm';
import { logs } from './support/logs';
import { InMemoryNotifications } from './support/in-memory-notifications';
import { InMemoryObdxAccounts } from './support/in-memory-obdx-accounts';
import { loadConfiguration } from '../src/config/configuration';
import { SqlBinds, SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { extractBindNames, ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import {
  createObdxNotify,
  notifyTimingProblems,
  ObdxNotifyConfigError,
  obdxNotifyConfigProblems,
} from '../src/obdx-notify/obdx-notify.module';
import { ObdxNotifyService } from '../src/obdx-notify/obdx-notify.service';
import {
  createdByObdxSql,
  CUSTOMER_FUNCTION_ID,
  customerPhoneSql,
  NotifySource,
  obdxDecisionsSql,
} from '../src/obdx-notify/notify.source';
import Database from 'better-sqlite3';
import {
  DEFAULT_NAD_SMS_TEXTS,
  DEFAULT_SMS_TEXTS,
  IComplianceMailer,
  ISmsSender,
  LogOnlySmsSender,
  SendError,
} from '../src/obdx-notify/senders';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { NadOutcome } from '../src/persistence/obdx-account';
import { INotificationRepository, NotificationKind } from '../src/persistence/obdx-notification';
import { TypeOrmNotificationRepository } from '../src/persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

const T = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';
const SINCE = '2026-12-14T00:00:00';

describe('OBDX notification queries', () => {
  it('OBDX customers only, latest revision, PENDING / BLOCKED since the cut-off; binds only', () => {
    const sql = obdxDecisionsSql(T);
    assert.match(sql, /FROM STTB_RECORD_LOG o/);
    assert.match(sql, /o\.MOD_NO = 1/);
    assert.match(sql, /o\.MAKER_ID = :makerId/);
    assert.doesNotMatch(sql, /STTM_CUSTOMER cu/, 'not the LAST maker of STTM_CUSTOMER');
    assert.doesNotMatch(sql, /cu\.MAKER_ID/);
    assert.match(sql, /SELECT MAX\(x\.SEQ_NO\)/);
    assert.match(sql, /RES_DATE >= TO_DATE\(:sinceDate/);
    for (const q of [sql, customerPhoneSql]) {
      const binds = extractBindNames(q).map((b) => b.toUpperCase());
      assert.deepEqual(
        binds.filter((b) => ORACLE_RESERVED_WORDS.has(b)),
        [],
      );
    }
    assert.throws(() => obdxDecisionsSql('A B'));
  });

  it('source maps decisions; one phone or none', async () => {
    const seen: SqlBinds[] = [];
    let phones: SqlRow[] = [];
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (sql: string, binds: SqlBinds): Promise<SqlRow[]> => {
        seen.push(binds);
        if (sql.includes('MOBILE_TEL_NO')) return phones;
        return [
          { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1 ', SEQ_NO: 2, REIS_FINAL_STATUS: 'PENDING' },
        ];
      },
    };
    const s = new NotifySource(db, T, 'FCATOP');
    assert.deepEqual(await s.findDecisions(SINCE, 10), [
      { customerNo: '99905903', kycRefNo: 'K1', seqNo: 2, finalStatus: 'PENDING' },
    ]);
    assert.deepEqual(seen[0], {
      cifFunctionId: 'STDCIF',
      makerId: 'FCATOP',
      pendingStatus: 'PENDING',
      blockedStatus: 'BLOCKED',
      sinceDate: SINCE,
      maxRows: 10,
    });
    assert.equal(await s.phoneOf('X'), null);
    phones = [{ MOBILE_TEL_NO: '919990001' }, { MOBILE_TEL_NO: '919990001' }];
    assert.equal(await s.phoneOf('X'), '919990001');
    phones = [{ MOBILE_TEL_NO: '919990001' }, { MOBILE_TEL_NO: '921111111' }];
    assert.equal(await s.phoneOf('X'), null, 'two different numbers: not guessed');
  });

  it('in the SQL catalog only when notifications are on', async () => {
    const base = { stagingTable: T, inProgressStatus: 'W', keypersonTypeColumn: 'K' };
    assert.ok(!(await collectSqlCatalog(base)).some((e) => e.name.startsWith('notify.')));
    const names = (await collectSqlCatalog({ ...base, obdxNotify: { makerId: 'FCATOP' } })).map(
      (e) => e.name,
    );
    assert.ok(names.includes('notify.findDecisions') && names.includes('notify.phoneOf'));
  });
});

describe('OBDX customer = created by the OBDX maker (STTB_RECORD_LOG, MOD_NO 1)', () => {
  // The fragment runs as is on SQLite: fixture rows shaped like UAT1 (17/12/2026).
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE STTB_RECORD_LOG (FUNCTION_ID TEXT, KEY_ID TEXT, MOD_NO INTEGER, MAKER_ID TEXT, AUTH_STAT TEXT);
           CREATE TABLE CUSTS (CUSTOMER_NO TEXT);`);
  const log = db.prepare('INSERT INTO STTB_RECORD_LOG VALUES (?, ?, ?, ?, ?)');
  const cust = (no: string) => db.prepare('INSERT INTO CUSTS VALUES (?)').run(no);
  const key = (no: string) => `~STTM_CUSTOMER~${no}~`;
  // OBDX customer never touched since
  cust('99905908');
  log.run('STDCIF', key('99905908'), 1, 'FCATOP', 'A');
  // OBDX customer corrected by a branch user afterwards (STTM_CUSTOMER.MAKER_ID is now AIIB0040)
  cust('99905903');
  log.run('STDCIF', key('99905903'), 1, 'FCATOP', 'A');
  log.run('STDCIF', key('99905903'), 2, 'AIIB0040', 'A');
  // branch customer, later touched by an FCATOP revision: still a branch customer
  cust('00004214');
  log.run('STDCIF', key('00004214'), 1, 'AIIB0084', 'A');
  log.run('STDCIF', key('00004214'), 2, 'FCATOP', 'A');
  // FCATOP rows of another function / record, and a customer whose creation row is missing
  cust('99900014');
  log.run('IADCUSAC', key('99900014'), 1, 'FCATOP', 'U');
  log.run('STDCIF', '~MSTM_CUST_ADDRESS~99900014~CIF~MAIL~', 1, 'FCATOP', 'A');
  // prefix trap: 9990591 must not match 99905910
  cust('9990591');
  log.run('STDCIF', key('99905910'), 1, 'FCATOP', 'A');
  const obdx = () =>
    db
      .prepare(
        `SELECT CUSTOMER_NO FROM CUSTS c WHERE ${createdByObdxSql('c.CUSTOMER_NO')} ORDER BY 1`,
      )
      .all({ cifFunctionId: CUSTOMER_FUNCTION_ID, makerId: 'FCATOP' })
      .map((r) => (r as { CUSTOMER_NO: string }).CUSTOMER_NO);

  it('keeps an OBDX customer after a branch user modified it', () => {
    assert.deepEqual(obdx(), ['99905903', '99905908']);
  });

  it('never lists branch customers, other functions or customers without a creation row', () => {
    const list = obdx();
    for (const no of ['00004214', '99900014', '9990591']) assert.ok(!list.includes(no), no);
  });

  it('refuses anything but a plain column reference', () => {
    assert.throws(() => createdByObdxSql("c.CUSTOMER_NO || 'x'"));
    assert.throws(() => createdByObdxSql('CUSTOMER_NO'));
  });
});

class FakeSms implements ISmsSender {
  readonly channel = 'test';
  sent: { phone: string; text: string; kind: NotificationKind }[] = [];
  /** refused before acceptance: surely not sent */
  failures = 0;
  /** what the next sends throw instead (timeout, lost connection, a bug) */
  errors: Error[] = [];
  /** delivered, then the call still throws (the answer was lost) */
  deliverThenThrow = false;
  calls = 0;
  async send(phone: string, text: string, kind: NotificationKind) {
    this.calls++;
    if (this.failures > 0) {
      this.failures--;
      throw new SendError('GatewayRefused', 'NOT_SENT');
    }
    if (this.deliverThenThrow) {
      this.sent.push({ phone, text, kind });
      throw new SendError('TIMEOUT', 'UNKNOWN');
    }
    const next = this.errors.shift();
    if (next) throw next;
    this.sent.push({ phone, text, kind });
  }
}

class FakeMailer implements IComplianceMailer {
  readonly channel = 'test';
  mails: { customerNo: string; kycRefNo: string; seqNo: number }[] = [];
  async notifyPending(item: { customerNo: string; kycRefNo: string; seqNo: number }) {
    this.mails.push(item);
  }
}

describe('ObdxNotifyService', () => {
  let decisions: SqlRow[];
  let phone: string | null;
  let sms: FakeSms;
  let mailer: FakeMailer;
  let accounts: InMemoryObdxAccounts;
  let notifications: InMemoryNotifications;
  let now: number;
  const db = {
    execute: async () => ({ rowsAffected: 0 }),
    query: async (sql: string): Promise<SqlRow[]> =>
      sql.includes('MOBILE_TEL_NO') ? (phone ? [{ MOBILE_TEL_NO: phone }] : []) : decisions,
  };
  const service = () =>
    new ObdxNotifyService(
      new NotifySource(db, T, 'FCATOP'),
      notifications,
      sms,
      mailer,
      {
        since: SINCE,
        batchSize: 50,
        maxAttempts: 2,
        retryDelayMs: 1000,
        texts: DEFAULT_SMS_TEXTS,
        stuckAfterMs: 60_000,
      },
      () => now,
    );

  beforeEach(() => {
    logs.clear();
    decisions = [];
    phone = '919990001';
    sms = new FakeSms();
    mailer = new FakeMailer();
    accounts = new InMemoryObdxAccounts();
    notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    now = Date.parse('2026-12-14T12:00:00Z');
  });

  it('PENDING: SMS under review + compliance mail, once; then BLOCKED: SMS missing documents, once', async () => {
    decisions = [
      { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'PENDING' },
    ];
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 2, failed: 0, unknown: 0, stuck: 0 });
    assert.deepEqual(
      await s.runOnce(),
      { sent: 0, failed: 0, unknown: 0, stuck: 0 },
      'never twice',
    );
    assert.deepEqual(sms.sent, [
      { phone: '0919990001', text: DEFAULT_SMS_TEXTS.UNDER_REVIEW, kind: 'UNDER_REVIEW' },
    ]);
    assert.deepEqual(mailer.mails, [{ customerNo: '99905903', kycRefNo: 'K1', seqNo: 2 }]);

    decisions = [
      { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0, unknown: 0, stuck: 0 });
    assert.equal(sms.sent[1].kind, 'BLOCKED');
    assert.equal(sms.sent[1].text, DEFAULT_SMS_TEXTS.BLOCKED);
    await s.runOnce();
    assert.equal(sms.sent.length, 2);
    assert.ok(
      !logs.text().includes('0919990001') && !logs.text().includes('919990001'),
      'phone never logged',
    );
  });

  describe('account opened after NAD (Tarek, 24/12/2026)', () => {
    const withNad = (waitMs = 30 * 60_000) =>
      new ObdxNotifyService(
        new NotifySource(db, T, 'FCATOP'),
        notifications,
        sms,
        mailer,
        {
          since: SINCE,
          batchSize: 50,
          maxAttempts: 2,
          retryDelayMs: 1000,
          texts: DEFAULT_SMS_TEXTS,
          stuckAfterMs: 60_000,
          nadWaitMs: waitMs,
          nadTexts: DEFAULT_NAD_SMS_TEXTS,
        },
        () => now,
      );
    const authorize = () =>
      accounts.recordAuthorized(
        { branch: '001', account: 'A1', customerNo: '99905904' },
        new Date(now),
      );
    const nad = (status: NadOutcome['status'], error: string | null = null) =>
      accounts.recordNad('001/A1', { status, attempts: 1, nextAt: null, error }, new Date(now));

    it('waits while NAD has not answered, then one message saying mobile payment is active', async () => {
      await authorize();
      const s = withNad();
      await s.runOnce();
      assert.equal(sms.sent.length, 0, 'NAD still pending: nothing yet');
      assert.equal(notifications.rows.has('ACCOUNT_OPENED:001/A1'), false, 'not claimed');
      await nad('ENROLLED');
      await s.runOnce();
      await s.runOnce();
      assert.deepEqual(
        sms.sent.map((m) => [m.kind, m.text]),
        [['ACCOUNT_OPENED', DEFAULT_NAD_SMS_TEXTS.NAD_OK]],
      );
    });

    it('NAD refused the phone: the message says why; other refusals: visit a branch', async () => {
      await authorize();
      await nad('REJECTED', 'VAL-101:phoneNumber');
      await withNad().runOnce();
      assert.equal(sms.sent[0].text, DEFAULT_NAD_SMS_TEXTS.NAD_PHONE);

      sms.sent = [];
      notifications.rows.clear();
      await nad('GAVE_UP', 'INVALID_DATA:account.iban');
      await withNad().runOnce();
      assert.equal(sms.sent[0].text, DEFAULT_NAD_SMS_TEXTS.NAD_FAILED);
    });

    it('no answer from NAD within the wait, or not Libyan: the plain account opened text', async () => {
      await authorize();
      now += 31 * 60_000;
      await withNad().runOnce();
      assert.equal(sms.sent[0].text, DEFAULT_SMS_TEXTS.ACCOUNT_OPENED);

      sms.sent = [];
      notifications.rows.clear();
      await nad('NOT_ELIGIBLE', 'NOT_LIBYAN');
      await withNad().runOnce();
      assert.equal(sms.sent[0].text, DEFAULT_SMS_TEXTS.ACCOUNT_OPENED);
    });

    it('NAD off (wait 0): at once, plain text, as before', async () => {
      await authorize();
      await withNad(0).runOnce();
      assert.equal(sms.sent[0].text, DEFAULT_SMS_TEXTS.ACCOUNT_OPENED);
    });
  });

  it('an authorized account: SMS account opened, once (NAD plays no part)', async () => {
    await accounts.recordAuthorized(
      { branch: '001', account: 'A1', customerNo: '99905904' },
      new Date(now),
    );
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0, unknown: 0, stuck: 0 });
    assert.deepEqual(
      sms.sent.map((m) => m.kind),
      ['ACCOUNT_OPENED'],
    );
    await s.runOnce();
    assert.equal(sms.sent.length, 1);
    assert.equal(notifications.rows.get('ACCOUNT_OPENED:001/A1')?.status, 'SENT');
  });

  it('accounts authorized before the cut-off are never announced', async () => {
    await accounts.recordAuthorized(
      { branch: '001', account: 'OLD', customerNo: 'C' },
      new Date('2026-12-01T00:00:00Z'),
    );
    assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0, unknown: 0, stuck: 0 });
  });

  it('a failed send is retried after the delay, then given up; no phone is a failure too', async () => {
    decisions = [
      { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    sms.failures = 5;
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 1, unknown: 0, stuck: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'FAILED');
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 0, unknown: 0, stuck: 0 }, 'waits');
    now += 1000;
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 1, unknown: 0, stuck: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'GAVE_UP');
    assert.equal(logs.of('obdx.notify.gaveUp')[0].error, 'GatewayRefused');

    phone = null;
    decisions = [
      { CUSTOMER_NO: '99905904', KYC_REF_NO: 'K2', SEQ_NO: 1, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    await s.runOnce();
    assert.equal(notifications.rows.get('BLOCKED:K2#1')?.lastError, 'NO_VALID_PHONE');
  });

  it('a retry that succeeds is SENT', async () => {
    decisions = [
      { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    sms.failures = 1;
    const s = service();
    await s.runOnce();
    now += 1000;
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0, unknown: 0, stuck: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'SENT');
  });

  const blocked = (ref = 'K1') => [
    { CUSTOMER_NO: '99905903', KYC_REF_NO: ref, SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
  ];

  it('an ambiguous outcome is UNKNOWN and never resent, across passes and restarts', async () => {
    decisions = blocked();
    sms.deliverThenThrow = true;
    assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0, unknown: 1, stuck: 0 });
    const row = notifications.rows.get('BLOCKED:K1#2');
    assert.equal(row?.status, 'UNKNOWN');
    assert.equal(row?.lastError, 'TIMEOUT');
    assert.equal(row?.attempts, 1);
    sms.deliverThenThrow = false;
    for (let i = 0; i < 3; i++) {
      now += 10 * 60_000;
      // a new service instance stands for a restart
      assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0, unknown: 0, stuck: 0 });
    }
    assert.equal(sms.calls, 1, 'one hand-over only');
    assert.equal(sms.sent.length, 1, 'the customer got exactly one SMS');
    const [log] = logs.of('obdx.notify.unknown');
    assert.equal(log.reason, 'SEND_OUTCOME_UNKNOWN');
    assert.ok(!logs.text().includes('919990001'), 'phone never logged');
  });

  it('an unclassified sender error counts as UNKNOWN, not as a failure to retry', async () => {
    decisions = blocked();
    sms.errors = [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })];
    const r = await service().runOnce();
    assert.equal(r.unknown, 1);
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'UNKNOWN');
    now += 10_000;
    await service().runOnce();
    assert.equal(sms.calls, 1);
  });

  it('a failure before the hand-over is a definite failure: retried', async () => {
    decisions = blocked();
    let fail = true;
    const flaky = {
      execute: db.execute,
      query: async (sql: string): Promise<SqlRow[]> => {
        if (sql.includes('MOBILE_TEL_NO') && fail) throw new Error('ORA-03113: end-of-file');
        return db.query(sql);
      },
    };
    const s = new ObdxNotifyService(
      new NotifySource(flaky, T, 'FCATOP'),
      notifications,
      sms,
      mailer,
      {
        since: SINCE,
        batchSize: 50,
        maxAttempts: 3,
        retryDelayMs: 1000,
        texts: DEFAULT_SMS_TEXTS,
        stuckAfterMs: 60_000,
      },
      () => now,
    );
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 1, unknown: 0, stuck: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.lastError, 'ORA-03113');
    fail = false;
    now += 1000;
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0, unknown: 0, stuck: 0 });
    assert.equal(sms.sent.length, 1);
  });

  it('a send interrupted between claim and result (crash, lost markSent) goes to UNKNOWN after the limit', async () => {
    decisions = blocked();
    const original = notifications.markSent.bind(notifications);
    notifications.markSent = async () => {
      throw new Error('SQLITE_BUSY');
    };
    await assert.rejects(service().runOnce(), /SQLITE_BUSY/);
    notifications.markSent = original;
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'SENDING');
    assert.equal(sms.sent.length, 1, 'it was delivered');

    now += 59_999;
    assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0, unknown: 0, stuck: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'SENDING', 'not yet');
    now += 1;
    assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0, unknown: 0, stuck: 1 });
    const row = notifications.rows.get('BLOCKED:K1#2');
    assert.equal(row?.status, 'UNKNOWN');
    assert.equal(row?.lastError, 'STUCK_SENDING');
    now += 3_600_000;
    await service().runOnce();
    assert.equal(sms.sent.length, 1, 'never a second SMS');
    const [log] = logs.of('obdx.notify.unknown');
    assert.equal(log.reason, 'STUCK_SENDING');
  });

  it('a retry claimed and then interrupted is measured from the retry, not from the first claim', async () => {
    decisions = blocked();
    sms.failures = 1;
    await service().runOnce();
    now += 5 * 60_000; // long after the first claim
    const original = notifications.markSent.bind(notifications);
    notifications.markSent = async () => {
      throw new Error('SQLITE_BUSY');
    };
    await assert.rejects(service().runOnce());
    notifications.markSent = original;
    now += 1000;
    assert.equal((await service().runOnce()).stuck, 0, 'the retry claim refreshed the clock');
  });

  it('a definite failure, then an ambiguous one: UNKNOWN, no further retry', async () => {
    decisions = blocked();
    sms.failures = 1;
    sms.errors = [new SendError('TIMEOUT', 'UNKNOWN')];
    const s = service();
    assert.equal((await s.runOnce()).failed, 1);
    now += 1000;
    assert.equal((await s.runOnce()).unknown, 1);
    const row = notifications.rows.get('BLOCKED:K1#2');
    assert.deepEqual([row?.status, row?.attempts], ['UNKNOWN', 2]);
    now += 3_600_000;
    await s.runOnce();
    assert.equal(sms.calls, 2);
  });

  it('the compliance mail follows the same rule', async () => {
    decisions = [
      { CUSTOMER_NO: '99905903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'PENDING' },
    ];
    mailer.notifyPending = async () => {
      throw new Error('ETIMEDOUT');
    };
    const r = await service().runOnce();
    assert.deepEqual(r, { sent: 1, failed: 0, unknown: 1, stuck: 0 });
    assert.equal(notifications.rows.get('COMPLIANCE_PENDING:K1#2')?.status, 'UNKNOWN');
  });

  it('the texts are unchanged', () => {
    assert.deepEqual(DEFAULT_SMS_TEXTS, {
      UNDER_REVIEW: 'تم استلام طلبك ويتم الآن مراجعة بياناتك، وسنبلغك بالنتيجة.',
      BLOCKED: 'يوجد لديك نواقص في بيانات فتح الحساب، يرجى مراجعة الفرع.',
      ACCOUNT_OPENED: 'تم فتح حسابك لدى مصرف الاستثمار العربي الإسلامي بنجاح.',
    });
  });

  it('the log channel sends nothing and logs neither the number nor the text', async () => {
    await new LogOnlySmsSender().send('0919990001', 'secret text', 'BLOCKED');
    const [entry] = logs.of('obdx.sms.logged');
    assert.deepEqual(entry, {
      event: 'obdx.sms.logged',
      kind: 'BLOCKED',
      phoneDigits: 10,
      textLength: 11,
    });
  });
});

describe('obdx_notification repository (TypeORM on the migrations) behaves like the test fake', () => {
  const impls: {
    name: string;
    open(): Promise<{
      repo: INotificationRepository;
      accounts: TypeOrmObdxAccountRepository | InMemoryObdxAccounts;
      close(): Promise<void>;
    }>;
  }[] = [
    {
      name: 'TypeOrmNotificationRepository',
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
          repo: new TypeOrmNotificationRepository(ds),
          accounts: new TypeOrmObdxAccountRepository(ds),
          close: () => ds.destroy(),
        };
      },
    },
    {
      name: 'InMemoryNotifications',
      async open() {
        const accounts = new InMemoryObdxAccounts();
        return {
          repo: new InMemoryNotifications(() => [...accounts.rows.values()]),
          accounts,
          close: async () => undefined,
        };
      },
    },
  ];
  for (const impl of impls) {
    it(`${impl.name}: claim once, fail, retry, sent; accounts to announce`, async () => {
      const { repo, accounts, close } = await impl.open();
      try {
        const n = { kind: 'BLOCKED' as const, customerNo: 'C1', ref: 'K1#2', channel: 'log' };
        assert.equal(await repo.claimNew(n, new Date(0)), true);
        assert.equal(await repo.claimNew(n, new Date(0)), false);
        await repo.markFailed('BLOCKED:K1#2', 'X', new Date(5000));
        assert.equal((await repo.findRetryDue(new Date(4000), 10)).length, 0);
        const due = await repo.findRetryDue(new Date(5000), 10);
        assert.deepEqual(
          due.map((d) => [d.notificationKey, d.status, d.attempts, d.lastError]),
          [['BLOCKED:K1#2', 'FAILED', 1, 'X']],
        );
        assert.equal(await repo.claimRetry('BLOCKED:K1#2', new Date(4000)), false, 'not due');
        assert.equal(await repo.claimRetry('BLOCKED:K1#2', new Date(5000)), true);
        assert.equal(await repo.claimRetry('BLOCKED:K1#2', new Date(5000)), false, 'taken');
        await repo.markSent('BLOCKED:K1#2', new Date(6000));
        assert.equal((await repo.findRetryDue(new Date(9000), 10)).length, 0);
        assert.equal(await repo.claimNew(n, new Date(0)), false, 'sent: never again');

        await accounts.recordAuthorized(
          { branch: '001', account: 'A', customerNo: 'C2' },
          new Date('2026-12-14T10:00:00Z'),
        );
        await accounts.recordAuthorized(
          { branch: '001', account: 'OLD', customerNo: 'C3' },
          new Date('2026-12-01T10:00:00Z'),
        );
        let todo = await repo.findAccountsToAnnounce(new Date('2026-12-14T00:00:00Z'), 10);
        assert.deepEqual(todo, [{ accountKey: '001/A', customerNo: 'C2' }]);
        await repo.claimNew(
          { kind: 'ACCOUNT_OPENED', customerNo: 'C2', ref: '001/A', channel: 'log' },
          new Date(0),
        );
        todo = await repo.findAccountsToAnnounce(new Date('2026-12-14T00:00:00Z'), 10);
        assert.deepEqual(todo, []);
        const state = await repo.accountNadState('001/A');
        assert.deepEqual(
          [state?.nadStatus, state?.nadError, state?.authorizedAt.toISOString()],
          ['PENDING', null, '2026-12-14T10:00:00.000Z'],
        );
        assert.equal(await repo.accountNadState('001/NONE'), null);
      } finally {
        await close();
      }
    });

    it(`${impl.name}: unknown outcome and interrupted sends`, async () => {
      const { repo, close } = await impl.open();
      try {
        const t = (s: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, s));
        const a = { kind: 'BLOCKED' as const, customerNo: 'C1', ref: 'A#1', channel: 'log' };
        const b = { kind: 'BLOCKED' as const, customerNo: 'C2', ref: 'B#1', channel: 'log' };
        await repo.claimNew(a, t(0));
        await repo.claimNew(b, t(30));
        assert.equal(await repo.markUnknown('BLOCKED:A#1', 'TIMEOUT', t(1)), true);
        assert.equal(
          await repo.markUnknown('BLOCKED:A#1', 'again', t(2)),
          false,
          'only from SENDING',
        );
        assert.equal(await repo.markUnknown('BLOCKED:NONE', 'x', t(2)), false);
        assert.equal(await repo.claimNew(a, t(3)), false, 'unknown: never claimed again');
        assert.equal(await repo.claimRetry('BLOCKED:A#1', t(9999)), false, 'never retried');
        assert.deepEqual(await repo.findRetryDue(t(9999), 10), []);

        assert.deepEqual(await repo.findStuckSending(t(29), 10), [], 'B is younger');
        const stuck = await repo.findStuckSending(t(30), 10);
        assert.deepEqual(
          stuck.map((r) => [r.notificationKey, r.status, r.updatedAt.toISOString()]),
          [['BLOCKED:B#1', 'SENDING', t(30).toISOString()]],
        );
        assert.equal(await repo.markStuckUnknown('BLOCKED:B#1', t(29), t(60)), false, 'too young');
        assert.equal(await repo.markStuckUnknown('BLOCKED:B#1', t(30), t(60)), true);
        assert.equal(await repo.markStuckUnknown('BLOCKED:B#1', t(30), t(60)), false, 'once');
        assert.deepEqual(await repo.findStuckSending(t(9999), 10), []);

        // a row that was sent in the meantime is never turned to UNKNOWN
        const c = { kind: 'BLOCKED' as const, customerNo: 'C3', ref: 'C#1', channel: 'log' };
        await repo.claimNew(c, t(0));
        await repo.markSent('BLOCKED:C#1', t(5));
        assert.equal(await repo.markStuckUnknown('BLOCKED:C#1', t(9999), t(9999)), false);
      } finally {
        await close();
      }
    });
  }
});

describe('OBDX notification settings', () => {
  it('L-6: the stuck limit against the channel timeout', () => {
    assert.deepEqual(
      notifyTimingProblems(60_000, [{ channel: 'log' }]),
      [],
      'the log channel has none',
    );
    assert.deepEqual(
      notifyTimingProblems(900_000, [{ channel: 'gateway', timeoutMs: 30_000 }]),
      [],
    );
    assert.deepEqual(notifyTimingProblems(60_000, [{ channel: 'gateway', timeoutMs: 30_000 }]), []);
    assert.match(
      notifyTimingProblems(59_999, [{ channel: 'gateway', timeoutMs: 30_000 }])[0],
      /OBDX_NOTIFY_STUCK_MS must be at least twice the gateway channel timeout/,
    );
    assert.match(
      notifyTimingProblems(900_000, [{ channel: 'gateway' }])[0],
      /must declare its timeout/,
    );
    assert.equal(notifyTimingProblems(900_000, [{ channel: 'smtp', timeoutMs: 0 }]).length, 1);
  });

  it('stuck limit: 15 minutes by default, never under a minute', () => {
    assert.equal(loadConfiguration({}).obdxNotify.stuckAfterMs, 900_000);
    assert.equal(loadConfiguration({ OBDX_NOTIFY_STUCK_MS: '5' }).obdxNotify.stuckAfterMs, 60_000);
  });

  it('off by default; on needs the cut-off and the log channel', () => {
    const off = loadConfiguration({});
    assert.equal(off.obdxNotify.enabled, false);
    assert.equal(off.obdxNotify.channel, 'log');
    assert.equal(
      createObdxNotify(null, new InMemoryNotifications(), off.obdxNotify, T, 'FCATOP'),
      null,
    );
    const bad = loadConfiguration({
      OBDX_NOTIFY_ENABLED: 'true',
      OBDX_NOTIFY_CHANNEL: 'sms',
    }).obdxNotify;
    assert.equal(obdxNotifyConfigProblems(bad).length, 2);
    const db = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    assert.throws(
      () => createObdxNotify(db, new InMemoryNotifications(), bad, T, 'FCATOP'),
      ObdxNotifyConfigError,
    );
    const good = loadConfiguration({
      OBDX_NOTIFY_ENABLED: 'true',
      OBDX_NOTIFY_SINCE: '2026-12-15',
      OBDX_SMS_TEXT_BLOCKED: 'custom',
    }).obdxNotify;
    assert.deepEqual(obdxNotifyConfigProblems(good), []);
    assert.ok(
      createObdxNotify(db, new InMemoryNotifications(), good, T, 'FCATOP') instanceof
        ObdxNotifyService,
    );
    assert.equal(good.texts.BLOCKED, 'custom');
  });
});
