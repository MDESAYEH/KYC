import { KYC_ACCOUNT_COUNT_SQL } from '../flexcube/source/flexcube-kyc.queries';
import { CustomerTriggerSource, TriggerWork } from '../flexcube/source/customer-trigger.source';
import { FlexcubeKycSource } from '../flexcube/source/flexcube-kyc-source';
import { IFlexcubeReturningExecutor, SqlBinds, SqlRow } from '../flexcube/staging/flexcube-staging';
import { extractBindNames } from '../flexcube/staging/sql-binds';
import { StagingFlexcubeStatusUpdater } from '../flexcube/staging/staging-flexcube-status-updater';
import {
  StagingProcessStatus,
  StagingSubmissionRepository,
} from '../flexcube/staging/staging-submission.repository';
import { NadDataSource } from '../obdx-auth/nad-data.source';
import { ObdxReconSource } from '../obdx-auth/obdx-recon.source';
import { ObdxAccountSource } from '../obdx-auth/obdx-account.source';
import { ReisFinalStatus } from '../reis/reis-status';
import { failedSubmissionsSql, longPendingSql } from '../report/daily-report.queries';
import { NotifySource } from '../obdx-notify/notify.source';

/**
 * The exact SQL text of EVERY statement the integration layer can send to FLEXCUBE, collected by
 * running the real source / repository / updater code against a recording executor that never talks
 * to a database (synthetic arguments, no customer data). The `check:oracle-sql` tool hands each
 * statement to Oracle's parser only.
 */
export interface CatalogEntry {
  /** Which code path issues it (for the report). */
  name: string;
  sql: string;
  /** Bind names as the code sends them (upper-case, in order of first use). */
  bindNames: string[];
  kind: 'query' | 'execute';
}

class RecordingExecutor implements IFlexcubeReturningExecutor {
  entries: CatalogEntry[] = [];
  current = '';

  private add(sql: string, kind: CatalogEntry['kind']): void {
    if (this.entries.some((e) => e.sql === sql)) return;
    this.entries.push({
      name: this.current,
      sql,
      kind,
      bindNames: extractBindNames(sql).map((n) => n.toUpperCase()),
    });
  }

  async execute(sql: string, _binds: SqlBinds): Promise<{ rowsAffected: number }> {
    this.add(sql, 'execute');
    return { rowsAffected: 1 };
  }

  async executeReturning(
    sql: string,
    _binds: SqlBinds,
    outNames: readonly string[],
  ): Promise<{ rowsAffected: number; out: Record<string, (string | null)[]> }> {
    this.add(sql, 'execute');
    return {
      rowsAffected: 1,
      out: Object.fromEntries(outNames.map((n) => [n, ['2026-01-01 00:00:00']])),
    };
  }

  async query(sql: string, _binds: SqlBinds): Promise<SqlRow[]> {
    this.add(sql, 'query');
    if (sql.includes('ALL_TAB_COLUMNS')) return [{ N: 1 }];
    // detail SELECTs of load() need exactly one row; lists may be empty
    if (/FROM STTM_KYC_(RETAIL|CORPORATE) /.test(sql)) return [{}];
    return [];
  }
}

export interface CatalogOptions {
  stagingTable: string;
  inProgressStatus: string;
  keypersonTypeColumn: string;
  /** Include the OBDX account query (needs SELECT on STTM_CUST_ACCOUNT): OBDX_AUTH_ENABLED=true. */
  obdxAuth?: { makerId: string; branches?: string[] };
  /** Include the OBDX notification queries (OBDX_NOTIFY_ENABLED=true). */
  obdxNotify?: { makerId: string };
  /** Include the NAD data query (OBDX_NAD_ENABLED=true). */
  nad?: { nationalIdColumn: string; phoneColumn: string };
}

export async function collectSqlCatalog(opts: CatalogOptions): Promise<CatalogEntry[]> {
  const rec = new RecordingExecutor();
  const step = async (name: string, run: () => Promise<unknown>) => {
    rec.current = name;
    try {
      await run(); // synthetic data may fail mapping: the SQL issued before that is recorded
    } catch {
      /* ignored on purpose */
    }
  };
  const since = '2026-01-01T00:00:00';
  const key = { kycRefNo: 'CATALOG', seqNo: 1 };
  const msgId = '00000000-0000-4000-8000-000000000000';

  const source = new FlexcubeKycSource(rec, opts.keypersonTypeColumn);
  await step('source.refreshCorporateSupport', () => source.refreshCorporateSupport(0));
  await step('source.load individual', () => source.load({ ...key, customerType: 'INDIVIDUAL' }));
  await step('source.load corporate', () => source.load({ ...key, customerType: 'CORPORATE' }));
  // FLEXCUBE_KEYPERSON_IDENTITY = CIF: the account count read with each KYC (after the KYC itself, which the
  // recording executor cannot return, so it is recorded on its own)
  await step('source.load, account count', () =>
    rec.query(KYC_ACCOUNT_COUNT_SQL, { kycRefNo: key.kycRefNo }),
  );

  const trigger = new CustomerTriggerSource(rec, opts.stagingTable, since);
  const triggerNoCutOff = new CustomerTriggerSource(rec, opts.stagingTable);
  const work: TriggerWork = {
    customerNo: 'CATALOG',
    ...key,
    customerType: 'INDIVIDUAL',
    stagingRows: 0,
    higherRows: 0,
    retryCount: 0,
    picked: false,
    recheck: false,
  };
  await step('trigger.findReady, individuals only', () => trigger.findReady(1, false));
  await step('trigger.findReady', () => trigger.findReady(1, true));
  await step('trigger.findReady, no cut-off', () => triggerNoCutOff.findReady(1, true));
  await step('trigger.findRetryDue, individuals only', () => trigger.findRetryDue(1, false, 60));
  await step('trigger.findRetryDue', () => trigger.findRetryDue(1, true, 60));
  await step('trigger.findRecheckDue, individuals only', () =>
    trigger.findRecheckDue(1, false, 60),
  );
  await step('trigger.findRecheckDue', () => trigger.findRecheckDue(1, true, 60));
  await step('trigger.markPicked', () => trigger.markPicked(work));
  await step('trigger.markError', () => trigger.markError(work, true));
  await step('trigger.markScanTime', () => trigger.markScanTime(work));
  await step('trigger.revalueLinkedCompanies', () => trigger.revalueLinkedCompanies('CATALOG'));
  await step('trigger.findRevaluations, individuals only', () =>
    trigger.findRevaluations(1, false, 300),
  );
  await step('trigger.findRevaluations', () => trigger.findRevaluations(1, true, 300));

  const repo = new StagingSubmissionRepository(rec, opts.stagingTable, opts.inProgressStatus);
  /** A claim token as the claiming UPDATE returns it (the catalog only records the statements). */
  const claim = { key, at: '2026-01-01 00:00:00' };
  await step('staging.insertNew', () => repo.insertNew(key, msgId));
  await step('staging.claim', () => repo.claim(key));
  await step('staging.release', () => repo.release(claim));
  await step('staging.fail', () => repo.fail(claim, { error: 'ORA-00000' }));
  await step('staging.failNew', () =>
    repo.failNew(key, { error: 'ORA-00000' }, { retryCount: 5, reqDate: '2026-01-01 00:00:00' }, 5),
  );
  await step('staging.recoverStale', () => repo.recoverStale(5));
  await step('staging.alreadySent', () => repo.alreadySent(key));
  await step('staging.stillOpen', () => repo.stillOpen(key));
  await step('staging.markPendingAnswer', () => repo.markPendingAnswer(key));
  await step('staging.repairDuplicateResponse', () => repo.repairDuplicateResponse(key, {}));
  await step('staging.reclaimFailed', () => repo.reclaimFailed(key));
  await step('staging.lastAnsweredRequest', () => repo.lastAnsweredRequest(key));
  await step('staging.unclaimFailed', () => repo.unclaimFailed(claim));
  await step('staging.scheduleRetry', () =>
    repo.scheduleRetry(claim, { request: {}, response: {} }),
  );
  await step('staging.scheduleRetry (response only)', () =>
    repo.scheduleRetry(claim, { response: {} }),
  );
  await step('staging.complete', () =>
    repo.complete(claim, { status: StagingProcessStatus.SUCCESS, request: {}, response: {} }),
  );
  await step('staging.complete (PENDING)', () =>
    repo.complete(claim, {
      status: StagingProcessStatus.SUCCESS,
      request: {},
      response: {},
      finalStatus: 'PENDING',
    }),
  );
  await step('staging.complete (response only)', () =>
    repo.complete(claim, { status: StagingProcessStatus.ERROR, response: {} }),
  );

  const updater = new StagingFlexcubeStatusUpdater(rec, opts.stagingTable);
  await step('updater.finalStatus', () =>
    updater.updateStatus({
      kycRefNo: key.kycRefNo,
      customerNo: null,
      finalStatus: ReisFinalStatus.CUSTOMER,
      seqNo: key.seqNo,
      idempotencyKey: 'catalog',
    }),
  );
  await step('report.failedSubmissions', () =>
    rec.query(failedSubmissionsSql(opts.stagingTable), {}),
  );
  await step('report.longPending', () => rec.query(longPendingSql(opts.stagingTable), {}));
  if (opts.obdxAuth) {
    const obdx = new ObdxAccountSource(
      rec,
      opts.stagingTable,
      opts.obdxAuth.makerId,
      opts.obdxAuth.branches ?? [],
    );
    await step('obdx.findPending', () => obdx.findPending(1));
    // parsed even while the reconciliation is off, so its SQL is checked before it is turned on
    const recon = new ObdxReconSource(
      rec,
      opts.stagingTable,
      opts.obdxAuth.makerId,
      opts.obdxAuth.branches ?? [],
    );
    await step('obdx.recon.businessDates', () => recon.businessDates());
    await step('obdx.recon.page', () =>
      recon.page({
        branch: '001',
        windowStart: '2026-01-01',
        since: '2026-01-01T00:00:00',
        afterAccount: null,
        pageSize: 1,
      }),
    );
  }
  if (opts.obdxNotify) {
    const notify = new NotifySource(rec, opts.stagingTable, opts.obdxNotify.makerId);
    await step('notify.findDecisions', () => notify.findDecisions('2026-01-01T00:00:00', 1));
    await step('notify.phoneOf', () => notify.phoneOf('CATALOG'));
  }
  if (opts.nad) {
    const nad = new NadDataSource(rec, opts.nad.nationalIdColumn, opts.nad.phoneColumn);
    await step('nad.load', () => nad.load('001', 'CATALOG', 'CATALOG'));
  }
  return rec.entries;
}
