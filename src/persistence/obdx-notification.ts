/**
 * Messages sent to OBDX customers (SMS) and to compliance (mail), one row per message: the row is written BEFORE the
 * message is sent (SENDING), so a message is never sent twice, even after a crash (a SENDING row is left for an
 * operator, never resent). Identifiers only: no phone number, no text.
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

export type NotificationStatus = 'SENDING' | 'SENT' | 'FAILED' | 'GAVE_UP';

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
  findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]>;
  /** Authorized OBDX accounts (obdx_account) without an ACCOUNT_OPENED notification yet, authorized since `since`. */
  findAccountsToAnnounce(
    since: Date,
    limit: number,
  ): Promise<{ accountKey: string; customerNo: string }[]>;
}

export const NOTIFICATION_REPOSITORY = Symbol('NOTIFICATION_REPOSITORY');

export const notificationKey = (kind: NotificationKind, ref: string): string => `${kind}:${ref}`;
