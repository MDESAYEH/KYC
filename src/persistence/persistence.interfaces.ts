import { CustomerType } from '../canonical';
import { ReisFinalStatus } from '../reis/reis-status';
import {
  CaseError,
  FinalStatusResult,
  FlexcubeUpdateResult,
  KycCase,
  NewKycCase,
  OnboardingResult,
} from './kyc-case';
import { KycRequestStatus } from '../common/kyc-status';

/** Options of IKycCaseRepository.reopenForAmendment. */
export interface AmendmentOptions {
  /**
   * Hold the next revision of an identity for this long after the previous final decision (0 / absent =
   * no hold, the historical behavior). See the quiet-period note in the TypeORM implementation.
   */
  quietPeriodMs?: number;
  /** Clock for tests. */
  now?: Date;
}

/**
 * Statuses of a submission the poller may send again for the same revision: REIS never answered it
 * (validation failure, temporary failure, unknown outcome, or the process stopped during the call).
 */
export const RETRYABLE_STATUSES: readonly KycRequestStatus[] = [
  KycRequestStatus.RECEIVED,
  KycRequestStatus.SUBMITTED_TO_REIS,
  KycRequestStatus.VALIDATION_FAILED,
  KycRequestStatus.FAILED_RETRYABLE,
  KycRequestStatus.DELIVERY_UNCERTAIN,
];

/**
 * Persistence for KYC correlation, audit and retry state. Independent of the database
 * technology: implementations (TypeORM today) stay inside the persistence module.
 *
 * Update methods throw KycCaseNotFoundError when the case does not exist.
 */
export interface IKycCaseRepository {
  /** Creates a case in RECEIVED state. Throws DuplicateKycCaseError on kycRefNo/systemId reuse. */
  create(input: NewKycCase): Promise<KycCase>;

  findByKycRefNo(kycRefNo: string): Promise<KycCase | null>;
  /**
   * The single case whose REIS customer (reis_id from the onboarding answer, or reis_customer_id) is this id;
   * null when none or more than one. Used when a callback carries no systemId (REIS UAT, 20/11/2026).
   */
  findByReisCustomerId(reisCustomerId: number): Promise<KycCase | null>;

  /** SUBMITTED_TO_REIS also records the case's SEQ_NO as sent to REIS (used by reopenForAmendment). */
  updateInternalStatus(internalId: string, status: KycRequestStatus): Promise<KycCase>;

  /** Stores the REIS onboarding result, sets the matching internal status, clears last error. */
  recordOnboardingResult(internalId: string, result: OnboardingResult): Promise<KycCase>;

  /**
   * Attaches CUSTOMER_NO once FLEXCUBE creates the customer. Idempotent for the same value;
   * throws CustomerNoConflictError for a different value.
   */
  attachCustomerNo(internalId: string, customerNo: string): Promise<KycCase>;

  /** Input rejected before any REIS call (validation / mapping / transformation): VALIDATION_FAILED. */
  recordValidationFailure(internalId: string, error: CaseError): Promise<KycCase>;
  /**
   * Moves a case of a submission that may be sent again (RETRYABLE_STATUSES) back to RECEIVED, clearing the last
   * error. Returns null - changing nothing - for any other status.
   */
  reopenForRetry(
    internalId: string,
    customerType: CustomerType,
    statuses?: readonly KycRequestStatus[],
  ): Promise<KycCase | null>;
  /**
   * A newer FLEXCUBE submission (higher SEQ_NO, i.e. an amendment) replaces a CLOSED previous one
   * (final status known, VALIDATION_FAILED or FAILED_PERMANENT): the case restarts at RECEIVED
   * with the new seqNo and every per-submission field cleared. Returns null - changing nothing -
   * when the case is still in progress or the seqNo is not higher. revisionCount grows by one unless the
   * previous revision failed validation and never went to REIS.
   */
  reopenForAmendment(
    internalId: string,
    seqNo: number,
    customerType: CustomerType,
    options?: AmendmentOptions,
  ): Promise<KycCase | null>;
  /** The REIS outcome is unknown: status DELIVERY_UNCERTAIN, error recorded, retryCount unchanged. */
  recordDeliveryUncertain(internalId: string, error: CaseError): Promise<KycCase>;

  /** Temporary failure: status FAILED_RETRYABLE, retryCount + 1, error recorded. */
  recordRetryableError(internalId: string, error: CaseError): Promise<KycCase>;
  /** Permanent failure: status FAILED_PERMANENT, retryCount unchanged, error recorded. */
  recordPermanentError(internalId: string, error: CaseError): Promise<KycCase>;

  /**
   * Idempotent final-status recording keyed by REIS systemId. Never overwrites an existing final
   * status and never changes a case that is not in the expected PENDING state:
   *  - UNKNOWN_CASE          no case for that systemId
   *  - CUSTOMER_ID_MISMATCH  callback customerId differs from the stored one (nothing changes)
   *  - INCONSISTENT_STATE    no final status yet but the case is not REIS_PENDING (nothing changes)
   *  - APPLIED               first final status: stored once, case FINALIZED, flexcube update PENDING
   *  - DUPLICATE             identical status again (only the received count grows)
   *  - CONFLICT              different status than the stored one (original kept, attempt flagged)
   * `reisCustomerId` is stored only if the case has none yet.
   */
  applyFinalStatus(
    reisSystemId: string,
    status: ReisFinalStatus,
    reisCustomerId?: number | null,
  ): Promise<FinalStatusResult>;

  /**
   * Records whether the FLEXCUBE update succeeded. Independent of the REIS final status, which is
   * never touched or lost when the update fails.
   */
  recordFlexcubeUpdateResult(internalId: string, result: FlexcubeUpdateResult): Promise<KycCase>;
}
export const KYC_CASE_REPOSITORY = Symbol('IKycCaseRepository');
