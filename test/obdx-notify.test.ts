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
  ObdxNotifyConfigError,
  obdxNotifyConfigProblems,
} from '../src/obdx-notify/obdx-notify.module';
import { ObdxNotifyService } from '../src/obdx-notify/obdx-notify.service';
import { customerPhoneSql, NotifySource, obdxDecisionsSql } from '../src/obdx-notify/notify.source';
import {
  DEFAULT_SMS_TEXTS,
  IComplianceMailer,
  ISmsSender,
  LogOnlySmsSender,
} from '../src/obdx-notify/senders';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { INotificationRepository, NotificationKind } from '../src/persistence/obdx-notification';
import { TypeOrmNotificationRepository } from '../src/persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

const T = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';
const SINCE = '2026-12-14T00:00:00';

describe('OBDX notification queries', () => {
  it('OBDX customers only, latest revision, PENDING / BLOCKED since the cut-off; binds only', () => {
    const sql = obdxDecisionsSql(T);
    assert.match(sql, /cu\.MAKER_ID = :makerId/);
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
          { CUSTOMER_NO: '00005903', KYC_REF_NO: 'K1 ', SEQ_NO: 2, REIS_FINAL_STATUS: 'PENDING' },
        ];
      },
    };
    const s = new NotifySource(db, T, 'FCATOP');
    assert.deepEqual(await s.findDecisions(SINCE, 10), [
      { customerNo: '00005903', kycRefNo: 'K1', seqNo: 2, finalStatus: 'PENDING' },
    ]);
    assert.deepEqual(seen[0], {
      makerId: 'FCATOP',
      pendingStatus: 'PENDING',
      blockedStatus: 'BLOCKED',
      sinceDate: SINCE,
      maxRows: 10,
    });
    assert.equal(await s.phoneOf('X'), null);
    phones = [{ MOBILE_TEL_NO: '911804922' }, { MOBILE_TEL_NO: '911804922' }];
    assert.equal(await s.phoneOf('X'), '911804922');
    phones = [{ MOBILE_TEL_NO: '911804922' }, { MOBILE_TEL_NO: '921111111' }];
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

class FakeSms implements ISmsSender {
  readonly channel = 'test';
  sent: { phone: string; text: string; kind: NotificationKind }[] = [];
  failures = 0;
  async send(phone: string, text: string, kind: NotificationKind) {
    if (this.failures > 0) {
      this.failures--;
      throw Object.assign(new Error('gateway down'), { name: 'GatewayError' });
    }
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
      { since: SINCE, batchSize: 50, maxAttempts: 2, retryDelayMs: 1000, texts: DEFAULT_SMS_TEXTS },
      () => now,
    );

  beforeEach(() => {
    logs.clear();
    decisions = [];
    phone = '911804922';
    sms = new FakeSms();
    mailer = new FakeMailer();
    accounts = new InMemoryObdxAccounts();
    notifications = new InMemoryNotifications(() => [...accounts.rows.values()]);
    now = Date.parse('2026-12-14T12:00:00Z');
  });

  it('PENDING: SMS under review + compliance mail, once; then BLOCKED: SMS missing documents, once', async () => {
    decisions = [
      { CUSTOMER_NO: '00005903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'PENDING' },
    ];
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 2, failed: 0 });
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 0 }, 'never twice');
    assert.deepEqual(sms.sent, [
      { phone: '0911804922', text: DEFAULT_SMS_TEXTS.UNDER_REVIEW, kind: 'UNDER_REVIEW' },
    ]);
    assert.deepEqual(mailer.mails, [{ customerNo: '00005903', kycRefNo: 'K1', seqNo: 2 }]);

    decisions = [
      { CUSTOMER_NO: '00005903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0 });
    assert.equal(sms.sent[1].kind, 'BLOCKED');
    assert.equal(sms.sent[1].text, DEFAULT_SMS_TEXTS.BLOCKED);
    await s.runOnce();
    assert.equal(sms.sent.length, 2);
    assert.ok(
      !logs.text().includes('0911804922') && !logs.text().includes('911804922'),
      'phone never logged',
    );
  });

  it('an authorized account: SMS account opened, once (NAD plays no part)', async () => {
    await accounts.recordAuthorized(
      { branch: '001', account: 'A1', customerNo: '00005904' },
      new Date(now),
    );
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0 });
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
    assert.deepEqual(await service().runOnce(), { sent: 0, failed: 0 });
  });

  it('a failed send is retried after the delay, then given up; no phone is a failure too', async () => {
    decisions = [
      { CUSTOMER_NO: '00005903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    sms.failures = 5;
    const s = service();
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 1 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'FAILED');
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 0 }, 'waits');
    now += 1000;
    assert.deepEqual(await s.runOnce(), { sent: 0, failed: 1 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'GAVE_UP');
    assert.equal(logs.of('obdx.notify.gaveUp')[0].error, 'GatewayError');

    phone = null;
    decisions = [
      { CUSTOMER_NO: '00005904', KYC_REF_NO: 'K2', SEQ_NO: 1, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    await s.runOnce();
    assert.equal(notifications.rows.get('BLOCKED:K2#1')?.lastError, 'NO_VALID_PHONE');
  });

  it('a retry that succeeds is SENT', async () => {
    decisions = [
      { CUSTOMER_NO: '00005903', KYC_REF_NO: 'K1', SEQ_NO: 2, REIS_FINAL_STATUS: 'BLOCKED' },
    ];
    sms.failures = 1;
    const s = service();
    await s.runOnce();
    now += 1000;
    assert.deepEqual(await s.runOnce(), { sent: 1, failed: 0 });
    assert.equal(notifications.rows.get('BLOCKED:K1#2')?.status, 'SENT');
  });

  it('the log channel sends nothing and logs neither the number nor the text', async () => {
    await new LogOnlySmsSender().send('0911804922', 'secret text', 'BLOCKED');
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
      } finally {
        await close();
      }
    });
  }
});

describe('OBDX notification settings', () => {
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
