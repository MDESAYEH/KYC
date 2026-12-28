import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { KycRequestStatus } from '../common/kyc-status';
import { oraCode, oracleErrorCode } from '../flexcube/oracle-error';
import { CustomerTriggerSource, TriggerWork } from '../flexcube/source/customer-trigger.source';
import { FlexcubeKycSource } from '../flexcube/source/flexcube-kyc-source';
import { InvalidSqlBindsError } from '../flexcube/staging/sql-binds';
import {
  StagingClaim,
  StagingKey,
  StagingProcessStatus,
  StagingSubmissionRepository,
} from '../flexcube/staging/staging-submission.repository';
import { FlexcubeCustomerRequest } from '../flexcube/dto/flexcube-customer.request';
import { IKycWorkflow } from '../kyc/kyc.interfaces';
import {
  DuplicateReason,
  KycSubmissionResult,
  reisAnswerFromCase,
} from '../kyc/kyc-submission.result';
import { requireCif } from '../reis/cif-identity';
import { ReisOnboardingStatus } from '../reis/reis-status';
import {
  StagingFinalStatus,
  StagingFinalWord,
  stagingWordFor,
} from '../flexcube/staging/flexcube-staging';

export interface TriggerSyncSummary {
  found: number;
  sent: number;
  retrying: number;
  failed: number;
  skipped: number;
}

export interface TriggerSyncOptions {
  batchSize: number;
  /** Attempts per CIF revision before it is set to E (FLEXCUBE_SYNC_MAX_ATTEMPTS). */
  maxAttempts: number;
  /** Wait between two attempts (FLEXCUBE_SYNC_RETRY_DELAY_MS). */
  retryDelayMs: number;
  /** Wait before a validation failure is checked again (FLEXCUBE_SYNC_RECHECK_DELAY_MS). */
  recheckDelayMs: number;
  /** Minimum time between two submissions of a KYC through R (FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS). */
  revalueMinGapMs?: number;
  /** Only these CIFs are sent; empty = all (FLEXCUBE_SYNC_CIF_ALLOWLIST). */
  cifAllowlist: ReadonlySet<string>;
  /** Write STTM_CUSTOMER_CUSTOM.SCAN_TIME before each send (FLEXCUBE_SCAN_TIME_ENABLED). */
  scanTimeEnabled?: boolean;
  /**
   * FLEXCUBE_KEYPERSON_IDENTITY = CIF: after a KYC's new revision (U / R) was handled (sent, or refused before REIS),
   * the companies whose key persons reference it are set to R (Vneuron 28/12/2026: a key person's update is followed
   * by each linked company).
   */
  revalueLinkedCompanies?: boolean;
  now?: () => number;
}

/** A claimed row older than this (well above the REIS timeout) belongs to a worker that died. */
export const STALE_CLAIM_MINUTES = 5;
/** Default minimum time between two submissions of a KYC through R (5 minutes). */
export const DEFAULT_REVALUE_MIN_GAP_MS = 300_000;
/** This many technical (database) failures in a row end the pass; the next pass tries again. */
export const MAX_TECHNICAL_FAILURES = 3;

/** REIS already has this revision: the row is done, nothing is sent again. */
const ALREADY_AT_REIS: ReadonlySet<DuplicateReason> = new Set<DuplicateReason>([
  'ALREADY_CLEAN',
  'AWAITING_FINAL_STATUS',
  'ALREADY_REJECTED',
  'ALREADY_FINALIZED',
]);

const RETRYABLE: ReadonlySet<KycRequestStatus> = new Set([
  KycRequestStatus.FAILED_RETRYABLE,
  KycRequestStatus.DELIVERY_UNCERTAIN,
]);

type Outcome = 'sent' | 'retrying' | 'failed' | 'skipped';
type Step = 'insert' | 'claim' | 'load' | 'pick' | 'submit' | 'complete';

/** The outcome of one revision; `technical` counts towards MAX_TECHNICAL_FAILURES. */
interface ItemResult {
  outcome: Outcome;
  technical: boolean;
}

const SKIPPED: ItemResult = { outcome: 'skipped', technical: false };
/** refusalBeforeClaim: the row was claimed or changed by someone else; nothing is touched. */
const HELD_ELSEWHERE = 'HELD_ELSEWHERE';

/** How far one revision got: decides what a failure leaves behind. */
interface Progress {
  step: Step;
  /** The claim this pass holds on the staging row (W), once made. Every write of the row needs it. */
  claim?: StagingClaim;
  /** The trigger is P (this pass picked it, or a retry). */
  picked: boolean;
}

/** The KYC details carry a CUSTOMER_NO different from the trigger row's CIF. */
export class CifSourcesDisagreeError extends Error {
  constructor() {
    super('CUSTOMER_NO of the KYC details differs from the trigger row');
    this.name = 'CifSourcesDisagreeError';
  }
}

/**
 * A REIS body for comparison: systemName in upper case at every level (envelope and relations), so the switch from
 * "Flexcube" to "FLEXCUBE" (08/12/2026) does not make an unchanged KYC look changed.
 */
export function withoutNameCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNameCase);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      k === 'systemName' && typeof v === 'string' ? v.toUpperCase() : withoutNameCase(v),
    ]),
  );
}

const isTechnical = (error: unknown) =>
  oracleErrorCode(error) !== undefined || error instanceof InvalidSqlBindsError;

/** A code safe to store and log: an Oracle code or an error class name, never a message. */
const errorCode = (error: unknown): string => {
  if (isTechnical(error)) return oraCode(error);
  return error instanceof Error ? error.name : 'Error';
};

/**
 * Sends every new CIF (trigger U) and every revaluation (trigger R) from the Finexta trigger table to REIS and
 * writes the result back:
 *
 *   trigger U / R -> staging N -> claimed W -> KYC read -> trigger P -> REIS (systemId = CIF) -> staging S
 *
 * U sends a KYC once (first submission); U on a KYC already submitted sends nothing. R is a new submission (highest
 * SEQ_NO + 1), taken only once the previous submission is closed (not in progress, not waiting for REIS' decision).
 *   (REIS_FINAL_STATUS written at once for CLEAN / REJECT; PENDING is finished by the REIS callback).
 *
 * Failures:
 *  - REIS not reached, refused the token, or outcome unknown (timeout, 5xx, crash): staging back to N with
 *    RETRY_COUNT + 1, trigger stays P; the retry pass sends it again after the delay, up to maxAttempts,
 *    then staging E and trigger E;
 *  - REIS refused the data (4xx): E, and checked again every recheck delay: sent again only when the request
 *    built from FLEXCUBE differs from the refused one (data corrected), or as a revaluation (R);
 *  - the KYC cannot be built (missing / invalid data, never sent): E, and checked again every recheck delay, so
 *    data corrected in FLEXCUBE is sent without a new CIF revision;
 *  - database problem before REIS: the claim is given back, nothing counted;
 *  - the process stops after the claim, before the trigger is picked: the row stays W and the trigger keeps U (E
 *    for a recheck); a pass that meets it leaves both alone, and once recoverStale hands the row back as N the
 *    ready pass (the recheck pass) takes it again. Only the holder of a claim ever sends.
 * Logs carry the KYC reference, SEQ_NO, counts, steps and codes; never a name or a payload.
 */
export class TriggerSyncService {
  private readonly logger = new Logger(TriggerSyncService.name);
  private readonly now: () => number;
  /** `<kycRefNo>#<seqNo>` of revisions whose recheck already failed and was logged */
  private readonly failedRechecks = new Set<string>();

  private rememberFailedRecheck(key: string): void {
    this.failedRechecks.add(key);
    if (this.failedRechecks.size > 5000) {
      this.failedRechecks.delete(this.failedRechecks.values().next().value as string);
    }
  }

  constructor(
    private readonly triggers: CustomerTriggerSource,
    private readonly details: FlexcubeKycSource,
    private readonly staging: StagingSubmissionRepository,
    private readonly workflow: IKycWorkflow,
    private readonly options: TriggerSyncOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async runOnce(): Promise<TriggerSyncSummary> {
    const runId = randomUUID();
    const summary: TriggerSyncSummary = { found: 0, sent: 0, retrying: 0, failed: 0, skipped: 0 };
    const { batchSize, cifAllowlist, retryDelayMs, recheckDelayMs } = this.options;

    const recovered = await this.staging.recoverStale(STALE_CLAIM_MINUTES);
    if (recovered > 0) {
      this.logger.warn({ event: 'flexcube.trigger.staleRecovered', runId, recovered });
    }

    const corporate = await this.details.refreshCorporateSupport(this.now());
    const work = [
      ...(await this.triggers.findReady(batchSize, corporate)),
      ...(await this.triggers.findRevaluations(
        batchSize,
        corporate,
        Math.ceil((this.options.revalueMinGapMs ?? DEFAULT_REVALUE_MIN_GAP_MS) / 1000),
      )),
      ...(await this.triggers.findRetryDue(batchSize, corporate, Math.ceil(retryDelayMs / 1000))),
      ...(await this.triggers.findRecheckDue(
        batchSize,
        corporate,
        Math.ceil(recheckDelayMs / 1000),
      )),
    ].filter((w) => cifAllowlist.size === 0 || cifAllowlist.has(w.customerNo));
    summary.found = work.length;

    let technical = 0;
    let reported = 0;
    for (const item of work) {
      if (technical >= MAX_TECHNICAL_FAILURES) break;
      const result = await this.processOne(item, runId);
      const key = `${item.kycRefNo}#${item.seqNo}`;
      // a recheck that fails again (data still wrong) was reported the first time: debug from then on
      const quiet = item.recheck && result.outcome === 'failed' && this.failedRechecks.has(key);
      if (item.recheck && result.outcome === 'failed') this.rememberFailedRecheck(key);
      else this.failedRechecks.delete(key);
      if (!quiet) reported++;
      this.logger[quiet ? 'debug' : 'log']({
        event: 'flexcube.trigger.item',
        runId,
        kycRefNo: item.kycRefNo,
        seqNo: item.seqNo,
        attempt: item.retryCount + 1,
        recheck: item.recheck,
        revaluation: item.revaluation === true,
        outcome: result.outcome,
      });
      summary[result.outcome]++;
      technical = result.technical ? technical + 1 : 0;
      if (
        this.options.revalueLinkedCompanies &&
        !item.recheck &&
        !item.picked &&
        result.outcome !== 'skipped' &&
        !result.technical
      ) {
        await this.revalueLinkedCompanies(item, runId);
      }
    }
    if (summary.found > 0) {
      this.logger[reported > 0 ? 'log' : 'debug']({
        event: 'flexcube.trigger.run',
        runId,
        ...summary,
      });
    }
    return summary;
  }

  /** Never throws: a failure is logged, and the next change of the key person tries again. */
  private async revalueLinkedCompanies(item: TriggerWork, runId: string): Promise<void> {
    try {
      const companies = await this.triggers.revalueLinkedCompanies(item.kycRefNo);
      if (companies > 0) {
        this.logger.log({
          event: 'flexcube.trigger.linkedCompaniesRevalued',
          runId,
          kycRefNo: item.kycRefNo,
          companies,
        });
      }
    } catch (error) {
      this.logger.error({
        event: 'flexcube.trigger.failed',
        runId,
        kycRefNo: item.kycRefNo,
        step: 'linkedCompanies',
        error: errorCode(error),
      });
    }
  }

  /** Never throws: every failure leaves the staging row and the trigger in a defined state. */
  private async processOne(work: TriggerWork, runId: string): Promise<ItemResult> {
    const key: StagingKey = { kycRefNo: work.kycRefNo, seqNo: work.seqNo };
    let refusal: string | null;
    try {
      refusal = await this.refusalBeforeClaim(work, key, runId);
    } catch (error) {
      // database problem before anything is claimed: nothing changed, the next pass tries again
      this.logger.error({
        event: 'flexcube.trigger.failed',
        runId,
        kycRefNo: work.kycRefNo,
        seqNo: work.seqNo,
        step: 'refuse',
        error: errorCode(error),
      });
      return { outcome: 'failed', technical: isTechnical(error) };
    }
    if (refusal === HELD_ELSEWHERE) return SKIPPED;
    if (refusal) return this.refuse(work, runId, refusal);

    const progress: Progress = { step: 'insert', picked: work.picked };
    try {
      return await this.send(work, key, runId, progress);
    } catch (error) {
      return this.afterFailure(work, key, runId, progress, error);
    }
  }

  /**
   * Why the revision is refused before anything is claimed, or null. Not a pure check: a picked revision at its
   * attempt limit also has its staging row failed (E, MAX_ATTEMPTS_REACHED) here.
   */
  private async refusalBeforeClaim(
    work: TriggerWork,
    key: StagingKey,
    runId: string,
  ): Promise<string | null> {
    if (!Number.isInteger(work.seqNo) || work.seqNo < 1) return 'INVALID_CIF_MOD_NO';
    if (work.higherRows > 0) return 'HIGHER_SEQ_NO_EXISTS';
    // Only a picked revision (retry pass) is refused here: a ready row's count may hold claims recoverStale handed back
    // before the trigger was picked (REIS never called). retryOrGiveUp still ends it after that attempt.
    if (work.picked && work.retryCount >= this.options.maxAttempts) {
      // only the row exactly as the retry pass read it (N, same RETRY_COUNT and REQ_DATE): a row claimed or changed
      // meanwhile belongs to someone else, and neither it nor the trigger is touched
      const failed = await this.staging.failNew(
        key,
        { error: 'MAX_ATTEMPTS_REACHED' },
        { retryCount: work.retryCount, reqDate: work.stagingReqDate ?? null },
        this.options.maxAttempts,
      );
      if (!failed) {
        this.logger.warn({
          event: 'flexcube.trigger.claimHeldElsewhere',
          runId,
          kycRefNo: work.kycRefNo,
          seqNo: work.seqNo,
        });
        return HELD_ELSEWHERE;
      }
      return 'MAX_ATTEMPTS_REACHED';
    }
    return null;
  }

  /** Claims the staging row, reads the KYC, picks the trigger, sends the revision and records the result. */
  private async send(
    work: TriggerWork,
    key: StagingKey,
    runId: string,
    progress: Progress,
  ): Promise<ItemResult> {
    if (
      work.revaluation &&
      work.stagingRows === 0 &&
      (await this.revaluationUnchanged(work, runId))
    ) {
      return SKIPPED;
    }
    if (work.stagingRows === 0 && !(await this.staging.insertNew(key, randomUUID()))) {
      return SKIPPED; // another instance took it
    }
    progress.step = 'claim';
    const claim = work.recheck
      ? await this.staging.reclaimFailed(key)
      : await this.staging.claim(key);
    if (!claim) return this.notClaimed(work, key, runId);
    progress.claim = claim;

    progress.step = 'load';
    const request = await this.loadRequest(work);
    if (
      work.recheck &&
      work.previousRequest !== undefined &&
      (await this.unchanged(work, request))
    ) {
      // REIS refused exactly this request: wait until the data is corrected in FLEXCUBE.
      await this.staging.unclaimFailed(claim);
      return SKIPPED;
    }

    if (!progress.picked) {
      progress.step = 'pick';
      if (!(await this.triggers.markPicked(work))) {
        // FCUBS moved the trigger or the CIF changed: next pass decides
        await this.giveBackClaim(work, claim);
        return SKIPPED;
      }
      progress.picked = true;
    }

    if (this.options.scanTimeEnabled) await this.markScanTime(work, runId);

    // V1.6: the relationships a company's previous answered revision held (read before REIS is called: a database
    // failure here is a technical one, nothing was sent)
    const previousRequest =
      work.customerType === 'CORPORATE' ? await this.staging.lastAnsweredRequest(key) : undefined;

    progress.step = 'submit';
    const result = await this.workflow.submit(request, {
      seqNo: work.seqNo,
      ...(previousRequest !== undefined ? { previousRequest } : {}),
    });
    progress.step = 'complete';
    return { outcome: await this.record(work, claim, result), technical: false };
  }

  /** The row could not be claimed: someone else holds it, or the revision is done or failed. */
  private async notClaimed(work: TriggerWork, key: StagingKey, runId: string): Promise<ItemResult> {
    if (work.picked || work.recheck) return SKIPPED;
    if (await this.staging.alreadySent(key)) {
      // U again for a revision REIS already answered: nothing is sent twice. The trigger goes back to P (done)
      // and a PENDING answer stored before REIS_FINAL_STATUS was written gets PENDING now; a row that only says
      // {"duplicate":...} gets REIS' answer back from the local case.
      await this.staging.markPendingAnswer(key);
      const answer = await this.workflow.storedAnswer(work.kycRefNo, work.seqNo);
      if (answer) await this.staging.repairDuplicateResponse(key, answer);
      await this.triggers.markPicked(work);
      this.logger.warn({
        event: 'flexcube.trigger.alreadySent',
        runId,
        kycRefNo: work.kycRefNo,
        seqNo: work.seqNo,
      });
      return SKIPPED;
    }
    if (await this.staging.stillOpen(key)) {
      // Another claim won (the row is N again or W): the trigger stays U and a later pass claims the row. A worker
      // that died before picking the trigger left it W; recoverStale hands it back as N after STALE_CLAIM_MINUTES.
      this.logger.log({
        event: 'flexcube.trigger.stillOpen',
        runId,
        kycRefNo: work.kycRefNo,
        seqNo: work.seqNo,
      });
      return SKIPPED;
    }
    // Failed (E), or left at W by another program (nothing recovers it): trigger E. A failed row that carries a
    // recheck marker comes back through the recheck pass; anything else needs a person.
    return this.refuse(work, runId, 'REVISION_ALREADY_STAGED');
  }

  /** The KYC as FLEXCUBE holds it now, carrying the trigger row's CIF (both sources must agree). */
  private async loadRequest(work: TriggerWork): Promise<FlexcubeCustomerRequest> {
    const raw = await this.details.load(work);
    if (raw.CUSTOMER_NO != null && requireCif(raw.CUSTOMER_NO) !== work.customerNo) {
      throw new CifSourcesDisagreeError();
    }
    return { ...raw, CUSTOMER_NO: work.customerNo };
  }

  /** A claim given back before REIS was called: E again for a recheck, N for a new revision (nothing counted). */
  private giveBackClaim(work: TriggerWork, claim: StagingClaim): Promise<boolean> {
    return work.recheck ? this.staging.unclaimFailed(claim) : this.staging.release(claim);
  }

  /** Leaves the row and the trigger in a defined state after a failure at `progress.step`. */
  private async afterFailure(
    work: TriggerWork,
    key: StagingKey,
    runId: string,
    progress: Progress,
    error: unknown,
  ): Promise<ItemResult> {
    const code = errorCode(error);
    this.logger.error({
      event: 'flexcube.trigger.failed',
      runId,
      kycRefNo: work.kycRefNo,
      seqNo: work.seqNo,
      step: progress.step,
      error: code,
    });
    const claim = progress.claim;
    if (progress.step === 'submit' && claim) {
      // REIS may or may not have been reached: another attempt later.
      const outcome = await this.retryOrGiveUp(work, claim, {
        response: { error: code, delivery: 'UNCERTAIN' },
      }).catch((): Outcome => 'failed');
      return { outcome, technical: false };
    }
    if (progress.step === 'complete') {
      // REIS answered but the result could not be stored: the row stays W and is recovered as stale.
      return { outcome: 'failed', technical: true };
    }
    if (isTechnical(error)) {
      if (claim) await this.releaseAfterTechnicalError(work, claim, progress.picked, code);
      return { outcome: 'failed', technical: true };
    }
    // The KYC itself cannot be sent (missing details, CIF mismatch): E, a corrected CIF comes back as U.
    if (claim) {
      let owned: boolean;
      try {
        owned = await this.staging.fail(claim, { error: code.slice(0, 60), stage: 'VALIDATION' });
      } catch (writeError) {
        // the reason could not be stored: the row stays W (recovered as stale), the trigger is not touched
        return { outcome: 'failed', technical: isTechnical(writeError) };
      }
      if (!owned) {
        // the row is no longer ours (recovered and claimed again): its new owner decides, the trigger is not touched
        this.logger.warn({
          event: 'flexcube.trigger.claimLost',
          runId,
          kycRefNo: work.kycRefNo,
          seqNo: work.seqNo,
        });
        return { outcome: 'failed', technical: false };
      }
    }
    await this.markError(work, progress.picked || work.picked);
    return { outcome: 'failed', technical: false };
  }

  /**
   * Database problem before REIS: the claim is given back. A picked trigger needs a counted attempt so that the
   * retry pass finds the row again. Best effort: a row this cannot move is recovered as stale.
   */
  private async releaseAfterTechnicalError(
    work: TriggerWork,
    claim: StagingClaim,
    picked: boolean,
    code: string,
  ): Promise<void> {
    await (
      picked
        ? this.staging.scheduleRetry(claim, { response: { error: code } })
        : this.giveBackClaim(work, claim)
    ).catch(() => false);
  }

  /**
   * An R whose KYC data builds exactly the latest request sent to REIS is not sent again: the trigger goes back to P,
   * nothing is staged. Data that cannot be read or built goes the normal way (staged, E with its reason).
   */
  private async revaluationUnchanged(work: TriggerWork, runId: string): Promise<boolean> {
    if (work.previousRequest === undefined) return false;
    let same: boolean;
    try {
      same = await this.unchanged(work, await this.loadRequest(work));
    } catch {
      return false;
    }
    if (!same) return false;
    await this.triggers.markPicked(work);
    this.logger.warn({
      event: 'flexcube.trigger.revaluationUnchanged',
      runId,
      kycRefNo: work.kycRefNo,
      seqNo: work.seqNo,
    });
    return true;
  }

  /** Best effort: a failed SCAN_TIME write is logged and never stops the send. */
  private async markScanTime(work: TriggerWork, runId: string): Promise<void> {
    try {
      await this.triggers.markScanTime(work);
    } catch (error) {
      this.logger.warn({
        event: 'flexcube.trigger.scanTimeFailed',
        runId,
        kycRefNo: work.kycRefNo,
        seqNo: work.seqNo,
        error: errorCode(error),
      });
    }
  }

  /** The request built from today's data is the one REIS already refused. */
  private async unchanged(work: TriggerWork, request: FlexcubeCustomerRequest): Promise<boolean> {
    let previous: unknown;
    try {
      previous = JSON.parse(work.previousRequest as string);
    } catch {
      return false;
    }
    return (
      JSON.stringify(withoutNameCase(await this.workflow.preview(request))) ===
      JSON.stringify(withoutNameCase(previous))
    );
  }

  /** Stores the workflow result on the staging row and decides retry / done. */
  private async record(
    work: TriggerWork,
    claim: StagingClaim,
    result: KycSubmissionResult,
  ): Promise<Outcome> {
    switch (result.outcome) {
      case 'ONBOARDED': {
        const pending = result.reisOnboardingStatus === ReisOnboardingStatus.PENDING;
        await this.completeWithFinal(
          claim,
          {
            status: StagingProcessStatus.SUCCESS,
            request: result.reisRequest,
            response: result.reisResponse,
          },
          pending ? StagingFinalStatus.PENDING : undefined,
        );
        return 'sent';
      }
      case 'FAILED': {
        const response = { error: result.code, stage: result.stage, detail: result.message };
        if (RETRYABLE.has(result.persistedStatus)) {
          return this.retryOrGiveUp(work, claim, { request: result.reisRequest, response });
        }
        await this.staging.complete(claim, {
          status: StagingProcessStatus.ERROR,
          request: result.reisRequest,
          response,
        });
        await this.markError(work, true);
        return 'failed';
      }
      case 'DUPLICATE': {
        if (!ALREADY_AT_REIS.has(result.reason)) {
          await this.staging.complete(claim, {
            status: StagingProcessStatus.ERROR,
            response: { duplicate: result.reason },
          });
          await this.markError(work, true);
          return 'failed';
        }
        // REIS already answered this revision (the staging row was recreated): restore its answer from the case.
        const c = result.kycCase;
        await this.completeWithFinal(
          claim,
          { status: StagingProcessStatus.SUCCESS, response: reisAnswerFromCase(c) },
          stagingWordFor(c.finalStatus, c.reisOnboardingStatus),
        );
        return 'sent';
      }
    }
  }

  /** S with REIS_FINAL_STATUS (when given); if the table refuses that value, the row is stored without it. */
  private async completeWithFinal(
    claim: StagingClaim,
    done: { status: StagingProcessStatus.SUCCESS; request?: object; response?: object },
    finalStatus: StagingFinalWord | undefined,
  ): Promise<void> {
    if (finalStatus === undefined) return this.staging.complete(claim, done);
    try {
      await this.staging.complete(claim, { ...done, finalStatus });
    } catch (error) {
      if (oracleErrorCode(error) === undefined) throw error;
      this.logger.warn({ event: 'flexcube.staging.finalStatusRefused', error: oraCode(error) });
      await this.staging.complete(claim, done);
    }
  }

  /** Another attempt after the delay, or E when this was the last one. */
  private async retryOrGiveUp(
    work: TriggerWork,
    claim: StagingClaim,
    attempt: { request?: object; response: object },
  ): Promise<Outcome> {
    if (work.retryCount + 1 < this.options.maxAttempts) {
      await this.staging.scheduleRetry(claim, attempt);
      return 'retrying';
    }
    await this.staging.complete(claim, {
      status: StagingProcessStatus.ERROR,
      request: attempt.request,
      response: { ...attempt.response, attempts: work.retryCount + 1 },
    });
    // only called once the trigger is P (submit step, or the answer of a submission)
    await this.markError(work, true);
    return 'failed';
  }

  private async refuse(work: TriggerWork, runId: string, reason: string): Promise<ItemResult> {
    this.logger.warn({
      event: 'flexcube.trigger.refused',
      runId,
      kycRefNo: work.kycRefNo,
      seqNo: work.seqNo,
      reason,
    });
    await this.markError(work, work.picked);
    return { outcome: 'failed', technical: false };
  }

  /** `picked`: the trigger is P because of this work item (this pass, or an earlier one for a retry). */
  private async markError(work: TriggerWork, picked: boolean): Promise<void> {
    await this.triggers.markError(work, picked).catch(() => false);
  }
}
