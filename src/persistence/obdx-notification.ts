import { NadStatus } from './obdx-account';

/**
 * Messages sent to OBDX customers (SMS) and to compliance (mail), one row per message: the row is written BEFORE the
 * message is sent (SENDING), so a message is never sent twice, even after a crash. Identifiers only: no phone number,
 * no text.
 *
 *   SENDING --sent--> SENT
 *   SENDING --surely not sent (refused before acceptance, no phone, read failed)--> FAILED (retried) / GAVE_UP
 *   SENDING --outcome unknown (timeout, connection lost, unclassified error)--> UNKNOWN
 *   SENDING --left longer than the stuck limit (crash, markSent failed)--> UNKNOWN
 * UNKNOWN is never resent automatically: a person checks the gateway and sets SENT, or FAILED to resend.
 */
export type NotificationKind =
  /** SMS: REIS answered PENDING, the data is being reviewed */
  | 'UNDER_REVIEW'
  /** mail to compliance: a new OBDX customer waits for their decision */
  | 'COMPLIANCE_PENDING'
  /** SMS: REIS / compliance blocked the customer: missing documents, visit a branch */
  | 'BLOCKED'
  /** SMS: the account was authorized */
  | 'ACCOUNT_OPENED';

export type NotificationStatus =
  | 'SENDING'
  | 'SENT'
  | 'FAILED'
  | 'GAVE_UP'
  /**
   * Never sent automatically: the account was found by the reconciliation, and whether a late message goes out
   * is the bank's decision (not taken yet). The row exists, so the message cannot be claimed by the normal path.
   */
  | 'HELD'
  /** Maybe delivered (ambiguous outcome or interrupted send): never resent automatically. */
  | 'UNKNOWN';

export interface NotificationRecord {
  /** `<kind>:<ref>` */
  notificationKey: string;
  kind: NotificationKind;
  customerNo: string;
  /** `<kycRefNo>#<seqNo>` for decisions, `<branch>/<account>` for ACCOUNT_OPENED */
  ref: string;
  channel: string;
  status: NotificationStatus;
  attempts: number;
  nextAt: Date | null;
  lastError: string | null;
  sentAt: Date | null;
  /** Last change of the row (claim, retry claim, result). */
  updatedAt: Date;
}

export interface NewNotification {
  kind: NotificationKind;
  customerNo: string;
  ref: string;
  channel: string;
}

export interface INotificationRepository {
  /** Inserts the row as SENDING; false when it exists already (sent, sending or failed). */
  claimNew(n: NewNotification, at: Date): Promise<boolean>;
  /** FAILED -> SENDING for a retry whose time has come; false when someone else took it or it is not due. */
  claimRetry(notificationKey: string, now: Date): Promise<boolean>;
  markSent(notificationKey: string, at: Date): Promise<void>;
  /** attempts + 1; FAILED with nextAt, or GAVE_UP when nextAt is null */
  markFailed(notificationKey: string, error: string, nextAt: Date | null): Promise<void>;
  /** attempts + 1; SENDING -> UNKNOWN. False when the row is no longer SENDING. Never resent automatically. */
  markUnknown(notificationKey: string, error: string, at: Date): Promise<boolean>;
  /** SENDING rows untouched since `before`: their send was interrupted (crash, lost markSent). */
  findStuckSending(before: Date, limit: number): Promise<NotificationRecord[]>;
  /** SENDING -> UNKNOWN only if it is still SENDING and untouched since `before` (attempts unchanged). */
  markStuckUnknown(notificationKey: string, before: Date, at: Date): Promise<boolean>;
  findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]>;
  /**
   * Holds a message: inserts it as HELD (never sent, never retried). False when it exists already (then it keeps its
   * status: a message already sent stays sent).
   */
  hold(n: NewNotification, reason: string, at: Date): Promise<boolean>;
  /**
   * Authorized OBDX accounts (obdx_account) without an ACCOUNT_OPENED notification yet, authorized since `since`.
   * Accounts under review (REVIEW_STATUSES) are never listed.
   */
  findAccountsToAnnounce(
    since: Date,
    limit: number,
  ): Promise<{ accountKey: string; customerNo: string }[]>;
  /** The NAD state of an authorized account (obdx_account), or null when it is unknown. */
  accountNadState(accountKey: string): Promise<AccountNadState | null>;
}

/** What the "account opened" message needs to know of NAD. */
export interface AccountNadState {
  nadStatus: NadStatus;
  nadError: string | null;
  authorizedAt: Date;
}

export const NOTIFICATION_REPOSITORY = Symbol('NOTIFICATION_REPOSITORY');

/** Error code of a message that went to UNKNOWN because its SENDING row was left behind. */
export const STUCK_SENDING = 'STUCK_SENDING';

export const notificationKey = (kind: NotificationKind, ref: string): string => `${kind}:${ref}`;
