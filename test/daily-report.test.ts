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
              CUSTOMER_NO: '00005863',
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
            CUSTOMER_NO: '00005827',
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
    assert.equal(sections.length, 5);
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
      /\| 00005827 \| K2 \| 1 \| {2}\| DATA \| Invalid value for FIRST_NAME \/ x \|/,
    );
    assert.match(text, /\| 00005863 \| K1 \| 2 \| 2026-12-08 08:59:33 \| 167 \|/);
    assert.match(
      text,
      /OBDX accounts of CLEAN customers still unauthorized: NOT READ \(ORA-00942\)/,
    );
    assert.match(text, /## NAD registrations failing or given up \(0\)\n\nNone\./);
  });

  it('without OBDX authorization the account section is left out', async () => {
    const flexcube = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    const local = { refusedWebhooks: async () => [], nadProblems: async () => [] };
    const sections = await buildDailyReport(
      flexcube,
      local,
      { stagingTable: T, pendingHours: 24, windowHours: 24, maxRows: 50, now: NOW },
      () => 'ERR',
    );
    assert.deepEqual(
      sections.map((s) => s.title.split(' ')[0]),
      ['Submissions', 'Waiting', 'Webhooks', 'NAD'],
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
        `INSERT INTO obdx_account (account_key, branch, account, customer_no, authorized_at, nad_status, nad_attempts) VALUES ('001/A', '001', 'A', 'C1', '2026-12-14', 'GAVE_UP', 5), ('001/B', '001', 'B', 'C2', '2026-12-14', 'ENROLLED', 1), ('001/C', '001', 'C', 'C3', '2026-12-14', 'PENDING', 0)`,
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
    } finally {
      await ds.destroy();
    }
  });
});
