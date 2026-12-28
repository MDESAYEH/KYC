import { FlexcubeCustomerRequest } from '../../src/flexcube/dto/flexcube-customer.request';
import {
  CustomerTriggerSource,
  TriggerWork,
} from '../../src/flexcube/source/customer-trigger.source';
import {
  FlexcubeKycSource,
  KycDetailsNotFoundError,
  KycToLoad,
} from '../../src/flexcube/source/flexcube-kyc-source';
import {
  IFlexcubeSqlExecutor,
  OWN_MSGID_PATTERN,
  SqlBinds,
  SqlRow,
} from '../../src/flexcube/staging/flexcube-staging';
import { assertValidBinds } from '../../src/flexcube/staging/sql-binds';
import {
  StagingKey,
  StagingClaim,
  StagingSnapshot,
  StagingSubmissionRepository,
} from '../../src/flexcube/staging/staging-submission.repository';

/** One STTM_KYC_REIS_PAYLOAD_CUSTOM row. */
export interface StagingRow {
  kycRefNo: string;
  seqNo: number;
  msgId: string;
  /** PROCESS_STATUS: N | W | S | E. */
  status: string;
  retryCount: number;
  /** REQUEST / RESPONSE columns (JSON text). */
  request: string | null;
  response: string | null;
  /** REIS_FINAL_STATUS. */
  finalStatus: string | null;
  /** RES_DATE, as an increasing counter (only its order matters). */
  resDate: number;
  /** REQ_DATE (set by a claim), in seconds of the fake clock; undefined when never claimed. */
  claimedAt?: number;
}

interface TriggerRow {
  customerNo: string;
  kycRefNo: string;
  /** READY_TO_SCAN: U | R | P | E. */
  readyToScan: string;
}

export interface PortCall {
  name: string;
  args: unknown[];
}

/** Returned by a fault to let the call run normally. */
export const PASS = Symbol('PASS');
type Fault = (...args: unknown[]) => unknown;

const OWN_MSGID = new RegExp(OWN_MSGID_PATTERN, 'i');
export const OWN_MSG_ID = '6f0c1c9e-2c4b-4c1e-9a53-0d2f7e1b5a10';

/** Text markers the staging SQL looks for in RESPONSE (pinned: the UAT1 table already holds them). */
const PENDING_ANSWER = '"status":"PENDING"';
const AWAITING_ANSWER = '"duplicate":"AWAITING_FINAL_STATUS"';
const DUPLICATE_ONLY = '{"duplicate":';
const RECHECK_TEXT = [
  '"stage":"VALIDATION"',
  '"error":"REIS_ONBOARDING_HTTP_ERROR"',
  '"duplicate":"PREVIOUS_ATTEMPT_FAILED"',
];

/**
 * The FLEXCUBE tables the poller touches, in memory: STTM_CUSTOMER (MOD_NO, first submission only), open
 * STTM_KYC_MASTER rows, the STTM_CUSTOMER_CUSTOM trigger table (READY_TO_SCAN, SCAN_TIME) and the staging table. The fakes below give the source / repository
 * methods the semantics of their SQL (see customer-trigger.source.ts and staging-submission.repository.ts).
 */
export class FakeFlexcube {
  readonly modNo = new Map<string, number>();
  readonly kycType = new Map<string, 'R' | 'C'>();
  readonly triggers = new Map<string, TriggerRow>();
  readonly staging = new Map<string, StagingRow>();
  /** STTM_CUSTOMER_CUSTOM.SCAN_TIME per CIF, as a clock tick. */
  readonly scanTimes = new Map<string, number>();
  /** STTM_KYC_CORP_KEYPERSONS: company KYC_REF_NO -> the KYC_IDs of its key persons. */
  readonly keypersons = new Map<string, string[]>();
  readonly calls: PortCall[] = [];
  private readonly faults = new Map<string, { fn: Fault; times: number }>();
  private clock = 0;
  /** SYSDATE of the fake database, in seconds (tests move it forward). */
  seconds = 0;

  now(): number {
    return this.seconds;
  }

  /** A CIF FCUBS created or modified and authorized: trigger U at revision `modNo`. */
  addCif(
    customerNo: string,
    kycRefNo: string,
    opts: { modNo?: number; type?: 'R' | 'C'; trigger?: string } = {},
  ): void {
    this.modNo.set(customerNo, opts.modNo ?? 1);
    this.kycType.set(kycRefNo, opts.type ?? 'R');
    this.triggers.set(customerNo, { customerNo, kycRefNo, readyToScan: opts.trigger ?? 'U' });
  }

  /** A staging row as an earlier pass left it (our own MSGID unless given). */
  addRow(row: Partial<StagingRow> & { kycRefNo: string; seqNo: number }): StagingRow {
    const full: StagingRow = {
      msgId: OWN_MSG_ID,
      status: 'N',
      retryCount: 0,
      request: null,
      response: null,
      finalStatus: null,
      resDate: this.tick(),
      ...row,
    };
    this.staging.set(this.keyOf(full), full);
    return full;
  }

  row(kycRefNo: string, seqNo: number): StagingRow | undefined {
    return this.staging.get(this.keyOf({ kycRefNo, seqNo }));
  }

  rowsOf(kycRefNo: string): StagingRow[] {
    return [...this.staging.values()].filter((r) => r.kycRefNo === kycRefNo);
  }

  trigger(customerNo: string): string | undefined {
    return this.triggers.get(customerNo)?.readyToScan;
  }

  triggerOfKyc(kycRefNo: string): TriggerRow | undefined {
    return [...this.triggers.values()].find((t) => t.kycRefNo === kycRefNo);
  }

  /** The next `times` calls of `name` run `fn` instead; `fn` may throw, return the result, or return PASS. */
  fault(name: string, fn: Fault, times = Number.POSITIVE_INFINITY): void {
    this.faults.set(name, { fn, times });
  }

  names(): string[] {
    return this.calls.map((c) => c.name);
  }

  async run<R>(name: string, args: unknown[], real: () => R): Promise<R> {
    this.calls.push({ name, args });
    const f = this.faults.get(name);
    if (f) {
      if (--f.times <= 0) this.faults.delete(name);
      const forced = await f.fn(...args);
      if (forced !== PASS) return forced as R;
    }
    return real();
  }

  tick(): number {
    return ++this.clock;
  }

  keyOf(key: StagingKey): string {
    return `${key.kycRefNo}#${key.seqNo}`;
  }
}

type TriggerPort = Pick<
  CustomerTriggerSource,
  | 'findReady'
  | 'findRevaluations'
  | 'findRetryDue'
  | 'findRecheckDue'
  | 'markPicked'
  | 'markError'
  | 'markScanTime'
  | 'revalueLinkedCompanies'
>;

/** CustomerTriggerSource over FakeFlexcube (delays are not modelled: every row is due). */
export class FakeTriggerSource implements TriggerPort {
  constructor(private readonly db: FakeFlexcube) {}

  findReady(maxRows: number, corporate: boolean): Promise<TriggerWork[]> {
    return this.db.run('trigger.findReady', [maxRows, corporate], () =>
      [...this.db.triggers.values()]
        .filter(
          (t) => t.readyToScan === 'U' && this.selectable(t.customerNo, t.kycRefNo, corporate),
        )
        .sort((a, b) => a.kycRefNo.localeCompare(b.kycRefNo))
        .slice(0, maxRows)
        .map((t) => {
          const rows = this.db.rowsOf(t.kycRefNo);
          // The KYC's highest staged SEQ_NO, else the CIF's MOD_NO (first submission).
          const seqNo =
            rows.length > 0
              ? Math.max(...rows.map((r) => r.seqNo))
              : (this.db.modNo.get(t.customerNo) as number);
          const same = rows.filter((r) => r.seqNo === seqNo);
          return {
            ...this.identity(t.customerNo, t.kycRefNo, seqNo),
            stagingRows: same.length,
            higherRows: 0,
            retryCount: Math.max(0, ...same.map((r) => r.retryCount)),
            picked: false,
            recheck: false,
          };
        }),
    );
  }

  findRevaluations(
    maxRows: number,
    corporate: boolean,
    minGapSeconds: number,
  ): Promise<TriggerWork[]> {
    return this.db.run('trigger.findRevaluations', [maxRows, corporate, minGapSeconds], () =>
      [...this.db.triggers.values()]
        .filter(
          (t) =>
            t.readyToScan === 'R' &&
            this.selectable(t.customerNo, t.kycRefNo, corporate) &&
            !this.db
              .rowsOf(t.kycRefNo)
              .some(
                (r) =>
                  r.status === 'W' ||
                  (r.claimedAt !== undefined && this.db.now() - r.claimedAt < minGapSeconds) ||
                  (r.status === 'S' &&
                    (r.finalStatus === 'PENDING' ||
                      (r.finalStatus === null && (r.response ?? '').includes(PENDING_ANSWER)))),
              ),
        )
        .sort((a, b) => a.kycRefNo.localeCompare(b.kycRefNo))
        .slice(0, maxRows)
        .map((t) => {
          const rows = this.db.rowsOf(t.kycRefNo);
          const max = Math.max(0, ...rows.map((r) => r.seqNo));
          const latest = rows.find((r) => r.seqNo === max);
          const open =
            latest !== undefined && latest.status === 'N' && OWN_MSGID.test(latest.msgId);
          const sent = rows
            .filter((r) => r.status === 'S' && r.request !== null)
            .sort((a, b) => b.seqNo - a.seqNo)[0];
          return {
            ...this.identity(t.customerNo, t.kycRefNo, open ? max : max + 1),
            stagingRows: open ? 1 : 0,
            higherRows: 0,
            retryCount: open ? latest.retryCount : 0,
            picked: false,
            recheck: false,
            revaluation: true,
            ...(!open && sent?.request != null ? { previousRequest: sent.request } : {}),
          };
        }),
    );
  }

  findRetryDue(maxRows: number, corporate: boolean, delaySeconds: number): Promise<TriggerWork[]> {
    return this.db.run('trigger.findRetryDue', [maxRows, corporate, delaySeconds], () =>
      this.dueRows(
        'P',
        corporate,
        (r) =>
          r.status === 'N' &&
          r.retryCount > 0 &&
          !this.db.rowsOf(r.kycRefNo).some((h) => h.seqNo > r.seqNo),
      )
        .slice(0, maxRows)
        .map(({ row, trigger }) => ({
          ...this.identity(trigger.customerNo, row.kycRefNo, row.seqNo),
          stagingRows: 1,
          higherRows: 0,
          retryCount: row.retryCount,
          stagingReqDate: row.claimedAt === undefined ? null : String(row.claimedAt),
          picked: true,
          recheck: false,
        })),
    );
  }

  findRecheckDue(
    maxRows: number,
    corporate: boolean,
    delaySeconds: number,
  ): Promise<TriggerWork[]> {
    return this.db.run('trigger.findRecheckDue', [maxRows, corporate, delaySeconds], () =>
      this.dueRows(
        'E',
        corporate,
        (r) =>
          (r.status === 'E' || r.status === 'N') &&
          !this.db.rowsOf(r.kycRefNo).some((h) => h.seqNo > r.seqNo) &&
          RECHECK_TEXT.some((m) => (r.response ?? '').includes(m)),
      )
        .slice(0, maxRows)
        .map(({ row, trigger }) => ({
          ...this.identity(trigger.customerNo, row.kycRefNo, row.seqNo),
          stagingRows: 1,
          higherRows: 0,
          retryCount: 0,
          picked: false,
          recheck: true,
          ...(row.request !== null ? { previousRequest: row.request } : {}),
        })),
    );
  }

  markPicked(work: TriggerWork): Promise<boolean> {
    return this.db.run('trigger.markPicked', [work], () =>
      this.move(work, [work.recheck ? 'E' : work.revaluation ? 'R' : 'U'], 'P'),
    );
  }

  markError(work: TriggerWork, picked: boolean): Promise<boolean> {
    return this.db.run('trigger.markError', [work, picked], () =>
      this.move(work, [picked ? 'P' : work.recheck ? 'E' : work.revaluation ? 'R' : 'U'], 'E'),
    );
  }

  revalueLinkedCompanies(kycRefNo: string): Promise<number> {
    return this.db.run('trigger.revalueLinkedCompanies', [kycRefNo], () => {
      let n = 0;
      for (const t of this.db.triggers.values()) {
        const persons = this.db.keypersons.get(t.kycRefNo) ?? [];
        if (t.readyToScan === 'P' && t.kycRefNo !== kycRefNo && persons.includes(kycRefNo)) {
          t.readyToScan = 'R';
          n++;
        }
      }
      return n;
    });
  }

  markScanTime(work: TriggerWork): Promise<boolean> {
    return this.db.run('trigger.markScanTime', [work], () => {
      const t = this.db.triggers.get(work.customerNo);
      if (!t || t.kycRefNo !== work.kycRefNo) return false;
      this.db.scanTimes.set(work.customerNo, this.db.tick());
      return true;
    });
  }

  private move(work: TriggerWork, from: string[], to: string): boolean {
    const t = this.db.triggers.get(work.customerNo);
    if (!t || t.kycRefNo !== work.kycRefNo || !from.includes(t.readyToScan)) {
      return false;
    }
    t.readyToScan = to;
    return true;
  }

  private selectable(customerNo: string, kycRefNo: string, corporate: boolean): boolean {
    const type = this.db.kycType.get(kycRefNo);
    return this.db.modNo.has(customerNo) && (type === 'R' || (type === 'C' && corporate === true));
  }

  private identity(customerNo: string, kycRefNo: string, seqNo: number) {
    return {
      customerNo,
      kycRefNo,
      seqNo,
      customerType:
        this.db.kycType.get(kycRefNo) === 'C' ? ('CORPORATE' as const) : ('INDIVIDUAL' as const),
    };
  }

  /** Our staging rows whose trigger is in `triggerState` and whose CIF is still at the row's revision. */
  private dueRows(
    triggerState: string,
    corporate: boolean,
    match: (r: StagingRow) => boolean,
  ): { row: StagingRow; trigger: TriggerRow }[] {
    const out: { row: StagingRow; trigger: TriggerRow }[] = [];
    for (const row of [...this.db.staging.values()].sort((a, b) => a.resDate - b.resDate)) {
      const trigger = this.db.triggerOfKyc(row.kycRefNo);
      if (
        trigger &&
        match(row) &&
        OWN_MSGID.test(row.msgId) &&
        trigger.readyToScan === triggerState &&
        this.selectable(trigger.customerNo, row.kycRefNo, corporate)
      ) {
        out.push({ row, trigger });
      }
    }
    return out;
  }
}

type StagingPort = Pick<
  StagingSubmissionRepository,
  | 'insertNew'
  | 'claim'
  | 'release'
  | 'reclaimFailed'
  | 'alreadySent'
  | 'stillOpen'
  | 'markPendingAnswer'
  | 'repairDuplicateResponse'
  | 'unclaimFailed'
  | 'scheduleRetry'
  | 'complete'
  | 'fail'
  | 'failNew'
  | 'recoverStale'
  | 'lastAnsweredRequest'
>;
type CompleteOutcome = Parameters<StagingSubmissionRepository['complete']>[1];

/**
 * StagingSubmissionRepository over FakeFlexcube (in-progress status W). Like the repository: a claim returns its
 * token (REQ_DATE = the fake SYSDATE, `db.seconds`), only when REQ_DATE is empty or older; every later write needs
 * the token (W and the same REQ_DATE). Nothing is remembered between calls.
 */
export class FakeStaging implements StagingPort {
  /** Added to what recoverStale reports. */
  staleRows = 0;
  /** Claims older than STALE_CLAIM_MINUTES (REQ_DATE age is not modelled: expireClaims marks them). */
  private readonly expired = new Set<string>();

  constructor(private readonly db: FakeFlexcube) {}

  /** The claim still holds its row: W and the REQ_DATE it wrote. */
  private holds(claim: StagingClaim): StagingRow | undefined {
    if (typeof claim?.at !== 'string' || claim.at === '') {
      throw new Error('Staging write without a claim token');
    }
    const row = this.db.row(claim.key.kycRefNo, claim.key.seqNo);
    return row?.status === 'W' && String(row.claimedAt) === claim.at ? row : undefined;
  }

  /** REQ_DATE = SYSDATE only when empty or older (a second claim in the same second waits). */
  private stamp(row: StagingRow, key: StagingKey): StagingClaim | null {
    const now = this.db.now();
    if (row.claimedAt !== undefined && row.claimedAt >= now) return null;
    row.claimedAt = now;
    return { key: { ...key }, at: String(now) };
  }

  /** The W rows of now are older than STALE_CLAIM_MINUTES: the next recoverStale hands back ours. */
  expireClaims(): void {
    for (const row of this.db.staging.values()) {
      if (row.status === 'W') this.expired.add(this.db.keyOf(row));
    }
  }

  insertNew(key: StagingKey, msgId: string): Promise<boolean> {
    return this.db.run('staging.insertNew', [key, msgId], () => {
      if (this.db.row(key.kycRefNo, key.seqNo)) return false;
      this.db.addRow({ ...key, msgId, status: 'N', retryCount: 0 });
      return true;
    });
  }

  claim(key: StagingKey): Promise<StagingClaim | null> {
    return this.db.run('staging.claim', [key], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      if (!row || row.status !== 'N') return null;
      const claim = this.stamp(row, key);
      if (claim) row.status = 'W';
      return claim;
    });
  }

  release(claim: StagingClaim): Promise<boolean> {
    return this.db.run('staging.release', [claim.key], () => {
      const row = this.holds(claim);
      if (!row) return false;
      row.status = 'N';
      return true;
    });
  }

  reclaimFailed(key: StagingKey): Promise<StagingClaim | null> {
    return this.db.run('staging.reclaimFailed', [key], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      if (
        !row ||
        !['E', 'N'].includes(row.status) ||
        !RECHECK_TEXT.some((m) => (row.response ?? '').includes(m))
      ) {
        return null;
      }
      const claim = this.stamp(row, key);
      if (!claim) return null;
      row.status = 'W';
      row.retryCount = 0;
      return claim;
    });
  }

  alreadySent(key: StagingKey): Promise<boolean> {
    return this.db.run(
      'staging.alreadySent',
      [key],
      () => this.db.row(key.kycRefNo, key.seqNo)?.status === 'S',
    );
  }

  stillOpen(key: StagingKey): Promise<boolean> {
    return this.db.run('staging.stillOpen', [key], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      return row?.status === 'N' || (row?.status === 'W' && OWN_MSGID.test(row.msgId));
    });
  }

  markPendingAnswer(key: StagingKey): Promise<boolean> {
    return this.db.run('staging.markPendingAnswer', [key], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      const answer = row?.response ?? '';
      if (
        !row ||
        row.status !== 'S' ||
        row.finalStatus !== null ||
        !(answer.includes(PENDING_ANSWER) || answer.includes(AWAITING_ANSWER))
      ) {
        return false;
      }
      row.finalStatus = 'PENDING';
      return true;
    });
  }

  repairDuplicateResponse(key: StagingKey, response: object): Promise<boolean> {
    return this.db.run('staging.repairDuplicateResponse', [key, response], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      if (!row || row.status !== 'S' || !(row.response ?? '').includes(DUPLICATE_ONLY)) {
        return false;
      }
      row.response = JSON.stringify(response);
      return true;
    });
  }

  unclaimFailed(claim: StagingClaim): Promise<boolean> {
    return this.db.run('staging.unclaimFailed', [claim.key], () => {
      const row = this.holds(claim);
      if (!row) return false;
      row.status = 'E';
      row.resDate = this.db.tick();
      return true;
    });
  }

  scheduleRetry(
    claim: StagingClaim,
    attempt: { request?: object; response: object },
  ): Promise<void> {
    return this.db.run('staging.scheduleRetry', [claim.key, attempt], () =>
      this.finish(claim, 'N', attempt, true),
    );
  }

  complete(claim: StagingClaim, outcome: CompleteOutcome): Promise<void> {
    return this.db.run('staging.complete', [claim.key, outcome], () =>
      this.finish(claim, outcome.status, outcome, outcome.status === 'E'),
    );
  }

  fail(claim: StagingClaim, response: object): Promise<boolean> {
    return this.db.run('staging.fail', [claim.key, response], () => {
      const row = this.holds(claim);
      if (!row) return false;
      row.status = 'E';
      row.response = JSON.stringify(response);
      row.resDate = this.db.tick();
      return true;
    });
  }

  failNew(
    key: StagingKey,
    response: object,
    seen: StagingSnapshot,
    maxAttempts: number,
  ): Promise<boolean> {
    return this.db.run('staging.failNew', [key, response, seen, maxAttempts], () => {
      const row = this.db.row(key.kycRefNo, key.seqNo);
      const reqDate = row?.claimedAt === undefined ? null : String(row.claimedAt);
      if (
        !row ||
        row.status !== 'N' ||
        row.retryCount !== seen.retryCount ||
        row.retryCount < maxAttempts ||
        reqDate !== seen.reqDate
      ) {
        return false;
      }
      row.status = 'E';
      row.response = JSON.stringify(response);
      row.resDate = this.db.tick();
      return true;
    });
  }

  lastAnsweredRequest(key: StagingKey): Promise<string | undefined> {
    return this.db.run('staging.lastAnsweredRequest', [key], () => {
      const answered = this.db
        .rowsOf(key.kycRefNo)
        .filter((r) => r.status === 'S' && r.request !== null && r.seqNo < key.seqNo)
        .sort((a, b) => b.seqNo - a.seqNo);
      return answered[0]?.request ?? undefined;
    });
  }

  /**
   * Our expired W rows -> N, counted as an attempt (REQ_DATE kept, like the repository). It opens every pass: the
   * fake SYSDATE moves on one second here, as passes are at least one poll interval apart.
   */
  recoverStale(minutes: number): Promise<number> {
    return this.db.run('staging.recoverStale', [minutes], () => {
      this.db.seconds += 1;
      let recovered = 0;
      for (const key of this.expired) {
        const row = this.db.staging.get(key);
        if (row?.status === 'W' && OWN_MSGID.test(row.msgId)) {
          row.status = 'N';
          row.retryCount += 1;
          row.resDate = this.db.tick();
          recovered++;
        }
      }
      this.expired.clear();
      return this.staleRows + recovered;
    });
  }

  private finish(
    claim: StagingClaim,
    target: string,
    data: { request?: object; response?: object; finalStatus?: string },
    countAttempt: boolean,
  ): void {
    const row = this.holds(claim);
    if (!row) throw new Error('Staging row is not in progress (or no longer ours)');
    row.status = target;
    if (data.request !== undefined) row.request = JSON.stringify(data.request);
    if (data.response !== undefined) row.response = JSON.stringify(data.response);
    if (data.finalStatus !== undefined) row.finalStatus = row.finalStatus ?? data.finalStatus;
    row.retryCount += countAttempt ? 1 : 0;
    row.resDate = this.db.tick();
  }
}

/** FlexcubeKycSource over in-memory KYC details (a missing KYC raises the real KycDetailsNotFoundError). */
export class FakeKycSource implements Pick<FlexcubeKycSource, 'refreshCorporateSupport' | 'load'> {
  corporate = false;
  readonly details = new Map<string, FlexcubeCustomerRequest | Error>();

  constructor(private readonly db: FakeFlexcube) {}

  refreshCorporateSupport(nowMs?: number): Promise<boolean> {
    return this.db.run('details.refreshCorporateSupport', [nowMs], () => this.corporate);
  }

  load(kyc: KycToLoad): Promise<FlexcubeCustomerRequest> {
    return this.db.run('details.load', [kyc], () => {
      const found = this.details.get(kyc.kycRefNo);
      if (found === undefined) throw new KycDetailsNotFoundError(kyc.kycRefNo);
      if (found instanceof Error) throw found;
      return structuredClone(found);
    });
  }
}

/**
 * IFlexcubeSqlExecutor for the real StagingFlexcubeStatusUpdater: applies its single UPDATE of REIS_FINAL_STATUS
 * to the fake staging table (only when empty, PENDING or already the same word).
 */
export class FinalStatusSqlExecutor implements IFlexcubeSqlExecutor {
  constructor(private readonly db: FakeFlexcube) {}

  async execute(sql: string, binds: SqlBinds): Promise<{ rowsAffected: number }> {
    assertValidBinds(sql, binds);
    if (!/SET REIS_FINAL_STATUS = :finalStatus WHERE/.test(sql)) {
      throw new Error('FinalStatusSqlExecutor: unexpected statement');
    }
    this.db.calls.push({ name: 'updater.finalStatus', args: [binds] });
    const row = this.db.row(String(binds.kycRefNo), Number(binds.seqNo));
    const allowed =
      row !== undefined &&
      (row.finalStatus === null ||
        row.finalStatus === binds.finalStatus ||
        row.finalStatus === binds.pendingStatus);
    if (row && allowed) row.finalStatus = String(binds.finalStatus);
    return { rowsAffected: allowed ? 1 : 0 };
  }

  async query(): Promise<SqlRow[]> {
    throw new Error('FinalStatusSqlExecutor: no SELECT expected');
  }
}
