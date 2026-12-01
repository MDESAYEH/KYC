import { randomUUID } from 'node:crypto';
import { CustomerType } from '../../src/canonical';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../../src/common/kyc-status';
import {
  CaseError,
  FinalStatusResult,
  FlexcubeUpdateResult,
  KycCase,
  NewKycCase,
  OnboardingResult,
} from '../../src/persistence/kyc-case';
import {
  CustomerNoConflictError,
  DuplicateKycCaseError,
  KycCaseNotFoundError,
} from '../../src/persistence/persistence.errors';
import {
  AmendmentOptions,
  IKycCaseRepository,
  RETRYABLE_STATUSES,
} from '../../src/persistence/persistence.interfaces';
import { ReisFinalStatus, ReisOnboardingStatus } from '../../src/reis/reis-status';

const IMMEDIATE_FINAL: Partial<Record<ReisOnboardingStatus, ReisFinalStatus>> = {
  [ReisOnboardingStatus.CLEAN]: ReisFinalStatus.CUSTOMER,
  [ReisOnboardingStatus.REJECT]: ReisFinalStatus.BLOCKED,
};

const INTERNAL_FOR_ONBOARDING: Record<ReisOnboardingStatus, KycRequestStatus> = {
  [ReisOnboardingStatus.CLEAN]: KycRequestStatus.REIS_CLEAN,
  [ReisOnboardingStatus.PENDING]: KycRequestStatus.REIS_PENDING,
  [ReisOnboardingStatus.REJECT]: KycRequestStatus.REIS_REJECTED,
};

const cut = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

/**
 * In-memory IKycCaseRepository with the semantics of TypeOrmKycCaseRepository (the contract test runs the same
 * cases against both). Every read returns a copy, like a database would.
 */
export class InMemoryKycCaseRepository implements IKycCaseRepository {
  private readonly cases = new Map<string, KycCase>();
  /** SEQ_NO last marked SUBMITTED_TO_REIS per case (the TypeORM repository's sent_seq_no column). */
  private readonly sent = new Map<string, number>();
  /** Repository methods called, in order. */
  readonly calls: string[] = [];

  /**
   * Test setup: stores the case exactly as given. Its revision counts as sent to REIS, except a VALIDATION_FAILED
   * case without CIF (the back-fill rule of migration 1790000000006).
   */
  seed(kycCase: KycCase): KycCase {
    this.cases.set(kycCase.internalId, structuredClone(kycCase));
    const neverSent =
      kycCase.internalRequestStatus === KycRequestStatus.VALIDATION_FAILED &&
      kycCase.customerNo === null;
    if (!neverSent) this.sent.set(kycCase.internalId, kycCase.seqNo);
    return structuredClone(kycCase);
  }

  /** Stored state of a case (copy), for assertions. */
  get(internalId: string): KycCase | undefined {
    const c = this.cases.get(internalId);
    return c ? structuredClone(c) : undefined;
  }

  all(): KycCase[] {
    return [...this.cases.values()].map((c) => structuredClone(c));
  }

  async create(input: NewKycCase): Promise<KycCase> {
    this.calls.push('create');
    const reisSystemId = input.reisSystemId ?? input.kycRefNo;
    for (const c of this.cases.values()) {
      if (c.kycRefNo === input.kycRefNo || c.reisSystemId === reisSystemId) {
        throw new DuplicateKycCaseError(input.kycRefNo, reisSystemId);
      }
    }
    const now = new Date();
    const created: KycCase = {
      internalId: randomUUID(),
      kycRefNo: input.kycRefNo,
      customerNo: input.customerNo ?? null,
      reisSystemId,
      reisCustomerId: null,
      riskCalculationId: null,
      reisId: null,
      customerType: input.customerType,
      internalRequestStatus: KycRequestStatus.RECEIVED,
      reisOnboardingStatus: null,
      finalStatus: null,
      finalStatusAt: null,
      finalStatusReceivedCount: 0,
      conflictingFinalStatus: null,
      reisInstruction: null,
      reisErrorMessage: null,
      flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
      flexcubeUpdateErrorCode: null,
      flexcubeUpdateErrorMessage: null,
      flexcubeUpdatedAt: null,
      flexcubeUpdateAttemptCount: 0,
      flexcubeLastAttemptAt: null,
      seqNo: input.seqNo ?? 1,
      revisionCount: 1,
      retryCount: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    this.cases.set(created.internalId, created);
    return structuredClone(created);
  }

  async findByKycRefNo(kycRefNo: string): Promise<KycCase | null> {
    this.calls.push('findByKycRefNo');
    return this.findWhere((c) => c.kycRefNo === kycRefNo);
  }

  async findByReisCustomerId(reisCustomerId: number): Promise<KycCase | null> {
    this.calls.push('findByReisCustomerId');
    const found = [...this.cases.values()].filter(
      (c) => c.reisId === String(reisCustomerId) || c.reisCustomerId === reisCustomerId,
    );
    return found.length === 1 ? structuredClone(found[0]) : null;
  }

  async updateInternalStatus(internalId: string, status: KycRequestStatus): Promise<KycCase> {
    this.calls.push('updateInternalStatus');
    const updated = this.change(internalId, { internalRequestStatus: status });
    // The revision goes to REIS now (same rule as the TypeORM repository).
    if (status === KycRequestStatus.SUBMITTED_TO_REIS) this.sent.set(internalId, updated.seqNo);
    return updated;
  }

  async recordOnboardingResult(internalId: string, result: OnboardingResult): Promise<KycCase> {
    this.calls.push('recordOnboardingResult');
    const changes: Partial<KycCase> = {
      reisOnboardingStatus: result.reisOnboardingStatus,
      internalRequestStatus: INTERNAL_FOR_ONBOARDING[result.reisOnboardingStatus],
      lastErrorCode: null,
      lastErrorMessage: null,
    };
    const immediate = IMMEDIATE_FINAL[result.reisOnboardingStatus];
    if (immediate) {
      changes.finalStatus = immediate;
      changes.finalStatusAt = new Date();
      changes.flexcubeUpdateStatus = FlexcubeUpdateStatus.PENDING;
    }
    if (result.reisCustomerId !== undefined) changes.reisCustomerId = result.reisCustomerId;
    if (result.riskCalculationId !== undefined)
      changes.riskCalculationId = result.riskCalculationId;
    if (result.reisId !== undefined) changes.reisId = result.reisId;
    if (result.instruction !== undefined) {
      changes.reisInstruction = result.instruction === null ? null : cut(result.instruction, 4000);
    }
    if (result.errorMessage !== undefined) {
      changes.reisErrorMessage =
        result.errorMessage === null ? null : cut(result.errorMessage, 4000);
    }
    return this.change(internalId, changes);
  }

  async attachCustomerNo(internalId: string, customerNo: string): Promise<KycCase> {
    this.calls.push('attachCustomerNo');
    const current = this.require(internalId);
    if (current.customerNo === customerNo) return structuredClone(current);
    if (current.customerNo !== null) {
      throw new CustomerNoConflictError(internalId, current.customerNo, customerNo);
    }
    return this.change(internalId, { customerNo });
  }

  async recordValidationFailure(internalId: string, error: CaseError): Promise<KycCase> {
    this.calls.push('recordValidationFailure');
    return this.withError(internalId, KycRequestStatus.VALIDATION_FAILED, error);
  }

  async reopenForRetry(
    internalId: string,
    customerType: CustomerType,
    statuses: readonly KycRequestStatus[] = RETRYABLE_STATUSES,
  ): Promise<KycCase | null> {
    this.calls.push('reopenForRetry');
    const current = this.cases.get(internalId);
    if (!current || !statuses.includes(current.internalRequestStatus)) return null;
    return this.change(internalId, {
      internalRequestStatus: KycRequestStatus.RECEIVED,
      customerType,
      lastErrorCode: null,
      lastErrorMessage: null,
    });
  }

  async reopenForAmendment(
    internalId: string,
    seqNo: number,
    customerType: CustomerType,
    options: AmendmentOptions = {},
  ): Promise<KycCase | null> {
    this.calls.push('reopenForAmendment');
    if ((options.quietPeriodMs ?? 0) > 0) throw new Error('quiet period is not modelled here');
    const current = this.cases.get(internalId);
    const closed =
      current !== undefined &&
      (current.finalStatus !== null ||
        current.internalRequestStatus === KycRequestStatus.VALIDATION_FAILED ||
        current.internalRequestStatus === KycRequestStatus.FAILED_PERMANENT);
    if (!current || current.seqNo >= seqNo || !closed) return null;
    return this.change(internalId, {
      seqNo,
      // Counted unless the previous revision failed validation and never went to REIS (same rule as TypeORM).
      revisionCount:
        current.internalRequestStatus === KycRequestStatus.VALIDATION_FAILED &&
        this.sent.get(internalId) !== current.seqNo
          ? current.revisionCount
          : current.revisionCount + 1,
      customerType,
      internalRequestStatus: KycRequestStatus.RECEIVED,
      reisOnboardingStatus: null,
      riskCalculationId: null,
      reisId: null,
      reisInstruction: null,
      reisErrorMessage: null,
      finalStatus: null,
      finalStatusAt: null,
      finalStatusReceivedCount: 0,
      conflictingFinalStatus: null,
      flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
      flexcubeUpdateErrorCode: null,
      flexcubeUpdateErrorMessage: null,
      flexcubeUpdatedAt: null,
      flexcubeUpdateAttemptCount: 0,
      flexcubeLastAttemptAt: null,
      retryCount: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
    });
  }

  async recordDeliveryUncertain(internalId: string, error: CaseError): Promise<KycCase> {
    this.calls.push('recordDeliveryUncertain');
    return this.withError(internalId, KycRequestStatus.DELIVERY_UNCERTAIN, error);
  }

  async recordRetryableError(internalId: string, error: CaseError): Promise<KycCase> {
    this.calls.push('recordRetryableError');
    const current = this.require(internalId);
    this.change(internalId, { retryCount: current.retryCount + 1 });
    return this.withError(internalId, KycRequestStatus.FAILED_RETRYABLE, error);
  }

  async recordPermanentError(internalId: string, error: CaseError): Promise<KycCase> {
    this.calls.push('recordPermanentError');
    return this.withError(internalId, KycRequestStatus.FAILED_PERMANENT, error);
  }

  async applyFinalStatus(
    reisSystemId: string,
    status: ReisFinalStatus,
    reisCustomerId?: number | null,
  ): Promise<FinalStatusResult> {
    this.calls.push('applyFinalStatus');
    const current =
      [...this.cases.values()].find((c) => c.reisSystemId === reisSystemId) ??
      this.byCifWithoutLeadingZeros(reisSystemId);
    if (!current) return { outcome: 'UNKNOWN_CASE', kycCase: null };
    const result = (outcome: FinalStatusResult['outcome']): FinalStatusResult => ({
      outcome,
      kycCase: structuredClone(this.require(current.internalId)),
    });
    if (
      reisCustomerId != null &&
      current.reisCustomerId !== null &&
      current.reisCustomerId !== reisCustomerId
    ) {
      return result('CUSTOMER_ID_MISMATCH');
    }
    if (
      current.internalRequestStatus === KycRequestStatus.REIS_CLEAN ||
      current.internalRequestStatus === KycRequestStatus.REIS_REJECTED
    ) {
      return result('INCONSISTENT_STATE');
    }
    if (current.finalStatus === null) {
      if (current.internalRequestStatus === KycRequestStatus.DELIVERY_UNCERTAIN) {
        return result('RECONCILIATION_REQUIRED');
      }
      if (current.internalRequestStatus !== KycRequestStatus.REIS_PENDING) {
        return result('INCONSISTENT_STATE');
      }
      if (current.revisionCount > 1) return result('RECONCILIATION_REQUIRED');
      this.change(current.internalId, {
        finalStatus: status,
        finalStatusAt: new Date(),
        finalStatusReceivedCount: 1,
        internalRequestStatus: KycRequestStatus.FINALIZED,
        flexcubeUpdateStatus: FlexcubeUpdateStatus.PENDING,
        ...(reisCustomerId != null && current.reisCustomerId === null ? { reisCustomerId } : {}),
      });
      return result('APPLIED');
    }
    if (current.finalStatus === status) {
      this.change(current.internalId, {
        finalStatusReceivedCount: current.finalStatusReceivedCount + 1,
      });
      return result('DUPLICATE');
    }
    this.change(current.internalId, { conflictingFinalStatus: status });
    return result('CONFLICT');
  }

  async recordFlexcubeUpdateResult(
    internalId: string,
    result: FlexcubeUpdateResult,
  ): Promise<KycCase> {
    this.calls.push('recordFlexcubeUpdateResult');
    const current = this.require(internalId);
    const now = new Date();
    const changes: Partial<KycCase> =
      result.status === FlexcubeUpdateStatus.APPLIED
        ? {
            flexcubeUpdateStatus: FlexcubeUpdateStatus.APPLIED,
            flexcubeUpdateErrorCode: null,
            flexcubeUpdateErrorMessage: null,
            flexcubeUpdatedAt: now,
          }
        : {
            flexcubeUpdateStatus: FlexcubeUpdateStatus.FAILED,
            flexcubeUpdateErrorCode: cut(result.errorCode ?? 'FLEXCUBE_UPDATE_FAILED', 100),
            flexcubeUpdateErrorMessage: cut(result.errorMessage ?? '', 1000),
          };
    return this.change(internalId, {
      ...changes,
      flexcubeUpdateAttemptCount: current.flexcubeUpdateAttemptCount + 1,
      flexcubeLastAttemptAt: now,
    });
  }

  // ---- internals ---------------------------------------------------------------------------

  private findWhere(match: (c: KycCase) => boolean): KycCase | null {
    const found = [...this.cases.values()].find(match);
    return found ? structuredClone(found) : null;
  }

  private byCifWithoutLeadingZeros(systemId: string): KycCase | undefined {
    if (!/^\d+$/.test(systemId)) return undefined;
    const bare = (v: string) => v.replace(/^0+/, '');
    const found = [...this.cases.values()].filter((c) => bare(c.reisSystemId) === bare(systemId));
    return found.length === 1 ? found[0] : undefined;
  }

  private require(internalId: string): KycCase {
    const found = this.cases.get(internalId);
    if (!found) throw new KycCaseNotFoundError(internalId);
    return found;
  }

  private change(internalId: string, changes: Partial<KycCase>): KycCase {
    const current = this.require(internalId);
    Object.assign(current, changes, { updatedAt: new Date() });
    return structuredClone(current);
  }

  private withError(internalId: string, status: KycRequestStatus, error: CaseError): KycCase {
    return this.change(internalId, {
      internalRequestStatus: status,
      lastErrorCode: cut(error.code, 100),
      lastErrorMessage: cut(error.message, 1000),
    });
  }
}
