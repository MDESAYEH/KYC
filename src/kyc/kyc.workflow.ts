import { Logger } from '@nestjs/common';
import { CanonicalKycCustomer, CustomerType } from '../canonical';
import { ReisOnboardingRequest, ReisOnboardingResponse, ReisRelationEntry } from '../reis/dto';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../common/kyc-status';
import { FlexcubeCustomerRequest } from '../flexcube/dto/flexcube-customer.request';
import {
  IFlexcubeStatusUpdater,
  IFlexcubeToCanonicalMapper,
} from '../flexcube/flexcube.interfaces';
import { KycCase, NewKycCase } from '../persistence/kyc-case';
import { DuplicateKycCaseError } from '../persistence/persistence.errors';
import { InvalidFieldValueError } from '../canonical/transformation.errors';
import { IKycCaseRepository, RETRYABLE_STATUSES } from '../persistence/persistence.interfaces';
import { CifIdentityError, requireCif } from '../reis/cif-identity';
import { ReisClientError } from '../reis/reis.errors';
import { ICanonicalToReisTransformer, IReisOnboardingClient } from '../reis/reis.interfaces';
import { FlexcubeFinalStatusNotifier } from './flexcube-final-status.notifier';
import {
  classifyPreReisFailure,
  classifyReisFailure,
  FailureClassification,
} from './kyc-failure.classifier';
import {
  DuplicateReason,
  KycSubmissionResult,
  reisAnswerFromCase,
  SubmissionDuplicate,
  SubmissionFailed,
  SubmissionOnboarded,
} from './kyc-submission.result';
import { IKycWorkflow, SubmitOptions } from './kyc.interfaces';
import { localDate, removedRelations, toV16Calls } from '../reis/reis-v16';

/** Why an existing case of the same revision is not sent again (retryable statuses are reopened instead). */
const DUPLICATE_REASON: Partial<Record<KycRequestStatus, DuplicateReason>> = {
  [KycRequestStatus.REIS_CLEAN]: 'ALREADY_CLEAN',
  [KycRequestStatus.REIS_PENDING]: 'AWAITING_FINAL_STATUS',
  [KycRequestStatus.REIS_REJECTED]: 'ALREADY_REJECTED',
  [KycRequestStatus.FINALIZED]: 'ALREADY_FINALIZED',
};

/**
 * Statuses whose case the same revision may reopen. The poller decides when a revision is sent again (staging row
 * claimed): a revision REIS refused (FAILED_PERMANENT) is sent again when FCUBS sets U or the recheck finds
 * corrected data.
 */
const REOPENABLE: readonly KycRequestStatus[] = [
  ...RETRYABLE_STATUSES,
  KycRequestStatus.FAILED_PERMANENT,
];

const MISSING_KYC_REF_NO: FailureClassification = {
  stage: 'VALIDATION',
  code: 'MISSING_REQUIRED_FIELD',
  message: 'Required field "KYC_REF_NO" is missing or blank',
  requestMayHaveReachedReis: false,
  persist: KycRequestStatus.VALIDATION_FAILED,
};

/** A request that can be sent: the REIS body and the identity it carries. */
interface Prepared {
  canonicalType: CustomerType;
  reisRequest: ReisOnboardingRequest;
  reisSystemId: string;
}

/**
 * One submission of a FLEXCUBE customer to REIS:
 *
 *   FLEXCUBE request -> mapper -> transformer (systemId = CIF) -> case -> REIS onboard -> case result
 *   -> REIS_FINAL_STATUS at once for CLEAN / REJECT (PENDING is finished by the REIS callback)
 *
 * Identity: REIS systemId = the FLEXCUBE CIF (CUSTOMER_NO); KYC_REF_NO + SEQ_NO stay the internal key.
 * - The same revision is sent again only while REIS has not answered it (RETRYABLE_STATUSES); the poller decides
 *   when (attempt limit and delay).
 * - A higher SEQ_NO (revaluation, trigger R) replaces a closed previous revision.
 * - Validation / mapping errors happen before REIS is called.
 * - Logs carry the KYC reference, codes and statuses; never names, payloads or REIS free text.
 */
/** openCase: the CIF is already the REIS identity of another KYC's case. */
const CIF_OF_ANOTHER_KYC = Symbol('CIF_OF_ANOTHER_KYC');

/** Revisions whose last failure is remembered, to log a failure that repeats unchanged only once. */
const MAX_REMEMBERED_FAILURES = 5000;

/**
 * relationEndDate of an owner removed in this revision (Abhilash 22/12/2026): the revision's date in FLEXCUBE
 * (STTM_KYC_MASTER CHECKER_DT_STAMP, else MAKER_DT_STAMP). Today's local date only if FLEXCUBE gave none.
 */
export function relationEndDate(kycChangeDate: string | undefined, now: Date = new Date()): string {
  return kycChangeDate !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(kycChangeDate)
    ? kycChangeDate
    : localDate(now);
}

export class KycWorkflow implements IKycWorkflow {
  private readonly logger = new Logger(KycWorkflow.name);
  private readonly finalStatus: FlexcubeFinalStatusNotifier;
  /** `<kycRefNo>#<seqNo>` -> `<code>|<detail>` of its last logged failure */
  private readonly lastFailure = new Map<string, string>();

  constructor(
    private readonly mapper: IFlexcubeToCanonicalMapper,
    private readonly transformer: ICanonicalToReisTransformer,
    private readonly cases: IKycCaseRepository,
    private readonly reis: IReisOnboardingClient,
    flexcube: IFlexcubeStatusUpdater,
  ) {
    this.finalStatus = new FlexcubeFinalStatusNotifier(flexcube, cases);
  }

  async submit(
    request: FlexcubeCustomerRequest,
    options: SubmitOptions,
  ): Promise<KycSubmissionResult> {
    const { seqNo } = options;
    if (!Number.isInteger(seqNo) || seqNo < 1) {
      throw new Error('Internal error: seqNo must be a positive integer');
    }
    const kycRefNo = request?.KYC_REF_NO;
    if (typeof kycRefNo !== 'string' || kycRefNo.trim() === '') {
      return this.failure(MISSING_KYC_REF_NO, null);
    }

    // 1. Idempotency: a revision REIS accepted (CLEAN / PENDING / REJECT / final) is never sent again. A newer
    //    SEQ_NO (revaluation) is allowed once the previous revision is closed.
    const existing = await this.cases.findByKycRefNo(kycRefNo);
    const amendment = existing !== null && seqNo > existing.seqNo;
    if (existing && !amendment && !REOPENABLE.includes(existing.internalRequestStatus)) {
      return this.duplicate(existing);
    }

    // 2. Validate, normalize and transform. Any failure here means REIS is never called.
    const prepared = await this.prepare(request);
    if ('failure' in prepared) {
      if (amendment) {
        // A rejected amendment never touches the previous (closed) submission's case.
        return {
          ...(await this.failure(prepared.failure, null, { kycRefNo, seqNo })),
          kycCase: existing,
        };
      }
      return this.failBeforeReis(request, kycRefNo, seqNo, existing, prepared.failure);
    }

    // 3. Create (or reopen) the case.
    const opened = await this.openCase({ kycRefNo, seqNo, existing, amendment, ...prepared });
    if (opened === CIF_OF_ANOTHER_KYC) {
      // REIS is never called: sending would write this KYC over the other one's REIS customer
      return {
        ...(await this.failure(
          {
            stage: 'IDENTITY',
            code: 'CIF_LINKED_TO_ANOTHER_KYC',
            message:
              'The CIF is already the REIS identity of another KYC_REF_NO in the adapter; nothing was sent to REIS',
            requestMayHaveReachedReis: false,
            persist: KycRequestStatus.FAILED_PERMANENT,
          },
          null,
          { kycRefNo, seqNo },
        )),
        reisRequest: prepared.reisRequest,
      };
    }
    if ('outcome' in opened) return opened;

    // 4. and 5. Call REIS (V1.6: removed relationships, related parties, then the customer) and record its answer.
    return this.sendToReis(
      opened,
      prepared.reisRequest,
      options.previousRequest,
      request.corporate?.KYC_CHANGE_DATE,
    );
  }

  /** Mapping and transformation (systemId = CIF): the REIS request, or why it cannot be built. */
  private async prepare(
    request: FlexcubeCustomerRequest,
  ): Promise<Prepared | { failure: FailureClassification }> {
    let canonical: CanonicalKycCustomer;
    let reisRequest: ReisOnboardingRequest;
    try {
      canonical = this.mapper.map(request);
      reisRequest = await this.toReisRequest(canonical);
    } catch (error) {
      const failure = classifyPreReisFailure(error);
      if (!failure) throw error; // unexpected: do not hide bugs
      return { failure };
    }
    const reisSystemId = this.identityOf(request);
    if (reisSystemId === null || reisRequest.systemId !== reisSystemId) {
      throw new Error('Internal error: REIS systemId does not match the submission identity');
    }
    const waiting = await this.relatedCustomersNotInReis(reisRequest);
    if (waiting !== null) return { failure: waiting };
    return { canonicalType: canonical.customerType, reisRequest, reisSystemId };
  }

  /**
   * FLEXCUBE_KEYPERSON_IDENTITY = CIF_REFERENCE: a key person referenced as an existing REIS customer must have been
   * answered by REIS (their own KYC sent) before the company, or REIS refuses the unknown relation. Until then the
   * company fails validation and the recheck tries it again (every FLEXCUBE_SYNC_RECHECK_DELAY_MS).
   */
  private async relatedCustomersNotInReis(
    reisRequest: ReisOnboardingRequest,
  ): Promise<FailureClassification | null> {
    const entries = (reisRequest.relations ?? []) as ReisRelationEntry[];
    for (const [n, r] of entries.entries()) {
      if (!('existingCustomer' in r) || r.existingCustomer !== true) continue;
      const person = await this.cases.findByKycRefNo(r.kycRefNo);
      if (!person || (person.reisCustomerId === null && person.reisId === null)) {
        return {
          stage: 'VALIDATION',
          code: 'RELATED_PARTY_NOT_IN_REIS',
          message: `RELATED_PARTIES[${n}].KYC_ID: the key person's own KYC has not been answered by REIS yet`,
          requestMayHaveReachedReis: false,
          persist: KycRequestStatus.VALIDATION_FAILED,
        };
      }
    }
    return null;
  }

  /** Creates the case, or reopens it for a retry or an amendment; a concurrent submission wins as DUPLICATE. */
  private async openCase(
    p: Prepared & { kycRefNo: string; seqNo: number; existing: KycCase | null; amendment: boolean },
  ): Promise<KycCase | SubmissionDuplicate | typeof CIF_OF_ANOTHER_KYC> {
    let kycCase: KycCase;
    if (p.existing) {
      const reopened = p.amendment
        ? await this.cases.reopenForAmendment(p.existing.internalId, p.seqNo, p.canonicalType)
        : await this.cases.reopenForRetry(p.existing.internalId, p.canonicalType, REOPENABLE);
      if (!reopened) {
        return this.duplicate((await this.cases.findByKycRefNo(p.kycRefNo)) ?? p.existing);
      }
      kycCase = reopened;
    } else {
      const created = await this.createCase({
        kycRefNo: p.kycRefNo,
        customerType: p.canonicalType,
        // The trimmed CIF, as in failBeforeReis: every case stores the same value.
        customerNo: p.reisSystemId,
        seqNo: p.seqNo,
        reisSystemId: p.reisSystemId,
      });
      if (created === CIF_OF_ANOTHER_KYC || 'outcome' in created) return created;
      kycCase = created;
    }
    if (!kycCase.customerNo) {
      kycCase = await this.cases.attachCustomerNo(kycCase.internalId, p.reisSystemId);
    }
    return kycCase;
  }

  /**
   * REIS V1.6 (each call authenticates afresh; retries are the poller's decision):
   *  1. relationships the previous answered revision held and this one no longer holds are ended
   *     (upsert-connexions-customer), BEFORE the new revision (Vneuron 22/12/2026);
   *  2. one call per related party (formId 3 / 4); HTTP 200 is enough, its status does not matter;
   *  3. the customer, its relations by reference only.
   * The first failure stops the sequence: the customer is never sent without all its related parties. A sequence sent
   * again repeats every step: REIS updates a relation or a customer sent again with the same systemId, it never
   * creates a second one (Vneuron 22/12/2026). `reisRequest` (the plan, with every relation's data) is what the
   * staging REQUEST column keeps.
   */
  private async sendToReis(
    kycCase: KycCase,
    reisRequest: ReisOnboardingRequest,
    previousRequest: string | undefined,
    kycChangeDate: string | undefined,
  ): Promise<KycSubmissionResult> {
    const endDate = relationEndDate(kycChangeDate);
    const removed = removedRelations(previousRequest, reisRequest, endDate);
    if (removed.kind === 'REMOVED' && endDate !== kycChangeDate) {
      // FLEXCUBE gave no usable revision date: the relationships are ended with today's date (to be checked)
      this.logger.warn({
        event: 'reis.relations.endDateFallback',
        correlationId: kycCase.internalId,
        relations: removed.disable.length,
      });
    }
    if (removed.kind === 'UNREADABLE') {
      // never guess which owners left: a person looks at it
      return {
        ...(await this.failure(
          {
            stage: 'REIS_DISABLE_RELATION',
            code: 'PREVIOUS_REQUEST_UNREADABLE',
            message:
              'The previous request of this KYC cannot be read: removed relationships are unknown',
            requestMayHaveReachedReis: false,
            persist: KycRequestStatus.FAILED_PERMANENT,
          },
          kycCase,
        )),
        reisRequest,
      };
    }
    const calls = toV16Calls(reisRequest);
    const context = { correlationId: kycCase.internalId };
    await this.cases.updateInternalStatus(kycCase.internalId, KycRequestStatus.SUBMITTED_TO_REIS);
    let response: ReisOnboardingResponse;
    try {
      if (removed.kind === 'REMOVED') await this.reis.disableRelations(removed.disable, context);
      for (const relation of calls.relations) await this.reis.onboardRelation(relation, context);
      response = await this.reis.onboard(calls.customer, context);
    } catch (error) {
      if (error instanceof ReisClientError) {
        return { ...(await this.failure(classifyReisFailure(error), kycCase)), reisRequest };
      }
      // Unknown error after the request may have been sent: record uncertainty, then surface it.
      await this.cases.recordDeliveryUncertain(kycCase.internalId, {
        code: 'UNEXPECTED_ERROR',
        message: 'Unexpected error while calling REIS',
      });
      throw error;
    }
    return this.recordAnswer(kycCase, reisRequest, response);
  }

  /** Stores REIS' answer (CLEAN / PENDING / REJECT stay distinct) and tells FLEXCUBE an immediate decision. */
  private async recordAnswer(
    kycCase: KycCase,
    reisRequest: ReisOnboardingRequest,
    response: ReisOnboardingResponse,
  ): Promise<SubmissionOnboarded> {
    const updated = await this.cases.recordOnboardingResult(kycCase.internalId, {
      reisOnboardingStatus: response.status,
      riskCalculationId:
        response.riskCalculationId == null ? null : String(response.riskCalculationId),
      reisId: response.reisId == null ? null : String(response.reisId),
      // REIS response text is persisted on purpose, but is never logged (see the log call below).
      instruction: response.instruction,
      errorMessage: response.errorMessage,
    });
    // CLEAN / REJECT are final at once (no webhook follows): tell FLEXCUBE now.
    const final = await this.notifyFlexcubeIfFinal(updated);
    this.logger.log({
      event: 'kyc.submission.onboarded',
      kycRefNo: updated.kycRefNo,
      seqNo: updated.seqNo,
      internalId: updated.internalId,
      reisOnboardingStatus: response.status,
      internalRequestStatus: updated.internalRequestStatus,
    });
    return {
      outcome: 'ONBOARDED',
      reisOnboardingStatus: response.status,
      instruction: response.instruction,
      errorMessage: response.errorMessage,
      kycCase: final,
      reisRequest,
      reisResponse: response,
    };
  }

  /**
   * After an immediate final decision (CLEAN -> CUSTOMER, REJECT -> BLOCKED) the FLEXCUBE update is attempted
   * once. A failure never loses the REIS decision: it is recorded as FAILED on the case.
   */
  private async notifyFlexcubeIfFinal(kycCase: KycCase): Promise<KycCase> {
    if (
      kycCase.finalStatus === null ||
      kycCase.flexcubeUpdateStatus !== FlexcubeUpdateStatus.PENDING
    ) {
      return kycCase;
    }
    return (await this.finalStatus.push(kycCase, kycCase.finalStatus)).kycCase;
  }

  async storedAnswer(kycRefNo: string, seqNo: number): Promise<object | null> {
    const c = await this.cases.findByKycRefNo(kycRefNo);
    if (!c || c.seqNo !== seqNo || c.reisOnboardingStatus === null) return null;
    return reisAnswerFromCase(c);
  }

  async preview(request: FlexcubeCustomerRequest): Promise<object> {
    return this.toReisRequest(this.mapper.map(request));
  }

  // ---- identity: REIS systemId = CIF -------------------------------------------------------

  /** The field mapping with systemId = CIF; a related party may not carry the same systemId. */
  private async toReisRequest(canonical: CanonicalKycCustomer): Promise<ReisOnboardingRequest> {
    const systemId = requireCif(canonical.customerNo);
    const request = await this.transformer.transform(canonical);
    if (request.relations.some((relation) => relation.systemId === systemId)) {
      throw new InvalidFieldValueError('relation.systemId', 'collides with the primary CIF');
    }
    return { ...request, systemId };
  }

  /** The CIF of the request, or null when it has none. */
  private identityOf(request: FlexcubeCustomerRequest): string | null {
    try {
      return requireCif(request?.CUSTOMER_NO);
    } catch (error) {
      if (error instanceof CifIdentityError) return null;
      throw error;
    }
  }

  // ---- helpers ---------------------------------------------------------------------------

  private duplicate(kycCase: KycCase): SubmissionDuplicate {
    const reason = DUPLICATE_REASON[kycCase.internalRequestStatus] ?? 'IN_PROGRESS';
    this.logger.warn({
      event: 'kyc.submission.duplicate',
      kycRefNo: kycCase.kycRefNo,
      seqNo: kycCase.seqNo,
      internalId: kycCase.internalId,
      reason,
      internalRequestStatus: kycCase.internalRequestStatus,
    });
    return { outcome: 'DUPLICATE', reason, kycCase };
  }

  /**
   * Persists a failure raised before REIS was contacted. A new case records the submission's SEQ_NO and CIF:
   * corrected data of the same revision is then a retry of this case, not an amendment.
   */
  private async failBeforeReis(
    request: FlexcubeCustomerRequest,
    kycRefNo: string,
    seqNo: number,
    existing: KycCase | null,
    classification: FailureClassification,
  ): Promise<KycSubmissionResult> {
    let kycCase: KycCase | null = existing;
    const customerType = this.customerTypeOf(request);
    const reisSystemId = this.identityOf(request);
    if (!kycCase && customerType && reisSystemId !== null) {
      const created = await this.createCase({
        kycRefNo,
        customerType,
        customerNo: reisSystemId,
        seqNo,
        reisSystemId,
      });
      // the CIF is another KYC's REIS identity: the data failure is reported without a case of its own
      if (created !== CIF_OF_ANOTHER_KYC) {
        if ('outcome' in created) return created;
        kycCase = created;
      }
    }
    return this.failure(classification, kycCase, { kycRefNo, seqNo });
  }

  /** Creates the case; when a concurrent submission created it first, that case is the DUPLICATE answer. */
  private async createCase(
    input: NewKycCase,
  ): Promise<KycCase | SubmissionDuplicate | typeof CIF_OF_ANOTHER_KYC> {
    try {
      return await this.cases.create(input);
    } catch (error) {
      if (error instanceof DuplicateKycCaseError) {
        const winner = await this.cases.findByKycRefNo(input.kycRefNo);
        if (winner) return this.duplicate(winner);
        // no case of this KYC_REF_NO: the CIF (REIS systemId) is another KYC's case
        return CIF_OF_ANOTHER_KYC;
      }
      throw error;
    }
  }

  private customerTypeOf(request: FlexcubeCustomerRequest): CustomerType | null {
    if (request.CUSTOMER_TYPE === 'INDIVIDUAL') return CustomerType.INDIVIDUAL;
    if (request.CUSTOMER_TYPE === 'CORPORATE') return CustomerType.CORPORATE;
    return null;
  }

  private async failure(
    c: FailureClassification,
    kycCase: KycCase | null,
    /** the revision, for the log when no case is stored */
    revision?: { kycRefNo?: string; seqNo?: number },
  ): Promise<SubmissionFailed> {
    let saved = kycCase;
    if (kycCase) {
      const error = { code: c.code, message: c.message };
      switch (c.persist) {
        case KycRequestStatus.VALIDATION_FAILED:
          saved = await this.cases.recordValidationFailure(kycCase.internalId, error);
          break;
        case KycRequestStatus.FAILED_RETRYABLE:
          saved = await this.cases.recordRetryableError(kycCase.internalId, error);
          break;
        case KycRequestStatus.FAILED_PERMANENT:
          saved = await this.cases.recordPermanentError(kycCase.internalId, error);
          break;
        case KycRequestStatus.DELIVERY_UNCERTAIN:
          saved = await this.cases.recordDeliveryUncertain(kycCase.internalId, error);
          break;
      }
    }
    // A revision rechecked every minute with the same bad data fails the same way: logged once (warn), then at
    // debug until the failure changes, so the log shows each problem once.
    const kycRefNo = saved?.kycRefNo ?? revision?.kycRefNo;
    const seqNo = saved?.seqNo ?? revision?.seqNo;
    const key = kycRefNo !== undefined ? `${kycRefNo}#${seqNo}` : null;
    const signature = `${c.code}|${c.message}`;
    const repeated = key !== null && this.lastFailure.get(key) === signature;
    if (key !== null && !repeated) {
      this.lastFailure.delete(key);
      this.lastFailure.set(key, signature);
      if (this.lastFailure.size > MAX_REMEMBERED_FAILURES) {
        this.lastFailure.delete(this.lastFailure.keys().next().value as string);
      }
    }
    this.logger[repeated ? 'debug' : 'warn']({
      event: 'kyc.submission.failed',
      repeated,
      kycRefNo,
      seqNo,
      internalId: saved?.internalId,
      stage: c.stage,
      code: c.code,
      detail: c.message,
      persistedStatus: c.persist,
      requestMayHaveReachedReis: c.requestMayHaveReachedReis,
    });
    return {
      outcome: 'FAILED',
      stage: c.stage,
      code: c.code,
      message: c.message,
      requestMayHaveReachedReis: c.requestMayHaveReachedReis,
      persistedStatus: c.persist,
      kycCase: saved,
    };
  }
}
