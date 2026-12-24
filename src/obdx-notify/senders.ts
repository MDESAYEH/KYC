import { Logger } from '@nestjs/common';
import { NotificationKind } from '../persistence/obdx-notification';

/**
 * What a failed send means for the customer:
 *   NOT_SENT: surely not delivered (the gateway refused it before accepting it, the connection was refused before the
 *             request was written): safe to send again, retried.
 *   UNKNOWN:  maybe delivered (timeout after the request was written, connection lost, an answer that cannot be
 *             read): never resent automatically, a person checks the gateway.
 * Any other error thrown by a sender counts as UNKNOWN.
 */
export type SendOutcome = 'NOT_SENT' | 'UNKNOWN';

export class SendError extends Error {
  constructor(
    /** Short code for the row and the log; never the phone number nor the text. */
    readonly code: string,
    readonly outcome: SendOutcome,
  ) {
    super(code);
    this.name = 'SendError';
  }
}

/** Sends one SMS: the log channel, or the Masafa gateway (masafa-sms.sender.ts). */
export interface ISmsSender {
  readonly channel: string;
  /**
   * Longest time one send may take (the gateway's HTTP timeout, retries inside the sender included). Required for a
   * real gateway: OBDX_NOTIFY_STUCK_MS must stay well above it (see notifyTimingProblems). None for the log channel.
   */
  readonly timeoutMs?: number;
  /**
   * Throws SendError(code, 'NOT_SENT') only when the message surely did not leave; anything else is UNKNOWN.
   * requestKey: the notification key, the same for every attempt of one message (the gateway's idempotency key).
   */
  send(
    phoneNumber: string,
    text: string,
    kind: NotificationKind,
    requestKey: string,
  ): Promise<void>;
}

/** Tells compliance that a new OBDX customer waits for their decision. */
export interface IComplianceMailer {
  readonly channel: string;
  /** Same as ISmsSender.timeoutMs, for the mail server. */
  readonly timeoutMs?: number;
  /** Same rule as ISmsSender.send. */
  notifyPending(item: { customerNo: string; kycRefNo: string; seqNo: number }): Promise<void>;
}

/**
 * Channel "log": nothing leaves the adapter, the message is only logged (kind, customer, text length; never the phone
 * number nor the text). Used until the SMS gateway and the mail server are given, so the decisions, the once-only rule
 * and the OBDX-only filter can be watched on UAT before anything reaches a customer.
 */
export class LogOnlySmsSender implements ISmsSender {
  readonly channel = 'log';
  private readonly logger = new Logger('ObdxSms');

  async send(
    phoneNumber: string,
    text: string,
    kind: NotificationKind,
    _requestKey?: string,
  ): Promise<void> {
    this.logger.log({
      event: 'obdx.sms.logged',
      kind,
      phoneDigits: phoneNumber.length,
      textLength: text.length,
    });
  }
}

export class LogOnlyComplianceMailer implements IComplianceMailer {
  readonly channel = 'log';
  private readonly logger = new Logger('ObdxComplianceMail');

  async notifyPending(item: {
    customerNo: string;
    kycRefNo: string;
    seqNo: number;
  }): Promise<void> {
    this.logger.log({ event: 'obdx.complianceMail.logged', ...item });
  }
}

/** Default texts: drafts until the bank gives the final Arabic / English wording (OBDX_SMS_TEXT_*). */
export const DEFAULT_SMS_TEXTS: Record<'UNDER_REVIEW' | 'BLOCKED' | 'ACCOUNT_OPENED', string> = {
  UNDER_REVIEW: 'تم استلام طلبك ويتم الآن مراجعة بياناتك، وسنبلغك بالنتيجة.',
  BLOCKED: 'يوجد لديك نواقص في بيانات فتح الحساب، يرجى مراجعة الفرع.',
  ACCOUNT_OPENED: 'تم فتح حسابك لدى مصرف الاستثمار العربي الإسلامي بنجاح.',
};

/**
 * "Account opened" once NAD has answered (Tarek, 24/12/2026: one message after the NAD registration, saying why
 * when it failed). Drafts until the bank gives the final wording (OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_*). Without NAD
 * (off, not Libyan, no answer within OBDX_NOTIFY_NAD_WAIT_MS) the plain ACCOUNT_OPENED text above is sent.
 */
export const DEFAULT_NAD_SMS_TEXTS: Record<'NAD_OK' | 'NAD_PHONE' | 'NAD_FAILED', string> = {
  NAD_OK: 'تم فتح حسابك وتفعيل خدمة الدفع بالهاتف، حمّل تطبيق المصرف واستخدم الحوالات الآن.',
  NAD_PHONE:
    'تم فتح حسابك، ولم يتم تفعيل الدفع بالهاتف لأن رقم هاتفك مسجل باسم شخص آخر، يرجى مراجعة الفرع.',
  NAD_FAILED: 'تم فتح حسابك، ولم يتم تفعيل خدمة الدفع بالهاتف، يرجى مراجعة الفرع.',
};
