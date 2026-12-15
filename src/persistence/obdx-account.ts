/**
 * Accounts opened from OBDX that the adapter authorized, and their follow-up steps (NAD enrollment, then SMS).
 * Holds identifiers and technical outcomes only: never the national id, phone number or IBAN.
 */
export type NadStatus =
  /** waiting for the first or another attempt */
  | 'PENDING'
  | 'ENROLLED'
  /** NAD answered 409: the account / person was already registered */
  | 'ALREADY_ENROLLED'
  /** the customer is out of NAD's scope (e.g. not Libyan): nothing is sent */
  | 'NOT_ELIGIBLE'
  /** attempts exhausted: left to an operator */
  | 'GAVE_UP'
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
  /** PENDING accounts whose next attempt is due, oldest first. */
  findNadDue(now: Date, limit: number): Promise<ObdxAccountRecord[]>;
  recordNad(accountKey: string, outcome: NadOutcome, at: Date): Promise<void>;
}

export const OBDX_ACCOUNT_REPOSITORY = Symbol('OBDX_ACCOUNT_REPOSITORY');

export const obdxAccountKey = (branch: string, account: string): string => `${branch}/${account}`;
