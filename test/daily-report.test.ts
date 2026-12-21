import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DataSource } from 'typeorm';
import { SqlBinds, SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { extractBindNames, ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { buildDailyReport, formatDailyReport } from '../src/report/daily-report';
import { failedSubmissionsSql, longPendingSql } from '../src/report/daily-report.queries';
import { localSource } from '../src/tools/daily-report';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

const T = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';
const NOW = new Date('2026-12-15T07:00:00Z');

describe('daily report', () => {
  it('queries: binds only, latest revision, no reserved words, in the SQL catalog', async () => {
    for (const sql of [failedSubmissionsSql(T), longPendingSql(T)]) {
      const binds = extractBindNames(sql).map((b) => b.toUpperCase());
      assert.deepEqual(
        binds.filter((b) => ORACLE_RESERVED_WORDS.has(b)),
        [],
      );
      assert.match(sql, /SELECT MAX\(x\.SEQ_NO\)/);
    }
    assert.throws(() => failedSubmissionsSql('X; DROP'));
    const names = (
      await collectSqlCatalog({ stagingTable: T, inProgressStatus: 'W', keypersonTypeColumn: 'K' })
    ).map((e) => e.name);
    assert.ok(names.includes('report.failedSubmissions'));
    assert.ok(names.includes('report.longPending'));
  });

  it('builds every section, reports a section it cannot read, formats markdown', async () => {
    const calls: SqlBinds[] = [];
    const flexcube = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (sql: string, binds: SqlBinds): Promise<SqlRow[]> => {
        calls.push(binds);
        if (sql.includes('HOURS_WAITING')) {
          return [
            {
              CUSTOMER_NO: '99905863',
              KYC_REF_NO: 'K1',
              SEQ_NO: 2,
              RES_DATE: new Date('2026-12-08T08:59:33Z'),
              HOURS_WAITING: 167,
            },
          ];
        }
        if (sql.includes('STTB_RECORD_LOG'))
          throw new Error('ORA-00942: table or view does not exist');
        return [
          {
            CUSTOMER_NO: '99905827',
            KYC_REF_NO: 'K2',
            SEQ_NO: 1,
            RES_DATE: null,
            KIND: 'DATA',
            REASON: 'Invalid value for FIRST_NAME | x',
          },
        ];
      },
    };
    const local = {
      refusedWebhooks: async (since: Date) => {
        assert.equal(since.toISOString(), '2026-12-14T07:00:00.000Z');
        return [
          {
            received_at: '2026-12-14 10:50:42',
            reis_customer: 209,
            system_id: null,
            status: 'CUSTOMER',
            result: 'INVALID',
            detail: 'INVALID_PAYLOAD:systemId',
          },
        ];
      },
      nadProblems: async () => [],
      reconReview: async () => [],
      notificationProblems: async () => [],
      heldMessages: async () => [],
    };
    const sections = await buildDailyReport(
      flexcube,
      local,
      {
        stagingTable: T,
        pendingHours: 24,
        windowHours: 24,
        obdxMakerId: 'FCATOP',
        maxRows: 50,
        now: NOW,
      },
      (e) => (e instanceof Error ? (e.message.match(/ORA-\d+/)?.[0] ?? 'ERR') : 'ERR'),
    );
    assert.equal(sections.length, 8);
    assert.deepEqual(calls[0], {
      validationMarker: '"stage":"VALIDATION"',
      dataKind: 'DATA',
      otherKind: 'OTHER',
      errorStatus: 'E',
      maxRows: 50,
    });
    assert.deepEqual(calls[1], { pendingStatus: 'PENDING', hours: 24, maxRows: 50 });
    const obdx = sections[3];
    assert.equal(obdx.error, 'ORA-00942');

    const text = formatDailyReport(sections, NOW);
    assert.match(text, /# KYC adapter - daily report \(2026-12-15 07:00:00 UTC\)/);
    assert.match(
      text,
      /\| 99905827 \| K2 \| 1 \| {2}\| DATA \| Invalid value for FIRST_NAME \/ x \|/,
    );
    assert.match(text, /\| 99905863 \| K1 \| 2 \| 2026-12-08 08:59:33 \| 167 \|/);
    assert.match(
      text,
      /OBDX accounts of CLEAN customers still unauthorized: NOT READ \(ORA-00942\)/,
    );
    assert.match(text, /## NAD registrations failing or given up \(0\)\n\nNone\./);
  });

  it('without OBDX authorization the account section is left out', async () => {
    const flexcube = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    const local = {
      refusedWebhooks: async () => [],
      nadProblems: async () => [],
      reconReview: async () => [],
      notificationProblems: async () => [],
      heldMessages: async () => [],
    };
    const sections = await buildDailyReport(
      flexcube,
      local,
      { stagingTable: T, pendingHours: 24, windowHours: 24, maxRows: 50, now: NOW },
      () => 'ERR',
    );
    assert.deepEqual(
      sections.map((s) => s.title.split(' ')[0]),
      ['Submissions', 'Waiting', 'Webhooks', 'NAD', 'Accounts', 'Messages', 'Messages'],
    );
  });

  it('reconciliation scan section: INCOMPLETE first, then the accounts never recorded', async () => {
    const flexcube = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    const sections = await buildDailyReport(
      flexcube,
      {
        refusedWebhooks: async () => [],
        nadProblems: async () => [],
        reconReview: async () => [],
        notificationProblems: async () => [],
        heldMessages: async () => [],
      },
      {
        stagingTable: T,
        pendingHours: 24,
        windowHours: 24,
        maxRows: 50,
        now: NOW,
        reconScan: async () => ({
          complete: false,
          incomplete: ['004:NO_BUSINESS_DATE', '001:READ_FAILED:ORA-03113'],
          items: [
            {
              candidate: { branch: '001', account: 'A1', customerNo: 'C1' },
              decision: 'UNDETERMINED',
              reason: 'GO_LIVE_DAY',
            },
          ],
        }),
      },
      () => 'ERR',
    );
    const scan = sections.find((s) => s.title.startsWith('Reconciliation scan'));
    assert.deepEqual(
      scan?.rows.map((r) => [r.branch, r.decision, r.reason]),
      [
        ['004', 'INCOMPLETE', 'NO_BUSINESS_DATE'],
        ['001', 'INCOMPLETE', 'READ_FAILED:ORA-03113'],
        ['001', 'UNDETERMINED', 'GO_LIVE_DAY'],
      ],
    );
    const failing = await buildDailyReport(
      flexcube,
      {
        refusedWebhooks: async () => [],
        nadProblems: async () => [],
        reconReview: async () => [],
        notificationProblems: async () => [],
        heldMessages: async () => [],
      },
      {
        stagingTable: T,
        pendingHours: 24,
        windowHours: 24,
        maxRows: 50,
        now: NOW,
        reconScan: async () => {
          throw new Error('ORA-00942');
        },
      },
      () => 'ORA-00942',
    );
    assert.equal(
      failing.find((s) => s.title.startsWith('Reconciliation scan'))?.error,
      'ORA-00942',
    );
  });

  it('local queries run on the migrated schema', async () => {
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
    try {
      await ds.query(
        `INSERT INTO webhook_event (event_id, received_at, processing_result) VALUES ('e1', '2026-12-14 10:50:42.540', 'INVALID'), ('e2', '2026-12-14 10:50:47.000', 'APPLIED'), ('e3', '2026-12-01 10:00:00.000', 'INVALID')`,
      );
      await ds.query(
        `INSERT INTO obdx_account (account_key, branch, account, customer_no, authorized_at, nad_status, nad_attempts) VALUES ('001/A', '001', 'A', 'C1', '2026-12-14', 'GAVE_UP', 5), ('001/B', '001', 'B', 'C2', '2026-12-14', 'ENROLLED', 1), ('001/C', '001', 'C', 'C3', '2026-12-14', 'PENDING', 0), ('001/D', '001', 'D', 'C4', '2026-12-14', 'REVIEW_MANUAL', 0), ('001/E', '001', 'E', 'C5', '2026-12-14', 'REVIEW_NOT_CLEAN', 0)`,
      );
      const local = localSource(ds);
      const hooks = await local.refusedWebhooks(new Date('2026-12-14T00:00:00Z'));
      assert.deepEqual(
        hooks.map((h) => h.result),
        ['INVALID'],
      );
      const nad = await local.nadProblems();
      assert.deepEqual(
        nad.map((n) => n.account_key),
        ['001/A'],
      );
      assert.deepEqual(
        (await local.reconReview()).map((n) => n.account_key),
        ['001/E', '001/D'],
        'the alert first',
      );
      await ds.query(
        `INSERT INTO obdx_notification (notification_key, kind, customer_no, ref, channel, status, attempts) VALUES ('BLOCKED:K1#1', 'BLOCKED', 'C1', 'K1#1', 'log', 'GAVE_UP', 3), ('BLOCKED:K2#1', 'BLOCKED', 'C2', 'K2#1', 'log', 'SENT', 1), ('BLOCKED:K3#1', 'BLOCKED', 'C3', 'K3#1', 'log', 'UNKNOWN', 1)`,
      );
      assert.deepEqual(
        (await local.notificationProblems()).map((n) => n.notification_key),
        ['BLOCKED:K3#1', 'BLOCKED:K1#1'],
        'unknown first',
      );
      await ds.query(
        `INSERT INTO obdx_notification (notification_key, kind, customer_no, ref, channel, status, attempts, last_error) VALUES ('ACCOUNT_OPENED:001/D', 'ACCOUNT_OPENED', 'C4', '001/D', 'reconciliation', 'HELD', 0, 'RECON:REVIEW_MANUAL')`,
      );
      assert.deepEqual(await local.heldMessages(), [
        {
          notification_key: 'ACCOUNT_OPENED:001/D',
          customer_no: 'C4',
          reason: 'RECON:REVIEW_MANUAL',
          nad_status: 'REVIEW_MANUAL',
          nad_error: null,
          updated_at: (
            await ds.query(`SELECT updated_at FROM obdx_notification WHERE status = 'HELD'`)
          )[0].updated_at,
        },
      ]);
    } finally {
      await ds.destroy();
    }
  });
});
