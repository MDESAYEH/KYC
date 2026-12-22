import {
  assertSafeTableName,
  IFlexcubeSqlExecutor,
  isUniqueViolation,
  OWN_MSGID_PATTERN,
  StagingFinalStatus,
  StagingFinalWord,
} from './flexcube-staging';
import {
  AWAITING_FINAL_STATUS_MARKER,
  DUPLICATE_ONLY_MARKER,
  PENDING_ANSWER_MARKER,
  RECHECK_MARKER_BINDS,
  recheckMarkerCondition,
} from './staging-response-markers';

/** PROCESS_STATUS values agreed with Finexta. */
export enum StagingProcessStatus {
  NEW = 'N',
  IN_PROGRESS = 'W',
  SUCCESS = 'S',
  ERROR = 'E',
}

/** The in-progress code is configurable (FLEXCUBE_STAGING_STATUS_IN_PROGRESS): one uppercase letter. */
export function assertSafeStatusCode(value: string): string {
  if (!/^[A-Z]$/.test(value)) {
    throw new Error('FLEXCUBE_STAGING_STATUS_IN_PROGRESS must be one uppercase letter');
  }
  return value;
}

export interface StagingKey {
  kycRefNo: string;
  seqNo: number;
}

/**
 * Submission lifecycle in STTM_KYC_REIS_PAYLOAD_CUSTOM (one row per KYC_REF_NO + SEQ_NO):
 *
 *   insertNew      -> N  row created for a new CIF revision (MSGID = our UUID, RETRY_COUNT 0)
 *   claim          N -> W  exactly one worker sends it; REQ_DATE = now
 *   release        W -> N  technical failure before REIS was called (nothing counted)
 *   scheduleRetry  W -> N  the attempt failed and may be repeated: RETRY_COUNT + 1, RES_DATE = now
 *   recoverStale   W -> N  a worker died while the row was claimed: RETRY_COUNT + 1, RES_DATE = now
 *   complete       W -> S  REIS answered (or W -> E after the last attempt); RES_DATE = now; a PENDING answer
 *                          also sets REIS_FINAL_STATUS = PENDING (the callback replaces it with CLEAN / BLOCKED)
 *   fail           N/W -> E  the KYC itself cannot be sent (data error, attempts exhausted)
 *   reclaimFailed  E -> W  recheck of a validation failure or a REIS data refusal: RETRY_COUNT reset to 0. Also
 *                  N -> W for such a row whose recheck claim recoverStale handed back (its worker died before
 *                  the trigger was picked: the RESPONSE still carries the marker)
 *   unclaimFailed  W -> E  the recheck stopped before REIS (technical error, trigger moved)
 *
 * REIS_FINAL_STATUS is written separately (StagingFlexcubeStatusUpdater). Only our own rows (UUID MSGID) are
 * recovered. Every value is a bind; only the validated table name is in the SQL text. Bind names are never
 * Oracle reserved words (ORA-01745), and CLOB values are bound directly to the column, never inside a SQL
 * function (ORA-00932 with COALESCE on UAT1).
 */
export class StagingSubmissionRepository {
  private readonly table: string;
  private readonly inProgress: string;
  /**
   * Claim ownership (final review fix): REQ_DATE of this process's claim, per `<kycRefNo>#<seqNo>`. Every later write
   * of a claimed row also requires `REQ_DATE = <that value>`. A row this process lost (recovered as stale, then
   * claimed again by another instance or pass, which sets a new REQ_DATE) is never written by the old owner. The
   * MSGID (Finexta's contract) is not touched.
   */
  private readonly claims = new Map<string, string>();

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    table: string,
    inProgress: string = StagingProcessStatus.IN_PROGRESS,
  ) {
    this.table = assertSafeTableName(table);
    this.inProgress = assertSafeStatusCode(inProgress);
  }

  /** Creates the row in N. False when it already exists (nothing changed). */
  async insertNew(key: StagingKey, msgId: string): Promise<boolean> {
    try {
      await this.db.execute(
        `INSERT INTO ${this.table} (KYC_REF_NO, SEQ_NO, MSGID, PROCESS_STATUS, RETRY_COUNT) ` +
          `VALUES (:kycRefNo, :seqNo, :msgId, :initialStatus, 0)`,
        { ...key, msgId, initialStatus: StagingProcessStatus.NEW },
      );
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /** N -> W. True only for the single caller that moved the row. Remembers the claim (see `claims`). */
  async claim(key: StagingKey): Promise<boolean> {
    const moved = await this.move(
      key,
      StagingProcessStatus.NEW,
      this.inProgress,
      'REQ_DATE = SYSDATE',
    );
    if (moved) await this.rememberClaim(key);
    return moved;
  }

  /** W -> N after a technical failure before the REIS call; the attempt is not counted. */
  async release(key: StagingKey): Promise<boolean> {
    return this.move(key, this.inProgress, StagingProcessStatus.NEW, 'REQ_DATE = NULL', true);
  }

  private keyText(key: StagingKey): string {
    return `${key.kycRefNo}#${key.seqNo}`;
  }

  /** REQ_DATE of the claim just made (second precision, database clock). */
  private async rememberClaim(key: StagingKey): Promise<void> {
    const rows = await this.db.query(
      `SELECT TO_CHAR(REQ_DATE, 'YYYY-MM-DD HH24:MI:SS') AS CLAIMED_AT FROM ${this.table} ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :claimedStatus`,
      { ...key, claimedStatus: this.inProgress },
    );
    const at = rows[0]?.CLAIMED_AT;
    if (typeof at === 'string' && at !== '') this.claims.set(this.keyText(key), at);
    else this.claims.delete(this.keyText(key));
  }

  /** The ownership condition of a claimed row, or nothing when this process holds no claim of it. */
  private owner(key: StagingKey): { sql: string; binds: Record<string, string> } {
    const at = this.claims.get(this.keyText(key));
    return at === undefined
      ? { sql: '', binds: {} }
      : {
          sql: ` AND REQ_DATE = TO_DATE(:claimedAt, 'YYYY-MM-DD HH24:MI:SS')`,
          binds: { claimedAt: at },
        };
  }

  /**
   * E -> W for a recheck: only a row that failed validation or whose data REIS refused (RESPONSE carries one of
   * the markers). Also N -> W for such a row whose earlier recheck claim recoverStale handed back. RETRY_COUNT
   * restarts at 0.
   */
  async reclaimFailed(key: StagingKey): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, REQ_DATE = SYSDATE, RETRY_COUNT = 0 ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        `AND PROCESS_STATUS IN (:sourceStatus, :recoveredStatus) ` +
        `AND ${recheckMarkerCondition('RESPONSE')}`,
      {
        ...key,
        targetStatus: this.inProgress,
        sourceStatus: StagingProcessStatus.ERROR,
        recoveredStatus: StagingProcessStatus.NEW,
        ...RECHECK_MARKER_BINDS,
      },
    );
    if (rowsAffected === 1) await this.rememberClaim(key);
    return rowsAffected === 1;
  }

  /** The revision was already answered by REIS (PROCESS_STATUS S). */
  async alreadySent(key: StagingKey): Promise<boolean> {
    return this.exists(key, 'PROCESS_STATUS = :doneStatus', {
      doneStatus: StagingProcessStatus.SUCCESS,
    });
  }

  /**
   * The revision is still open: its row waits for a claim (N), or one of our workers holds it (W; recoverStale
   * hands it back as N if that worker died). A row someone else left at W is not open: nothing recovers it.
   */
  async stillOpen(key: StagingKey): Promise<boolean> {
    return this.exists(
      key,
      `(PROCESS_STATUS = :newStatus OR (PROCESS_STATUS = :claimedStatus ` +
        `AND REGEXP_LIKE(MSGID, '${OWN_MSGID_PATTERN}', 'i')))`,
      { newStatus: StagingProcessStatus.NEW, claimedStatus: this.inProgress },
    );
  }

  /** S row whose stored REIS answer is PENDING (or awaiting the decision) and REIS_FINAL_STATUS empty -> PENDING. */
  async markPendingAnswer(key: StagingKey): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET REIS_FINAL_STATUS = :pendingStatus ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :doneStatus ` +
        `AND REIS_FINAL_STATUS IS NULL ` +
        `AND (INSTR(RESPONSE, :pendingAnswer) > 0 OR INSTR(RESPONSE, :awaitingAnswer) > 0)`,
      {
        ...key,
        pendingStatus: StagingFinalStatus.PENDING,
        doneStatus: StagingProcessStatus.SUCCESS,
        pendingAnswer: PENDING_ANSWER_MARKER,
        awaitingAnswer: AWAITING_FINAL_STATUS_MARKER,
      },
    );
    return rowsAffected === 1;
  }

  /** S row that only says {"duplicate":...} (recreated by hand): RESPONSE replaced by the stored REIS answer. */
  async repairDuplicateResponse(key: StagingKey, response: object): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET RESPONSE = :responseJson ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :doneStatus ` +
        `AND INSTR(RESPONSE, :duplicateMarker) > 0`,
      {
        ...key,
        responseJson: JSON.stringify(response),
        doneStatus: StagingProcessStatus.SUCCESS,
        duplicateMarker: DUPLICATE_ONLY_MARKER,
      },
    );
    return rowsAffected === 1;
  }

  /** W -> E: a recheck stopped before REIS; the row keeps its previous RESPONSE. */
  async unclaimFailed(key: StagingKey): Promise<boolean> {
    return this.move(key, this.inProgress, StagingProcessStatus.ERROR, 'RES_DATE = SYSDATE', true);
  }

  /** W -> N for another attempt later: stores what is known, RETRY_COUNT + 1, RES_DATE = now. */
  async scheduleRetry(key: StagingKey, attempt: { request?: object; response: object }) {
    await this.finish(key, StagingProcessStatus.NEW, attempt, true);
  }

  /** W -> S (REIS answered) or W -> E (last attempt failed, counted). */
  async complete(
    key: StagingKey,
    outcome: {
      status: StagingProcessStatus.SUCCESS | StagingProcessStatus.ERROR;
      request?: object;
      response?: object;
      /** REIS_FINAL_STATUS to write unless one is already stored (PENDING, or a decision restored from the case). */
      finalStatus?: StagingFinalWord;
    },
  ): Promise<void> {
    await this.finish(key, outcome.status, outcome, outcome.status === StagingProcessStatus.ERROR);
  }

  /**
   * N or W -> E: the KYC cannot be sent (RESPONSE = the reason code). A row this process claimed: only while it still
   * holds the claim (W, same REQ_DATE).
   */
  async fail(key: StagingKey, response: object): Promise<boolean> {
    const own = this.owner(key);
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, RESPONSE = :responseJson, ` +
        `RES_DATE = SYSDATE WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        (own.sql
          ? `AND PROCESS_STATUS = :sourceStatusWork${own.sql}`
          : `AND PROCESS_STATUS IN (:sourceStatusNew, :sourceStatusWork)`),
      {
        ...key,
        targetStatus: StagingProcessStatus.ERROR,
        responseJson: JSON.stringify(response),
        ...(own.sql ? {} : { sourceStatusNew: StagingProcessStatus.NEW }),
        sourceStatusWork: this.inProgress,
        ...own.binds,
      },
    );
    this.claims.delete(this.keyText(key));
    return rowsAffected === 1;
  }

  /**
   * Our rows claimed for more than `minutes` (the worker died, possibly during the REIS call) go back to N
   * as a counted attempt, so the retry pass picks them up. Returns how many rows were recovered.
   */
  async recoverStale(minutes: number): Promise<number> {
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, ` +
        `RETRY_COUNT = NVL(RETRY_COUNT, 0) + 1, RES_DATE = SYSDATE ` +
        `WHERE PROCESS_STATUS = :sourceStatus AND REQ_DATE < SYSDATE - (:ageMinutes / 1440) ` +
        `AND REGEXP_LIKE(MSGID, '${OWN_MSGID_PATTERN}', 'i')`,
      {
        targetStatus: StagingProcessStatus.NEW,
        sourceStatus: this.inProgress,
        ageMinutes: minutes,
      },
    );
    return rowsAffected;
  }

  /**
   * REQUEST of the latest revision of this KYC below `key.seqNo` that REIS answered (S), or undefined. V1.6: the
   * relationships it held and the new revision no longer holds are ended in REIS first.
   */
  async lastAnsweredRequest(key: StagingKey): Promise<string | undefined> {
    const rows = await this.db.query(
      `SELECT s.REQUEST FROM ${this.table} s ` +
        `WHERE s.KYC_REF_NO = :kycRefNo AND s.PROCESS_STATUS = :doneStatus AND s.REQUEST IS NOT NULL ` +
        `AND s.SEQ_NO = (SELECT MAX(x.SEQ_NO) FROM ${this.table} x WHERE x.KYC_REF_NO = :kycRefNo ` +
        `AND x.PROCESS_STATUS = :doneStatus AND x.REQUEST IS NOT NULL AND x.SEQ_NO < :seqNo)`,
      { ...key, doneStatus: StagingProcessStatus.SUCCESS },
    );
    const value = rows[0]?.REQUEST;
    return value === null || value === undefined ? undefined : String(value);
  }

  /** The row of the revision exists and meets `condition`. */
  private async exists(
    key: StagingKey,
    condition: string,
    binds: Record<string, string>,
  ): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT COUNT(*) AS N FROM ${this.table} ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${condition}`,
      { ...key, ...binds },
    );
    return Number(rows[0]?.N) > 0;
  }

  private async move(
    key: StagingKey,
    from: string,
    to: string,
    extra: string,
    owned = false,
  ): Promise<boolean> {
    const own = owned ? this.owner(key) : { sql: '', binds: {} };
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, ${extra} ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :sourceStatus${own.sql}`,
      { ...key, targetStatus: to, sourceStatus: from, ...own.binds },
    );
    if (owned) this.claims.delete(this.keyText(key));
    return rowsAffected === 1;
  }

  /** W -> target, storing REQUEST / RESPONSE when given (a column without a value keeps what it had). */
  private async finish(
    key: StagingKey,
    target: string,
    data: { request?: object; response?: object; finalStatus?: StagingFinalWord },
    countAttempt: boolean,
  ): Promise<void> {
    const set = ['PROCESS_STATUS = :targetStatus'];
    const own = this.owner(key);
    const binds: Record<string, string | number> = {
      ...key,
      targetStatus: target,
      sourceStatus: this.inProgress,
      retryIncrement: countAttempt ? 1 : 0,
      ...own.binds,
    };
    if (data.request !== undefined) {
      set.push('REQUEST = :requestJson');
      binds.requestJson = JSON.stringify(data.request);
    }
    if (data.response !== undefined) {
      set.push('RESPONSE = :responseJson');
      binds.responseJson = JSON.stringify(data.response);
    }
    if (data.finalStatus !== undefined) {
      set.push('REIS_FINAL_STATUS = NVL(REIS_FINAL_STATUS, :finalWord)');
      binds.finalWord = data.finalStatus;
    }
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET ${set.join(', ')}, ` +
        `RETRY_COUNT = NVL(RETRY_COUNT, 0) + :retryIncrement, RES_DATE = SYSDATE ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :sourceStatus${own.sql}`,
      binds,
    );
    this.claims.delete(this.keyText(key));
    if (rowsAffected !== 1) throw new Error('Staging row is not in progress (or no longer ours)');
  }
}
