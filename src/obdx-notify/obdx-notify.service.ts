import { Logger } from '@nestjs/common';
import { oraCode } from '../flexcube/oracle-error';
import { nadPhoneNumber } from '../obdx-auth/nad.client';
import {
  INotificationRepository,
  notificationKey,
  NotificationKind,
} from '../persistence/obdx-notification';
import {
  DEFAULT_NAD_SMS_TEXTS,
  DEFAULT_SMS_TEXTS,
  IComplianceMailer,
  ISmsSender,
  SendError,
} from './senders';
import { AccountNadState } from '../persistence/obdx-notification';
import { NotifySource } from './notify.source';

export interface ObdxNotifyOptions {
  /** Decisions / authorizations before this are never announced (YYYY-MM-DDTHH:MI:SS, database clock). */
  since: string;
  batchSize: number;
  maxAttempts: number;
  retryDelayMs: number;
  texts: typeof DEFAULT_SMS_TEXTS;
  /** A SENDING row untouched this long was interrupted (crash, lost markSent) and goes to UNKNOWN. */
  stuckAfterMs: number;
  /**
   * NAD on: "account opened" waits for NAD's answer, at most this long after the authorization, and its text says
   * the outcome (nadTexts). 0 or absent (NAD off): sent at once with the plain ACCOUNT_OPENED text.
   */
  nadWaitMs?: number;
  nadTexts?: typeof DEFAULT_NAD_SMS_TEXTS;
}

/** NAD statuses that will not change by themselves (the message can go). */
const NAD_ENROLLED = new Set(['ENROLLED', 'ALREADY_ENROLLED']);
const NAD_REFUSED = new Set(['REJECTED', 'NAD_CONFLICT', 'GAVE_UP']);

export interface NotifyPassResult {
  sent: number;
  /** surely not sent: retried, or given up */
  failed: number;
  /** maybe sent: UNKNOWN, left for a person */
  unknown: number;
  /** SENDING rows found interrupted and moved to UNKNOWN */
  stuck: number;
}

type SmsKind = keyof typeof DEFAULT_SMS_TEXTS;

/**
 * Messages of the OBDX flow (bank, 14/12/2026), OBDX customers only:
 *   PENDING  -> SMS "under review" + mail to compliance
 *   BLOCKED  -> SMS "missing documents, visit a branch" (also when compliance blocks after PENDING)
 *   account authorized (CLEAN) -> SMS "account opened"; with NAD on, once NAD has answered (at most nadWaitMs
 *     after the authorization), its text saying whether mobile payment is active or why not (Tarek, 24/12/2026)
 * Each message once: its row is written before it is sent (see obdx-notification.ts). A message surely not sent is
 * retried after retryDelayMs up to maxAttempts; one that may have been sent (UNKNOWN) or whose send was interrupted
 * is never resent automatically. The phone number and the texts are never logged nor stored.
 */
export class ObdxNotifyService {
  private readonly logger = new Logger(ObdxNotifyService.name);

  constructor(
    private readonly source: NotifySource,
    private readonly notifications: INotificationRepository,
    private readonly sms: ISmsSender,
    private readonly mailer: IComplianceMailer,
    private readonly options: ObdxNotifyOptions,
    private readonly now: () => number = Date.now,
  ) {}

  async runOnce(): Promise<NotifyPassResult> {
    const result: NotifyPassResult = { sent: 0, failed: 0, unknown: 0, stuck: 0 };
    const count = (o: Delivery) => {
      if (o === 'SENT') result.sent++;
      else if (o === 'UNKNOWN') result.unknown++;
      else result.failed++;
    };

    // first, before anything is claimed in this pass: a SENDING row now was left by an interrupted send
    result.stuck = await this.markStuck();

    for (const r of await this.phase('retries', () =>
      this.notifications.findRetryDue(new Date(this.now()), this.options.batchSize),
    )) {
      if (await this.notifications.claimRetry(r.notificationKey, new Date(this.now()))) {
        count(await this.deliver(r.kind, r.customerNo, r.ref, r.attempts));
      }
    }

    for (const d of await this.phase('decisions', () =>
      this.source.findDecisions(this.options.since, this.options.batchSize),
    )) {
      const ref = `${d.kycRefNo}#${d.seqNo}`;
      const kinds: NotificationKind[] =
        d.finalStatus === 'PENDING' ? ['UNDER_REVIEW', 'COMPLIANCE_PENDING'] : ['BLOCKED'];
      for (const kind of kinds) {
        if (await this.claim(kind, d.customerNo, ref)) {
          count(await this.deliver(kind, d.customerNo, ref, 0));
        }
      }
    }

    for (const a of await this.phase('accounts', () =>
      this.notifications.findAccountsToAnnounce(
        new Date(this.options.since),
        this.options.batchSize,
      ),
    )) {
      // NAD still working on it: the message waits (not claimed, listed again next pass)
      if ((await this.accountOpenedText(a.accountKey)) === null) continue;
      if (await this.claim('ACCOUNT_OPENED', a.customerNo, a.accountKey)) {
        count(await this.deliver('ACCOUNT_OPENED', a.customerNo, a.accountKey, 0));
      }
    }
    return result;
  }

  /**
   * Text of "account opened" for this account, or null while NAD may still answer. `final`: the message is being
   * sent (a retry included), so it never waits: the plain text when NAD has not answered.
   */
  private async accountOpenedText(accountKey: string, final = false): Promise<string | null> {
    const wait = this.options.nadWaitMs ?? 0;
    const plain = this.options.texts.ACCOUNT_OPENED;
    if (wait <= 0) return plain;
    const nad: AccountNadState | null = await this.notifications.accountNadState(accountKey);
    if (!nad) return plain;
    const t = this.options.nadTexts ?? DEFAULT_NAD_SMS_TEXTS;
    if (NAD_ENROLLED.has(nad.nadStatus)) return t.NAD_OK;
    if (NAD_REFUSED.has(nad.nadStatus)) {
      return nad.nadStatus === 'REJECTED' && (nad.nadError ?? '').includes('phoneNumber')
        ? t.NAD_PHONE
        : t.NAD_FAILED;
    }
    if (nad.nadStatus === 'PENDING' || nad.nadStatus === 'VERIFY_PENDING') {
      const waited = this.now() - nad.authorizedAt.getTime();
      if (!final && waited < wait) return null;
      return plain;
    }
    // NOT_ELIGIBLE (not Libyan): no mobile payment to announce
    return plain;
  }

  private async markStuck(): Promise<number> {
    const at = new Date(this.now());
    const before = new Date(this.now() - this.options.stuckAfterMs);
    let moved = 0;
    for (const r of await this.phase('stuck', () =>
      this.notifications.findStuckSending(before, this.options.batchSize),
    )) {
      try {
        if (await this.notifications.markStuckUnknown(r.notificationKey, before, at)) {
          moved++;
          this.logger.error({
            event: 'obdx.notify.unknown',
            reason: 'STUCK_SENDING',
            kind: r.kind,
            customerNo: r.customerNo,
            ref: r.ref,
            attempts: r.attempts,
            since: r.updatedAt.toISOString(),
          });
        }
      } catch (error) {
        this.logger.error({
          event: 'obdx.notify.writeFailed',
          key: r.notificationKey,
          error: oraCode(error),
        });
      }
    }
    return moved;
  }

  private async phase<T>(name: string, read: () => Promise<T[]>): Promise<T[]> {
    try {
      return await read();
    } catch (error) {
      this.logger.error({ event: 'obdx.notify.readFailed', phase: name, error: oraCode(error) });
      return [];
    }
  }

  private claim(kind: NotificationKind, customerNo: string, ref: string): Promise<boolean> {
    const channel = kind === 'COMPLIANCE_PENDING' ? this.mailer.channel : this.sms.channel;
    return this.notifications.claimNew({ kind, customerNo, ref, channel }, new Date(this.now()));
  }

  /** Sends one claimed message and records the outcome. */
  private async deliver(
    kind: NotificationKind,
    customerNo: string,
    ref: string,
    previousAttempts: number,
  ): Promise<Delivery> {
    const key = notificationKey(kind, ref);
    const ids = { kind, customerNo, ref };
    let handedOver = false;
    try {
      if (kind === 'COMPLIANCE_PENDING') {
        const [kycRefNo, seq] = ref.split('#');
        handedOver = true;
        await this.mailer.notifyPending({ customerNo, kycRefNo, seqNo: Number(seq) });
      } else {
        // a failure before the hand-over (phone read, no valid phone) surely sent nothing
        const phone = nadPhoneNumber(await this.source.phoneOf(customerNo));
        if (!phone) throw new SendError('NO_VALID_PHONE', 'NOT_SENT');
        const text =
          kind === 'ACCOUNT_OPENED'
            ? ((await this.accountOpenedText(ref, true)) as string)
            : this.options.texts[kind as SmsKind];
        handedOver = true;
        await this.sms.send(phone, text, kind, key);
      }
    } catch (error) {
      const code = error instanceof SendError ? error.code : oraCode(error);
      const surelyNotSent =
        !handedOver || (error instanceof SendError && error.outcome === 'NOT_SENT');
      if (!surelyNotSent) return this.unknown(key, code, previousAttempts, ids);
      const attempts = previousAttempts + 1;
      const nextAt =
        attempts >= this.options.maxAttempts
          ? null
          : new Date(this.now() + this.options.retryDelayMs);
      await this.notifications.markFailed(key, code, nextAt);
      this.logger.warn({
        event: nextAt ? 'obdx.notify.failed' : 'obdx.notify.gaveUp',
        attempt: attempts,
        error: code,
        ...ids,
      });
      return 'FAILED';
    }
    // if this write fails the row stays SENDING and the next passes move it to UNKNOWN: never sent twice
    await this.notifications.markSent(key, new Date(this.now()));
    this.logger.log({ event: 'obdx.notify.sent', ...ids });
    return 'SENT';
  }

  private async unknown(
    key: string,
    code: string,
    previousAttempts: number,
    ids: { kind: NotificationKind; customerNo: string; ref: string },
  ): Promise<Delivery> {
    await this.notifications.markUnknown(key, code, new Date(this.now()));
    this.logger.error({
      event: 'obdx.notify.unknown',
      reason: 'SEND_OUTCOME_UNKNOWN',
      attempt: previousAttempts + 1,
      error: code,
      ...ids,
    });
    return 'UNKNOWN';
  }
}

type Delivery = 'SENT' | 'FAILED' | 'UNKNOWN';
