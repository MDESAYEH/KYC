import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import './support/logs';
import { ReferenceMappingType } from '../src/mapping/reference-mapping';
import { buildDataSourceOptions } from '../src/persistence/database.config';
import { TypeOrmDatabaseHealthCheck } from '../src/persistence/database-health';
import { ORACLE_SCHEMA_STATEMENTS } from '../src/persistence/oracle/1791000000000-OracleSchema';
import { renderOracleSchemaScript } from '../src/persistence/oracle/oracle-schema-script';
import { TypeOrmNotificationRepository } from '../src/persistence/typeorm-notification.repository';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { TypeOrmReferenceMappingRepository } from '../src/persistence/typeorm-reference-mapping.repository';
import { TypeOrmWebhookEventRepository } from '../src/persistence/typeorm-webhook-event.repository';
import { UnsupportedDatabaseError } from '../src/persistence/persistence.errors';
import { localSource } from '../src/tools/daily-report';
import { ORACLE_SKIP, openOracleTestDataSource } from './support/oracle-test-db';

const oracle = (over: Record<string, unknown> = {}) => ({
  type: 'oracle',
  sqlitePath: undefined,
  oracleUser: 'KYC_ADAPTER',
  oraclePassword: 'x',
  oracleConnectString: 'db:1521/KYC',
  oraclePoolMax: undefined,
  ...over,
});

describe('buildDataSourceOptions: production database', () => {
  it('DB_TYPE=oracle is accepted with NODE_ENV=production, with its own migrations and upper-case names', () => {
    const o = buildDataSourceOptions(oracle(), 'production') as unknown as Record<string, unknown>;
    assert.equal(o.type, 'oracle');
    assert.equal(o.username, 'KYC_ADAPTER');
    assert.equal(o.connectString, 'db:1521/KYC');
    assert.equal(o.synchronize, false);
    assert.equal(o.migrationsRun, false);
    assert.equal(o.migrationsTableName, 'KYC_MIGRATIONS');
    assert.deepEqual(o.extra, { poolMin: 1, poolMax: 5, poolIncrement: 1 });
  });

  it('DB_ORACLE_SCHEMA: each new session runs ALTER SESSION SET CURRENT_SCHEMA; only a plain identifier', async () => {
    const o = buildDataSourceOptions(
      oracle({ oracleSchema: 'kyc_owner' }),
      'production',
    ) as unknown as {
      extra: { sessionCallback: (c: unknown, t: string, cb: (e?: Error) => void) => void };
    };
    const sql: string[] = [];
    const conn = { execute: async (s: string) => void sql.push(s) };
    await new Promise<void>((resolve, reject) =>
      o.extra.sessionCallback(conn, '', (e) => (e ? reject(e) : resolve())),
    );
    assert.deepEqual(sql, ['ALTER SESSION SET CURRENT_SCHEMA = KYC_OWNER']);
    const failing = { execute: async () => Promise.reject(new Error('ORA-01435')) };
    const err = await new Promise<Error | undefined>((resolve) =>
      o.extra.sessionCallback(failing, '', resolve),
    );
    assert.match(String(err), /ORA-01435/);
    for (const bad of ['KYC OWNER', 'x;DROP TABLE y', '"KYC"', '1KYC']) {
      assert.throws(
        () => buildDataSourceOptions(oracle({ oracleSchema: bad }), 'production'),
        UnsupportedDatabaseError,
      );
    }
    const plain = buildDataSourceOptions(oracle(), 'production') as unknown as { extra: object };
    assert.equal('sessionCallback' in plain.extra, false, 'unset: nothing changes');
  });

  it('DB_TYPE=oracle without user, password or connect string is refused, naming what is missing', () => {
    assert.throws(
      () =>
        buildDataSourceOptions(
          oracle({ oraclePassword: undefined, oracleConnectString: '' }),
          'production',
        ),
      (e: unknown) =>
        e instanceof UnsupportedDatabaseError &&
        /DB_ORACLE_PASSWORD, DB_ORACLE_CONNECT_STRING/.test(e.message) &&
        !/KYC_ADAPTER/.test(e.message),
    );
  });

  it('SQLite stays refused in production, other engines are refused', () => {
    assert.throws(
      () =>
        buildDataSourceOptions(
          { ...oracle(), type: 'sqlite', sqlitePath: '/x.sqlite' },
          'production',
        ),
      UnsupportedDatabaseError,
    );
    assert.throws(
      () => buildDataSourceOptions(oracle({ type: 'postgres' }), 'production'),
      UnsupportedDatabaseError,
    );
  });

  it('deploy/oracle/kyc-adapter-schema.sql is exactly the Oracle migration (npm run schema:oracle)', () => {
    const file = readFileSync(join(process.cwd(), 'deploy/oracle/kyc-adapter-schema.sql'), 'utf8');
    assert.equal(file, renderOracleSchemaScript());
    for (const statement of ORACLE_SCHEMA_STATEMENTS) assert.ok(file.includes(statement));
  });
});

describe('Oracle: migrations, repositories, health and report', { skip: ORACLE_SKIP }, () => {
  let ds: DataSource;
  beforeEach(async () => {
    ds = await openOracleTestDataSource();
  });
  afterEach(() => ds.destroy());

  it('after the migration TypeORM sees no difference between the entities and the tables', async () => {
    const pending = await ds.driver.createSchemaBuilder().log();
    assert.deepEqual(
      pending.upQueries.map((q) => q.query),
      [],
    );
  });

  it('health ping answers true', async () => {
    assert.equal(await new TypeOrmDatabaseHealthCheck(ds).ping(), true);
  });

  it('reference mappings: boolean ACTIVE stored as 1/0 and read back, exact lookup', async () => {
    const repo = new TypeOrmReferenceMappingRepository(ds);
    await repo.upsert({
      mappingType: ReferenceMappingType.NATIONALITY,
      flexcubeValue: 'LY',
      reisValue: 'LBY',
    });
    await repo.upsert({
      mappingType: ReferenceMappingType.NATIONALITY,
      flexcubeValue: 'XX',
      reisValue: 'XXX',
      active: false,
    });
    assert.equal((await repo.findActive(ReferenceMappingType.NATIONALITY, 'LY'))?.reisValue, 'LBY');
    assert.equal(await repo.findActive(ReferenceMappingType.NATIONALITY, 'XX'), null);
    assert.equal(await repo.findActive(ReferenceMappingType.NATIONALITY, 'ly'), null);
    const off = await repo.find(ReferenceMappingType.NATIONALITY, 'XX');
    assert.equal(off?.active, false);
    const updated = await repo.upsert({
      mappingType: ReferenceMappingType.NATIONALITY,
      flexcubeValue: 'LY',
      reisValue: 'LIBYA',
    });
    assert.equal(updated.reisValue, 'LIBYA');
    assert.equal(updated.active, true);
  });

  it('OBDX accounts: one row per account even when recorded twice, NAD due list and outcome', async () => {
    const repo = new TypeOrmObdxAccountRepository(ds);
    const at = new Date('2027-01-05T08:00:00Z');
    await repo.recordAuthorized(
      { branch: '001', account: '0010000001', customerNo: '00005903' },
      at,
    );
    await repo.recordAuthorized(
      { branch: '001', account: '0010000001', customerNo: '00005903' },
      at,
    );
    const due = await repo.findNadDue(new Date('2027-01-05T09:00:00Z'), 10);
    assert.deepEqual(
      due.map((a) => [a.accountKey, a.nadStatus]),
      [['001/0010000001', 'PENDING']],
    );
    await repo.recordNad(
      '001/0010000001',
      {
        status: 'PENDING',
        attempts: 1,
        nextAt: new Date('2027-01-05T10:00:00Z'),
        error: 'timeout',
      },
      new Date('2027-01-05T09:00:00Z'),
    );
    assert.equal((await repo.findNadDue(new Date('2027-01-05T09:30:00Z'), 10)).length, 0);
    assert.equal((await repo.findNadDue(new Date('2027-01-05T10:00:00Z'), 10)).length, 1);
  });

  it('messages: claimed once, retry due, accounts to announce', async () => {
    const repo = new TypeOrmNotificationRepository(ds);
    const accounts = new TypeOrmObdxAccountRepository(ds);
    const n = {
      kind: 'UNDER_REVIEW' as const,
      customerNo: '00005903',
      ref: 'KYC1:1',
      channel: 'log',
    };
    const now = new Date('2027-01-05T08:00:00Z');
    assert.equal(await repo.claimNew(n, now), true);
    assert.equal(await repo.claimNew(n, now), false);
    await repo.markFailed('UNDER_REVIEW:KYC1:1', 'gateway down', new Date('2027-01-05T08:05:00Z'));
    assert.equal((await repo.findRetryDue(new Date('2027-01-05T08:04:00Z'), 10)).length, 0);
    assert.equal((await repo.findRetryDue(new Date('2027-01-05T08:05:00Z'), 10)).length, 1);
    assert.equal(
      await repo.claimRetry('UNDER_REVIEW:KYC1:1', new Date('2027-01-05T08:06:00Z')),
      true,
    );
    await repo.markSent('UNDER_REVIEW:KYC1:1', new Date('2027-01-05T08:06:01Z'));

    await accounts.recordAuthorized(
      { branch: '001', account: '0010000002', customerNo: '00005904' },
      now,
    );
    assert.deepEqual(await repo.findAccountsToAnnounce(new Date('2027-01-01T00:00:00Z'), 10), [
      { accountKey: '001/0010000002', customerNo: '00005904' },
    ]);
    await repo.claimNew(
      { kind: 'ACCOUNT_OPENED', customerNo: '00005904', ref: '001/0010000002', channel: 'log' },
      now,
    );
    assert.deepEqual(await repo.findAccountsToAnnounce(new Date('2027-01-01T00:00:00Z'), 10), []);
  });

  it('phases 1-4 on Oracle: held, stuck and review rows, known keys, VERIFY_PENDING due, the report lists', async () => {
    const repo = new TypeOrmNotificationRepository(ds);
    const accounts = new TypeOrmObdxAccountRepository(ds);
    const t0 = new Date('2027-01-06T08:00:00Z');
    // a message held (not sent) and one left SENDING by a crash
    assert.equal(
      await repo.hold(
        { kind: 'ACCOUNT_OPENED', customerNo: '00009901', ref: '001/0010009901', channel: 'log' },
        'NAD_PENDING',
        t0,
      ),
      true,
    );
    await repo.claimNew(
      { kind: 'UNDER_REVIEW', customerNo: '00009902', ref: 'KYC9:1', channel: 'log' },
      t0,
    );
    const stuck = await repo.findStuckSending(new Date('2027-01-06T09:00:00Z'), 10);
    assert.deepEqual(
      stuck.map((n) => n.notificationKey),
      ['UNDER_REVIEW:KYC9:1'],
    );
    assert.equal(
      await repo.markStuckUnknown('UNDER_REVIEW:KYC9:1', new Date('2027-01-06T09:00:00Z'), t0),
      true,
    );
    assert.equal(
      await repo.markStuckUnknown('UNDER_REVIEW:KYC9:1', new Date('2027-01-06T09:00:00Z'), t0),
      false,
    );

    // reconciliation review rows and known keys
    assert.equal(
      await accounts.recordForReview(
        { branch: '001', account: '0010009903', customerNo: '00009903' },
        'REVIEW_NOT_CLEAN',
        'NOT_CLEAN',
        t0,
      ),
      true,
    );
    assert.equal(
      await accounts.recordForReview(
        { branch: '001', account: '0010009903', customerNo: '00009903' },
        'REVIEW_MANUAL',
        'X',
        t0,
      ),
      false,
    );
    assert.deepEqual(
      [...(await accounts.knownKeys(['001/0010009903', '001/0010009999']))],
      ['001/0010009903'],
    );

    // NAD: VERIFY_PENDING is due like PENDING
    await accounts.recordAuthorized(
      { branch: '001', account: '0010009904', customerNo: '00009904' },
      t0,
    );
    await accounts.recordNad(
      '001/0010009904',
      { status: 'VERIFY_PENDING', attempts: 1, nextAt: null, error: 'X' },
      t0,
    );
    const due = await accounts.findNadDue(new Date('2027-01-06T09:00:00Z'), 10);
    assert.ok(
      due.some((a) => a.accountKey === '001/0010009904' && a.nadStatus === 'VERIFY_PENDING'),
    );

    const report = localSource(ds);
    assert.deepEqual(
      (await report.reconReview()).map((r) => [r.account_key, r.nad_status]),
      [['001/0010009903', 'REVIEW_NOT_CLEAN']],
    );
    assert.deepEqual(
      (await report.notificationProblems()).map((r) => [r.notification_key, r.status]),
      [['UNDER_REVIEW:KYC9:1', 'UNKNOWN']],
    );
    assert.deepEqual(
      (await report.heldMessages()).map((r) => [r.notification_key, r.reason]),
      [['ACCOUNT_OPENED:001/0010009901', 'NAD_PENDING']],
    );
    assert.ok((await report.nadProblems()).some((r) => r.nad_status === 'VERIFY_PENDING'));
  });

  it('webhook audit and the daily report read the same rows on Oracle', async () => {
    const repo = new TypeOrmWebhookEventRepository(ds);
    const started = await repo.start({
      receivedAt: new Date('2027-01-05T08:00:00Z'),
      systemId: '00005903',
      incomingStatus: 'CLEAN',
      incomingCustomerId: 349,
    });
    await repo.complete(started.eventId, { processingResult: 'UNKNOWN_CASE' });
    const rows = await localSource(ds).refusedWebhooks(new Date('2027-01-05T07:00:00Z'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].system_id, '00005903');
    assert.equal(rows[0].result, 'UNKNOWN_CASE');
    assert.equal(Number(rows[0].reis_customer), 349);
    assert.deepEqual(await localSource(ds).nadProblems(), []);
  });
});
