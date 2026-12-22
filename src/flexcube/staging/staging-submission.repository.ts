import {
  assertSafeTableName,
  IFlexcubeReturningExecutor,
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
 * Proof of one claim (Codex review 22/12/2026): the REQ_DATE that claim wrote, returned by the same UPDATE (RETURNING
 * INTO). Every later write of the claimed row needs it: `PROCESS_STATUS = W AND REQ_DATE = <at>`. A claim is made only
 * when REQ_DATE is empty or strictly older than SYSDATE, so two claims of one row never share a token. Nothing is kept
 * in memory: a worker that lost its row (recovered as stale, then claimed again) can never write it.
 */
export interface StagingClaim {
  readonly key: StagingKey;
  /** REQ_DATE of the claim, 'YYYY-MM-DD HH24:MI:SS' (database clock). */
  readonly at: string;
}

/** What a retry pass saw of an N row: a write that refuses it needs the row unchanged since. */
export interface StagingSnapshot {
  retryCount: number;
  /** REQ_DATE as 'YYYY-MM-DD HH24:MI:SS', or null when empty. */
  reqDate: string | null;
}

const CLAIM_FORMAT = 'YYYY-MM-DD HH24:MI:SS';

/**
 * Submission lifecycle in STTM_KYC_REIS_PAYLOAD_CUSTOM (one row per KYC_REF_NO + SEQ_NO):
 *
 *   insertNew      -> N  row created for a new CIF revision (MSGID = our UUID, RETRY_COUNT 0)
 *   claim          N -> W  exactly one worker sends it; REQ_DATE = now, returned as the claim token
 *   release        W -> N  technical failure before REIS was called (nothing counted, REQ_DATE kept)
 *   scheduleRetry  W -> N  the attempt failed and may be repeated: RETRY_COUNT + 1, RES_DATE = now
 *   recoverStale   W -> N  a worker died while the row was claimed: RETRY_COUNT + 1, RES_DATE = now
 *   complete       W -> S  REIS answered (or W -> E after the last attempt); RES_DATE = now; a PENDING answer
 *                          also sets REIS_FINAL_STATUS = PENDING (the callback replaces it with CLEAN / BLOCKED)
 *   fail           W -> E  the KYC itself cannot be sent (data error), by the holder of the claim
 *   failNew        N -> E  a retry whose attempts are used up, only if the row is unchanged since it was read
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
  constructor(
    private readonly db: IFlexcubeReturningExecutor,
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

  /**
   * N -> W. The claim for the single caller that moved the row, else null. REQ_DATE = SYSDATE, only when it is empty
   * or older (a claim in the same second as the row's REQ_DATE waits for the next pass).
   */
  async claim(key: StagingKey): Promise<StagingClaim | null> {
    return this.claimWith(key, `REQ_DATE = SYSDATE`, `PROCESS_STATUS = :sourceStatus`, {
      sourceStatus: StagingProcessStatus.NEW,
    });
  }

  /**
   * W -> N after a technical failure before the REIS call; the attempt is not counted. REQ_DATE is kept (Abhilash
   * 22/12/2026: FLEXCUBE does not use it), so the next claim of the row gets a newer token.
   */
  async release(claim: StagingClaim): Promise<boolean> {
    return this.move(claim, StagingProcessStatus.NEW, '');
  }

  /**
   * E -> W for a recheck: only a row that failed validation or whose data REIS refused (RESPONSE carries one of
   * the markers). Also N -> W for such a row whose earlier recheck claim recoverStale handed back. RETRY_COUNT
   * restarts at 0.
   */
  async reclaimFailed(key: StagingKey): Promise<StagingClaim | null> {
    return this.claimWith(
      key,
      `REQ_DATE = SYSDATE, RETRY_COUNT = 0`,
      `PROCESS_STATUS IN (:sourceStatus, :recoveredStatus) AND ${recheckMarkerCondition('RESPONSE')}`,
      {
        sourceStatus: StagingProcessStatus.ERROR,
        recoveredStatus: StagingProcessStatus.NEW,
        ...RECHECK_MARKER_BINDS,
      },
    );
  }

  /** One claiming UPDATE: the token comes back from the same statement (no read after the write). */
  private async claimWith(
    key: StagingKey,
    set: string,
    condition: string,
    binds: Record<string, string>,
  ): Promise<StagingClaim | null> {
    const { rowsAffected, out } = await this.db.executeReturning(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, ${set} ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${condition} ` +
        `AND (REQ_DATE IS NULL OR REQ_DATE < SYSDATE) ` +
        `RETURNING TO_CHAR(REQ_DATE, '${CLAIM_FORMAT}') INTO :claimedAt`,
      { ...key, targetStatus: this.inProgress, ...binds },
      ['claimedAt'],
    );
    const tokens = out.claimedAt ?? [];
    if (rowsAffected !== 1 || tokens.length !== 1 || !tokens[0]) return null;
    return { key: { ...key }, at: tokens[0] };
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
  async unclaimFailed(claim: StagingClaim): Promise<boolean> {
    return this.move(claim, StagingProcessStatus.ERROR, ', RES_DATE = SYSDATE');
  }

  /** W -> N for another attempt later: stores what is known, RETRY_COUNT + 1, RES_DATE = now. */
  async scheduleRetry(claim: StagingClaim, attempt: { request?: object; response: object }) {
    await this.finish(claim, StagingProcessStatus.NEW, attempt, true);
  }

  /** W -> S (REIS answered) or W -> E (last attempt failed, counted). */
  async complete(
    claim: StagingClaim,
    outcome: {
      status: StagingProcessStatus.SUCCESS | StagingProcessStatus.ERROR;
      request?: object;
      response?: object;
      /** REIS_FINAL_STATUS to write unless one is already stored (PENDING, or a decision restored from the case). */
      finalStatus?: StagingFinalWord;
    },
  ): Promise<void> {
    await this.finish(
      claim,
      outcome.status,
      outcome,
      outcome.status === StagingProcessStatus.ERROR,
    );
  }

  /** W -> E: the KYC cannot be sent (RESPONSE = the reason code). Only while the claim is still held. */
  async fail(claim: StagingClaim, response: object): Promise<boolean> {
    const own = this.owner(claim);
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, RESPONSE = :responseJson, ` +
        `RES_DATE = SYSDATE WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${own.sql}`,
      {
        ...claim.key,
        targetStatus: StagingProcessStatus.ERROR,
        responseJson: JSON.stringify(response),
        ...own.binds,
      },
    );
    return rowsAffected === 1;
  }

  /**
   * N -> E, nothing claimed: a retry whose attempts are used up. Only while the row is still N and exactly as the
   * retry pass read it (same RETRY_COUNT and REQ_DATE) and the count really reached the limit. False otherwise (claimed
   * or changed meanwhile): the caller then leaves the row and the trigger alone.
   */
  async failNew(
    key: StagingKey,
    response: object,
    seen: StagingSnapshot,
    maxAttempts: number,
  ): Promise<boolean> {
    const reqDate =
      seen.reqDate === null
        ? `REQ_DATE IS NULL`
        : `REQ_DATE = TO_DATE(:seenReqDate, '${CLAIM_FORMAT}')`;
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus, RESPONSE = :responseJson, ` +
        `RES_DATE = SYSDATE WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        `AND PROCESS_STATUS = :sourceStatus AND NVL(RETRY_COUNT, 0) = :seenRetryCount ` +
        `AND NVL(RETRY_COUNT, 0) >= :maxAttempts AND ${reqDate}`,
      {
        ...key,
        targetStatus: StagingProcessStatus.ERROR,
        responseJson: JSON.stringify(response),
        sourceStatus: StagingProcessStatus.NEW,
        seenRetryCount: seen.retryCount,
        maxAttempts,
        ...(seen.reqDate === null ? {} : { seenReqDate: seen.reqDate }),
      },
    );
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

  /** The ownership condition of a claimed row: still W, still the REQ_DATE this claim wrote. */
  private owner(claim: StagingClaim): { sql: string; binds: Record<string, string> } {
    if (typeof claim?.at !== 'string' || claim.at === '') {
      throw new Error('Staging write without a claim token');
    }
    return {
      sql: `PROCESS_STATUS = :claimedStatus AND REQ_DATE = TO_DATE(:claimedAt, '${CLAIM_FORMAT}')`,
      binds: { claimedStatus: this.inProgress, claimedAt: claim.at },
    };
  }

  /** W -> `to` for the holder of `claim` (extra: further `, COL = ...` assignments). */
  private async move(claim: StagingClaim, to: string, extra: string): Promise<boolean> {
    const own = this.owner(claim);
    const { rowsAffected } = await this.db.execute(
      `UPDATE ${this.table} SET PROCESS_STATUS = :targetStatus${extra} ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${own.sql}`,
      { ...claim.key, targetStatus: to, ...own.binds },
    );
    return rowsAffected === 1;
  }

  /** W -> target, storing REQUEST / RESPONSE when given (a column without a value keeps what it had). */
  private async finish(
    claim: StagingClaim,
    target: string,
    data: { request?: object; response?: object; finalStatus?: StagingFinalWord },
    countAttempt: boolean,
  ): Promise<void> {
    const set = ['PROCESS_STATUS = :targetStatus'];
    const own = this.owner(claim);
    const binds: Record<string, string | number> = {
      ...claim.key,
      targetStatus: target,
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
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${own.sql}`,
      binds,
    );
    if (rowsAffected !== 1) throw new Error('Staging row is not in progress (or no longer ours)');
  }
}
