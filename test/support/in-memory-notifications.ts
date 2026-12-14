import { ObdxAccountRecord } from '../../src/persistence/obdx-account';
import {
  INotificationRepository,
  NewNotification,
  notificationKey,
  NotificationRecord,
} from '../../src/persistence/obdx-notification';

/** Behaves like TypeOrmNotificationRepository (checked by the shared contract test). */
export class InMemoryNotifications implements INotificationRepository {
  readonly rows = new Map<string, NotificationRecord>();
  constructor(private readonly accounts: () => ObdxAccountRecord[] = () => []) {}

  async claimNew(n: NewNotification): Promise<boolean> {
    const key = notificationKey(n.kind, n.ref);
    if (this.rows.has(key)) return false;
    this.rows.set(key, {
      notificationKey: key,
      ...n,
      status: 'SENDING',
      attempts: 0,
      nextAt: null,
      lastError: null,
      sentAt: null,
    });
    return true;
  }

  async claimRetry(key: string, now: Date): Promise<boolean> {
    const r = this.rows.get(key);
    if (!r || r.status !== 'FAILED' || (r.nextAt && r.nextAt > now)) return false;
    r.status = 'SENDING';
    return true;
  }

  async markSent(key: string, at: Date): Promise<void> {
    const r = this.rows.get(key);
    if (r) Object.assign(r, { status: 'SENT', sentAt: at, nextAt: null, attempts: r.attempts + 1 });
  }

  async markFailed(key: string, error: string, nextAt: Date | null): Promise<void> {
    const r = this.rows.get(key);
    if (r) {
      Object.assign(r, {
        status: nextAt ? 'FAILED' : 'GAVE_UP',
        nextAt,
        lastError: error.slice(0, 200),
        attempts: r.attempts + 1,
      });
    }
  }

  async findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.status === 'FAILED' && (!r.nextAt || r.nextAt <= now))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async findAccountsToAnnounce(since: Date, limit: number) {
    return this.accounts()
      .filter((a) => a.authorizedAt >= since && !this.rows.has(`ACCOUNT_OPENED:${a.accountKey}`))
      .sort((x, y) => x.authorizedAt.getTime() - y.authorizedAt.getTime())
      .slice(0, limit)
      .map((a) => ({ accountKey: a.accountKey, customerNo: a.customerNo }));
  }
}
