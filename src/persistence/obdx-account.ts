/**
 * Accounts opened from OBDX that the adapter authorized, and their follow-up steps (NAD enrollment, then SMS).
 * Holds identifiers and technical outcomes only: never the national id, phone number or IBAN.
 */
export type NadStatus =
  /** waiting for the first or another attempt */
  | 'PENDING'
  | 'ENROLLED'
  /** NAD answered 409 AND a lookup by IBAN showed this very account registered (IBAN, number, institution) */
  | 'ALREADY_ENROLLED'
  /**
   * NAD answered 409 but the lookup could not be done (network, timeout, gateway error): unresolved. The next
   * attempts only look the IBAN up again (no new enrollment), up to maxAttempts, then GAVE_UP.
   */
  | 'VERIFY_PENDING'
  /**
   * NAD answered 409 and the lookup shows that this account is NOT registered as sent (IBAN unknown to NAD, or
   * registered with another number / institution): someone else holds the registration. No retry, operator.
   */
  | 'NAD_CONFLICT'
  /** the customer is out of NAD's scope (e.g. not Libyan): nothing is sent */
  | 'NOT_ELIGIBLE'
  /** attempts exhausted: left to an operator */
  | 'GAVE_UP'
  /**
   * Found by the reconciliation: authorized in FLEXCUBE by someone else than the adapter (a branch user), or
   * modified since. No NAD, no message until an operator accepts it (nad_status back to PENDING).
   */
  | 'REVIEW_MANUAL'
  /**
   * Found by the reconciliation: authorized in FLEXCUBE while the customer has no valid CLEAN (latest revision not
   * CLEAN, a revision still open, or no KYC). High alert. No NAD, no message.
   */
  | 'REVIEW_NOT_CLEAN'
  /**
   * NAD refused data that passed the adapter's own checks (e.g. the phone number belongs to another person in NAD):
   * the same data would be refused again, so there is no retry. Fix it in FLEXCUBE, then set nad_status back to
   * PENDING (docs/obdx-account-authorization.md).
   */
  | 'REJECTED';

export interface ObdxAccountRecord {
  /** `<branch>/<account>` */
  accountKey: string;
  branch: string;
  account: string;
  customerNo: string;
  authorizedAt: Date;
  nadStatus: NadStatus;
  nadAttempts: number;
  /** earliest time of the next attempt (PENDING after a failure) */
  nadNextAt: Date | null;
  /** short technical code of the last failure, e.g. VAL-101:nationalId,phoneNumber or HTTP_503 */
  nadError: string | null;
  nadAt: Date | null;
  /** NOT_SENT until the SMS step exists */
  smsStatus: string;
}

export interface NadOutcome {
  status: NadStatus;
  attempts: number;
  nextAt: Date | null;
  error: string | null;
}

export interface IObdxAccountRepository {
  /** Stores an account the adapter just authorized (NAD PENDING). An account already stored is left as it is. */
  recordAuthorized(
    account: { branch: string; account: string; customerNo: string },
    at: Date,
  ): Promise<void>;
  /** PENDING and VERIFY_PENDING accounts whose next attempt is due, oldest first. */
  findNadDue(now: Date, limit: number): Promise<ObdxAccountRecord[]>;
  recordNad(accountKey: string, outcome: NadOutcome, at: Date): Promise<void>;
  /** The keys among `accountKeys` that obdx_account holds already (any status). */
  knownKeys(accountKeys: string[]): Promise<Set<string>>;
  /**
   * Stores an account found by the reconciliation with a review status (no NAD, no message). An account stored
   * already is left as it is: false.
   */
  recordForReview(
    account: { branch: string; account: string; customerNo: string },
    status: 'REVIEW_MANUAL' | 'REVIEW_NOT_CLEAN',
    reason: string,
    at: Date,
  ): Promise<boolean>;
}

/** Review statuses: the account is known, but nothing is done for it until an operator decides. */
export const REVIEW_STATUSES: readonly NadStatus[] = ['REVIEW_MANUAL', 'REVIEW_NOT_CLEAN'];

export const OBDX_ACCOUNT_REPOSITORY = Symbol('OBDX_ACCOUNT_REPOSITORY');

export const obdxAccountKey = (branch: string, account: string): string => `${branch}/${account}`;
