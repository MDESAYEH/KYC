import {
  assertSafeTableName,
  IFlexcubeSqlExecutor,
  OWN_MSGID_PATTERN,
  SqlRow,
} from '../staging/flexcube-staging';
import { RECHECK_MARKER_BINDS, recheckMarkerCondition } from '../staging/staging-response-markers';
import { StagingProcessStatus } from '../staging/staging-submission.repository';
import { normalizeSyncStartDate } from './flexcube-kyc-source';

/**
 * Trigger table agreed with Finexta (Abhilash, 18-19/11/2026 and 01/12/2026): STTM_CUSTOMER_CUSTOM (CUSTOMER_NO,
 * KYC_REF_NO, READY_TO_SCAN, KYC_CREATION_TIME, SCAN_TIME). The API writes READY_TO_SCAN (P / E), SCAN_TIME and an
 * empty KYC_CREATION_TIME (from STTM_KYC_MASTER.MAKER_DT_STAMP).
 *  - U: FCUBS, after a CIF is created or modified and authorized. Sends the KYC once: the first submission. A KYC
 *    already submitted is not sent again on U (a CIF change such as the mobile number is not sent to REIS).
 *  - R: FCUBS, after an authorized change of a field sent to REIS (revaluation). Always a new submission.
 *  - P: the API picked the row (sent, or being retried). E: processing failed.
 * The staging SEQ_NO is ours: the first submission takes STTM_CUSTOMER.MOD_NO (as before 02/12/2026), each
 * revaluation the KYC's highest SEQ_NO + 1. It is no longer tied to MOD_NO after the first submission.
 */
export const TRIGGER_READY = 'U';
export const TRIGGER_REVALUE = 'R';
export const TRIGGER_PICKED = 'P';
export const TRIGGER_ERROR = 'E';

export const customerTriggerTable = 'STTM_CUSTOMER_CUSTOM';

/** One CIF revision to send (new, or again after a failed attempt). */
export interface TriggerWork {
  /** The CIF, exactly as the trigger row holds it (a string: leading zeros are kept). */
  customerNo: string;
  kycRefNo: string;
  /** Staging SEQ_NO of this submission (first one = STTM_CUSTOMER.MOD_NO, revaluation = highest + 1). */
  seqNo: number;
  customerType: 'INDIVIDUAL' | 'CORPORATE';
  /** Staging rows of this revision (0 = not staged yet). */
  stagingRows: number;
  /**
   * Rows of the KYC with a HIGHER SEQ_NO (written before the trigger flow). FLEXCUBE's account check reads the
   * highest SEQ_NO, so such a customer must not be sent.
   */
  higherRows: number;
  /** Failed attempts already counted on the staging row. */
  retryCount: number;
  /**
   * Retry pass only: the staging row's REQ_DATE as read ('YYYY-MM-DD HH24:MI:SS', null when empty). A row refused at
   * its attempt limit is failed only while it is still exactly as read (failNew).
   */
  stagingReqDate?: string | null;
  /** The trigger is already P (a retry): it is not picked again. */
  picked: boolean;
  /**
   * A revision that failed validation (never sent) is checked again: the data may have been corrected in FLEXCUBE
   * without a new CIF revision. Its trigger is E and its staging row E (N when an earlier recheck's claim was
   * handed back by recoverStale).
   */
  recheck: boolean;
  /** Trigger R: a new submission of a KYC already sent (revaluation). */
  revaluation?: boolean;
  /**
   * For a recheck after a REIS rejection: the REQUEST that was refused (sent again only if the data changed). For a
   * revaluation: the latest REQUEST sent (an R whose data did not change is not sent).
   */
  previousRequest?: string;
}

/** The trigger letter a work item is picked from. */
const startingTrigger = (work: TriggerWork): string =>
  work.recheck ? TRIGGER_ERROR : work.revaluation ? TRIGGER_REVALUE : TRIGGER_READY;

const types = (corporate: boolean) => (corporate ? "('R', 'C')" : "('R')");

/**
 * U rows with the open KYC master row (created since the cut-off, when one is set). The submission is the KYC's
 * highest staged SEQ_NO when one exists (already sent, failed or in progress: never a new one), else the CIF's
 * MOD_NO (first submission).
 */
export const readyCustomersSql = (
  stagingTable: string,
  corporate: boolean,
  cutOff: boolean,
): string =>
  `SELECT x.CUSTOMER_NO, x.KYC_REF_NO, x.SEQ_NO, x.KYC_CUST_TYPE,
          (SELECT COUNT(*) FROM ${stagingTable} s
            WHERE s.KYC_REF_NO = x.KYC_REF_NO AND s.SEQ_NO = x.SEQ_NO) AS STAGING_ROWS,
          (SELECT NVL(MAX(s.RETRY_COUNT), 0) FROM ${stagingTable} s
            WHERE s.KYC_REF_NO = x.KYC_REF_NO AND s.SEQ_NO = x.SEQ_NO) AS RETRY_COUNT
     FROM (SELECT t.CUSTOMER_NO, t.KYC_REF_NO, m.KYC_CUST_TYPE,
                  NVL((SELECT MAX(s.SEQ_NO) FROM ${stagingTable} s WHERE s.KYC_REF_NO = t.KYC_REF_NO),
                      c.MOD_NO) AS SEQ_NO
     FROM ${customerTriggerTable} t
     JOIN STTM_CUSTOMER c ON c.CUSTOMER_NO = t.CUSTOMER_NO
     JOIN STTM_KYC_MASTER m ON m.KYC_REF_NO = t.KYC_REF_NO
    WHERE t.READY_TO_SCAN = :readyStatus
      AND m.RECORD_STAT = 'O'
      AND m.KYC_CUST_TYPE IN ${types(corporate)}
      ${cutOff ? `AND m.MAKER_DT_STAMP >= TO_DATE(:since, 'YYYY-MM-DD"T"HH24:MI:SS')` : ''}) x
    ORDER BY x.KYC_REF_NO
    FETCH FIRST :maxRows ROWS ONLY`;

/**
 * R rows (revaluation) of an open KYC master row, once the KYC's previous submission is closed: no row in progress
 * (claimed), no answer still waiting for the REIS decision (PENDING), and no submission claimed within the minimum
 * gap (a trigger that comes back to R at once never floods REIS). The submission is the highest SEQ_NO + 1, or the
 * highest one when it is our N row (a revaluation whose claim was handed back before the trigger was picked).
 * LAST_REQUEST is the latest request REIS answered (S): an R whose data did not change since is not sent again. A
 * request that failed (refused, or attempts given up) does not count: an R sends it again.
 */
export const readyRevaluationsSql = (stagingTable: string, corporate: boolean): string =>
  `SELECT t.CUSTOMER_NO, t.KYC_REF_NO, m.KYC_CUST_TYPE,
          NVL((SELECT MAX(s.SEQ_NO) FROM ${stagingTable} s WHERE s.KYC_REF_NO = t.KYC_REF_NO), 0) AS MAX_SEQ_NO,
          (SELECT COUNT(*) FROM ${stagingTable} s
            WHERE s.KYC_REF_NO = t.KYC_REF_NO AND s.PROCESS_STATUS = :newStatus
              AND REGEXP_LIKE(s.MSGID, '${OWN_MSGID_PATTERN}', 'i')
              AND NOT EXISTS (SELECT 1 FROM ${stagingTable} h
                               WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO)) AS OPEN_ROWS,
          (SELECT NVL(MAX(s.RETRY_COUNT), 0) FROM ${stagingTable} s
            WHERE s.KYC_REF_NO = t.KYC_REF_NO AND s.PROCESS_STATUS = :newStatus
              AND NOT EXISTS (SELECT 1 FROM ${stagingTable} h
                               WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO)) AS RETRY_COUNT,
          (SELECT s.REQUEST FROM ${stagingTable} s
            WHERE s.KYC_REF_NO = t.KYC_REF_NO AND s.PROCESS_STATUS = :doneStatus AND s.REQUEST IS NOT NULL
              AND s.SEQ_NO = (SELECT MAX(x.SEQ_NO) FROM ${stagingTable} x
                               WHERE x.KYC_REF_NO = t.KYC_REF_NO AND x.PROCESS_STATUS = :doneStatus
                                 AND x.REQUEST IS NOT NULL)) AS LAST_REQUEST
     FROM ${customerTriggerTable} t
     JOIN STTM_CUSTOMER c ON c.CUSTOMER_NO = t.CUSTOMER_NO
     JOIN STTM_KYC_MASTER m ON m.KYC_REF_NO = t.KYC_REF_NO
    WHERE t.READY_TO_SCAN = :revalueStatus
      AND m.RECORD_STAT = 'O'
      AND m.KYC_CUST_TYPE IN ${types(corporate)}
      AND NOT EXISTS (SELECT 1 FROM ${stagingTable} b
                       WHERE b.KYC_REF_NO = t.KYC_REF_NO
                         AND (b.PROCESS_STATUS = :claimedStatus
                              OR (b.PROCESS_STATUS = :doneStatus AND b.REIS_FINAL_STATUS = :pendingWord)
                              OR (b.PROCESS_STATUS = :doneStatus AND b.REIS_FINAL_STATUS IS NULL
                                  AND INSTR(b.RESPONSE, :pendingAnswer) > 0)))
      AND NOT EXISTS (SELECT 1 FROM ${stagingTable} g
                       WHERE g.KYC_REF_NO = t.KYC_REF_NO
                         AND g.REQ_DATE > SYSDATE - (:minGapSeconds / 86400))
    ORDER BY t.KYC_REF_NO
    FETCH FIRST :maxRows ROWS ONLY`;

/**
 * Our N rows waiting for another attempt: at least one failed attempt, the last one older than the delay, the
 * trigger still P, latest submission of the KYC (an R or U set meanwhile is handled by its own pass).
 */
export const retryDueSql = (stagingTable: string, corporate: boolean): string =>
  `SELECT t.CUSTOMER_NO, t.KYC_REF_NO, s.SEQ_NO, m.KYC_CUST_TYPE,
          NVL(s.RETRY_COUNT, 0) AS RETRY_COUNT,
          TO_CHAR(s.REQ_DATE, 'YYYY-MM-DD HH24:MI:SS') AS REQ_DATE_TOKEN
     FROM ${stagingTable} s
     JOIN ${customerTriggerTable} t ON t.KYC_REF_NO = s.KYC_REF_NO
     JOIN STTM_KYC_MASTER m ON m.KYC_REF_NO = t.KYC_REF_NO
    WHERE s.PROCESS_STATUS = :newStatus
      AND NOT EXISTS (SELECT 1 FROM ${stagingTable} h
                       WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO)
      AND NVL(s.RETRY_COUNT, 0) > 0
      AND REGEXP_LIKE(s.MSGID, '${OWN_MSGID_PATTERN}', 'i')
      AND (s.RES_DATE IS NULL OR s.RES_DATE < SYSDATE - (:delaySeconds / 86400))
      AND t.READY_TO_SCAN = :pickedStatus
      AND m.RECORD_STAT = 'O'
      AND m.KYC_CUST_TYPE IN ${types(corporate)}
    ORDER BY s.RES_DATE
    FETCH FIRST :maxRows ROWS ONLY`;

/**
 * Our E rows that failed validation (RESPONSE stage VALIDATION) or whose data REIS refused (HTTP 4xx), last checked
 * before the delay, trigger E: the KYC is read and validated again.
 * An N row with a marker and trigger E is such a recheck whose worker died before it picked the trigger (recoverStale
 * handed the claim back; the RESPONSE keeps the marker): it is rechecked the same way. Only the latest revision of a
 * KYC is rechecked: an older row stays E as history once a higher SEQ_NO exists.
 */
export const recheckDueSql = (stagingTable: string, corporate: boolean): string =>
  `SELECT t.CUSTOMER_NO, t.KYC_REF_NO, s.SEQ_NO, m.KYC_CUST_TYPE, s.REQUEST AS PREVIOUS_REQUEST
     FROM ${stagingTable} s
     JOIN ${customerTriggerTable} t ON t.KYC_REF_NO = s.KYC_REF_NO
     JOIN STTM_KYC_MASTER m ON m.KYC_REF_NO = t.KYC_REF_NO
    WHERE s.PROCESS_STATUS IN (:failedStatus, :newStatus)
      AND NOT EXISTS (SELECT 1 FROM ${stagingTable} h
                       WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO)
      AND ${recheckMarkerCondition('s.RESPONSE')}
      AND REGEXP_LIKE(s.MSGID, '${OWN_MSGID_PATTERN}', 'i')
      AND (s.RES_DATE IS NULL OR s.RES_DATE < SYSDATE - (:delaySeconds / 86400))
      AND t.READY_TO_SCAN = :errorStatus
      AND m.RECORD_STAT = 'O'
      AND m.KYC_CUST_TYPE IN ${types(corporate)}
    ORDER BY s.RES_DATE
    FETCH FIRST :maxRows ROWS ONLY`;

/** U (R for a revaluation, E for a recheck) -> P, only while FCUBS has not changed the trigger meanwhile. */
export const markPickedSql = `UPDATE ${customerTriggerTable} t
    SET READY_TO_SCAN = :pickedStatus
  WHERE t.CUSTOMER_NO = :customerNo AND t.KYC_REF_NO = :kycRefNo AND t.READY_TO_SCAN = :readyStatus`;

/**
 * -> E, only from the letter this work item holds: P once it picked the trigger, else the letter it started from
 * (U / R / E). A U or R that FCUBS set meanwhile is a NEW request and is never turned into E (an R set again while an
 * R was being sent used to match :readyStatus and was lost).
 */
export const markErrorSql = `UPDATE ${customerTriggerTable} t
    SET READY_TO_SCAN = :errorStatus
  WHERE t.CUSTOMER_NO = :customerNo AND t.KYC_REF_NO = :kycRefNo
    AND t.READY_TO_SCAN = :heldStatus`;

/**
 * Time of the latest send to REIS (database clock), and KYC_CREATION_TIME from STTM_KYC_MASTER.MAKER_DT_STAMP when
 * it is still empty (bank decision 02/12/2026: the value of the first send is kept). Columns added by FCUBS on
 * 01/12/2026.
 */
export const markScanTimeSql = `UPDATE ${customerTriggerTable} t
    SET SCAN_TIME = SYSDATE,
        KYC_CREATION_TIME = NVL(t.KYC_CREATION_TIME,
                                (SELECT MIN(m.MAKER_DT_STAMP) FROM STTM_KYC_MASTER m
                                  WHERE m.KYC_REF_NO = t.KYC_REF_NO))
  WHERE t.CUSTOMER_NO = :customerNo AND t.KYC_REF_NO = :kycRefNo`;

/**
 * FLEXCUBE_KEYPERSON_IDENTITY = CIF (Vneuron 28/12/2026): after a key person's own KYC changed, every company whose
 * key persons reference it (STTM_KYC_CORP_KEYPERSONS.KYC_ID) is sent again: its trigger P -> R. A trigger at U, R or E
 * is left as it is (that company is already on its way).
 */
export const revalueLinkedCompaniesSql = `UPDATE ${customerTriggerTable} t
    SET READY_TO_SCAN = :revalueStatus
  WHERE t.READY_TO_SCAN = :pickedStatus
    AND t.KYC_REF_NO <> :kycRefNo
    AND t.KYC_REF_NO IN (SELECT k.KYC_REF_NO FROM STTM_KYC_CORP_KEYPERSONS k
                          WHERE TRIM(k.KYC_ID) = :kycRefNo)`;

const toWork = (r: SqlRow, picked: boolean, recheck = false): TriggerWork => ({
  customerNo: String(r.CUSTOMER_NO),
  kycRefNo: String(r.KYC_REF_NO),
  seqNo: Number(r.SEQ_NO),
  customerType: r.KYC_CUST_TYPE === 'C' ? 'CORPORATE' : 'INDIVIDUAL',
  stagingRows: picked || recheck ? 1 : Number(r.STAGING_ROWS ?? 0),
  higherRows: 0,
  retryCount: recheck ? 0 : Number(r.RETRY_COUNT ?? 0),
  picked,
  recheck,
  ...(recheck && r.PREVIOUS_REQUEST != null ? { previousRequest: String(r.PREVIOUS_REQUEST) } : {}),
  ...('REQ_DATE_TOKEN' in r
    ? { stagingReqDate: r.REQ_DATE_TOKEN == null ? null : String(r.REQ_DATE_TOKEN) }
    : {}),
});

/** An R row: a new SEQ_NO, or the open N row a previous pass handed back. */
const toRevaluation = (r: SqlRow): TriggerWork => {
  const open = Number(r.OPEN_ROWS ?? 0) > 0;
  const max = Number(r.MAX_SEQ_NO ?? 0);
  return {
    customerNo: String(r.CUSTOMER_NO),
    kycRefNo: String(r.KYC_REF_NO),
    seqNo: open ? max : max + 1,
    customerType: r.KYC_CUST_TYPE === 'C' ? 'CORPORATE' : 'INDIVIDUAL',
    stagingRows: open ? 1 : 0,
    higherRows: 0,
    retryCount: open ? Number(r.RETRY_COUNT ?? 0) : 0,
    picked: false,
    recheck: false,
    revaluation: true,
    ...(!open && r.LAST_REQUEST != null ? { previousRequest: String(r.LAST_REQUEST) } : {}),
  };
};

export class CustomerTriggerSource {
  private readonly since: string | undefined;
  private readonly sql: {
    ready: Record<'corporate' | 'individual', string>;
    revalue: Record<'corporate' | 'individual', string>;
    retry: Record<'corporate' | 'individual', string>;
    recheck: Record<'corporate' | 'individual', string>;
  };

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    stagingTable: string,
    /** FLEXCUBE_SYNC_START_DATE (optional): only KYCs created on / after it. Undefined = no cut-off. */
    syncStartDate?: string,
    /** PROCESS_STATUS of a claimed staging row (FLEXCUBE_STAGING_STATUS_IN_PROGRESS). */
    private readonly inProgressStatus = 'W',
  ) {
    if (syncStartDate !== undefined) {
      this.since = normalizeSyncStartDate(syncStartDate);
      if (this.since === undefined) throw new Error('FLEXCUBE_SYNC_START_DATE is not a valid date');
    }
    const cutOff = this.since !== undefined;
    const table = assertSafeTableName(stagingTable);
    this.sql = {
      ready: {
        corporate: readyCustomersSql(table, true, cutOff),
        individual: readyCustomersSql(table, false, cutOff),
      },
      revalue: {
        corporate: readyRevaluationsSql(table, true),
        individual: readyRevaluationsSql(table, false),
      },
      retry: { corporate: retryDueSql(table, true), individual: retryDueSql(table, false) },
      recheck: { corporate: recheckDueSql(table, true), individual: recheckDueSql(table, false) },
    };
  }

  /** New CIF revisions (trigger U). `corporate` only once the key-person type column is proven. */
  async findReady(maxRows: number, corporate: boolean): Promise<TriggerWork[]> {
    const rows = await this.db.query(this.sql.ready[corporate ? 'corporate' : 'individual'], {
      readyStatus: TRIGGER_READY,
      ...(this.since !== undefined ? { since: this.since } : {}),
      maxRows,
    });
    return rows.map((r) => toWork(r, false));
  }

  /**
   * Revaluations (trigger R) whose previous submission is closed and older than `minGapSeconds`. Not limited by the
   * cut-off.
   */
  async findRevaluations(
    maxRows: number,
    corporate: boolean,
    minGapSeconds: number,
  ): Promise<TriggerWork[]> {
    const rows = await this.db.query(this.sql.revalue[corporate ? 'corporate' : 'individual'], {
      newStatus: StagingProcessStatus.NEW,
      revalueStatus: TRIGGER_REVALUE,
      claimedStatus: this.inProgressStatus,
      doneStatus: StagingProcessStatus.SUCCESS,
      pendingWord: 'PENDING',
      pendingAnswer: '"status":"PENDING"',
      minGapSeconds,
      maxRows,
    });
    return rows.map(toRevaluation);
  }

  /** Failed attempts whose delay has passed (trigger P, staging N). */
  async findRetryDue(
    maxRows: number,
    corporate: boolean,
    delaySeconds: number,
  ): Promise<TriggerWork[]> {
    const rows = await this.db.query(this.sql.retry[corporate ? 'corporate' : 'individual'], {
      newStatus: StagingProcessStatus.NEW,
      delaySeconds,
      pickedStatus: TRIGGER_PICKED,
      maxRows,
    });
    return rows.map((r) => toWork(r, true));
  }

  /**
   * Validation failures and REIS data refusals whose recheck delay has passed (trigger E, staging E; or staging N
   * when an earlier recheck's claim was handed back).
   */
  async findRecheckDue(
    maxRows: number,
    corporate: boolean,
    delaySeconds: number,
  ): Promise<TriggerWork[]> {
    const rows = await this.db.query(this.sql.recheck[corporate ? 'corporate' : 'individual'], {
      errorStatus: TRIGGER_ERROR,
      failedStatus: StagingProcessStatus.ERROR,
      newStatus: StagingProcessStatus.NEW,
      ...RECHECK_MARKER_BINDS,
      delaySeconds,
      maxRows,
    });
    return rows.map((r) => toWork(r, false, true));
  }

  /** U -> P (R -> P for a revaluation, E -> P for a recheck); false when FCUBS changed the trigger meanwhile. */
  async markPicked(work: TriggerWork): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(markPickedSql, {
      pickedStatus: TRIGGER_PICKED,
      customerNo: work.customerNo,
      kycRefNo: work.kycRefNo,
      readyStatus: startingTrigger(work),
    });
    return rowsAffected === 1;
  }

  /** Companies linked to this key person's KYC: P -> R; how many were set. */
  async revalueLinkedCompanies(kycRefNo: string): Promise<number> {
    const { rowsAffected } = await this.db.execute(revalueLinkedCompaniesSql, {
      revalueStatus: TRIGGER_REVALUE,
      pickedStatus: TRIGGER_PICKED,
      kycRefNo,
    });
    return rowsAffected;
  }

  /** U / R / P -> E. A trigger FCUBS set to a newer U / R meanwhile is not touched. */
  /** `picked`: this pass (or an earlier one, for a retry) moved the trigger to P. */
  async markError(work: TriggerWork, picked: boolean): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(markErrorSql, {
      errorStatus: TRIGGER_ERROR,
      customerNo: work.customerNo,
      kycRefNo: work.kycRefNo,
      heldStatus: picked ? TRIGGER_PICKED : startingTrigger(work),
    });
    return rowsAffected === 1;
  }

  /**
   * SCAN_TIME = now, just before the request goes to REIS (every send: first, revaluation, recheck, retry); an empty
   * KYC_CREATION_TIME gets STTM_KYC_MASTER.MAKER_DT_STAMP.
   */
  async markScanTime(work: TriggerWork): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(markScanTimeSql, {
      customerNo: work.customerNo,
      kycRefNo: work.kycRefNo,
    });
    return rowsAffected === 1;
  }
}
