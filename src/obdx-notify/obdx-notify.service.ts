import { Logger } from '@nestjs/common';
import { oraCode } from '../flexcube/oracle-error';
import { nadPhoneNumber } from '../obdx-auth/nad.client';
import {
  INotificationRepository,
  notificationKey,
  NotificationKind,
} from '../persistence/obdx-notification';
import { DEFAULT_SMS_TEXTS, IComplianceMailer, ISmsSender } from './senders';
import { NotifySource } from './notify.source';

export interface ObdxNotifyOptions {
  /** Decisions / authorizations before this are never announced (YYYY-MM-DDTHH:MI:SS, database clock). */
  since: string;
  batchSize: number;
  maxAttempts: number;
  retryDelayMs: number;
  texts: typeof DEFAULT_SMS_TEXTS;
}

export interface NotifyPassResult {
  sent: number;
  failed: number;
}

type SmsKind = keyof typeof DEFAULT_SMS_TEXTS;

/**
 * Messages of the OBDX flow (bank, 14/12/2026), OBDX customers only:
 *   PENDING  -> SMS "under review" + mail to compliance
 *   BLOCKED  -> SMS "missing documents, visit a branch" (also when compliance blocks after PENDING)
 *   account authorized (CLEAN) -> SMS "account opened", whatever NAD does
 * Each message once: its row is written before it is sent (see obdx-notification.ts). A failure is retried after
 * retryDelayMs up to maxAttempts. The phone number and the texts are never logged nor stored.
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
    const result: NotifyPassResult = { sent: 0, failed: 0 };
    const count = (ok: boolean) => (ok ? result.sent++ : result.failed++);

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
      if (await this.claim('ACCOUNT_OPENED', a.customerNo, a.accountKey)) {
        count(await this.deliver('ACCOUNT_OPENED', a.customerNo, a.accountKey, 0));
      }
    }
    return result;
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

  /** Sends one claimed message; records SENT or the failure. True when sent. */
  private async deliver(
    kind: NotificationKind,
    customerNo: string,
    ref: string,
    previousAttempts: number,
  ): Promise<boolean> {
    const key = notificationKey(kind, ref);
    const ids = { kind, customerNo, ref };
    try {
      if (kind === 'COMPLIANCE_PENDING') {
        const [kycRefNo, seq] = ref.split('#');
        await this.mailer.notifyPending({ customerNo, kycRefNo, seqNo: Number(seq) });
      } else {
        const phone = nadPhoneNumber(await this.source.phoneOf(customerNo));
        if (!phone) throw new NotifyError('NO_VALID_PHONE');
        await this.sms.send(phone, this.options.texts[kind as SmsKind], kind);
      }
    } catch (error) {
      const code = error instanceof NotifyError ? error.message : oraCode(error);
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
      return false;
    }
    await this.notifications.markSent(key, new Date(this.now()));
    this.logger.log({ event: 'obdx.notify.sent', ...ids });
    return true;
  }
}

class NotifyError extends Error {}
