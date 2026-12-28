import { ObdxAccountRecord, REVIEW_STATUSES } from '../../src/persistence/obdx-account';
import {
  STUCK_SENDING,
  INotificationRepository,
  NewNotification,
  notificationKey,
  NotificationRecord,
} from '../../src/persistence/obdx-notification';

/** Behaves like TypeOrmNotificationRepository (checked by the shared contract test). */
export class InMemoryNotifications implements INotificationRepository {
  readonly rows = new Map<string, NotificationRecord>();
  constructor(private readonly accounts: () => ObdxAccountRecord[] = () => []) {}

  async claimNew(n: NewNotification, at: Date): Promise<boolean> {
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
      updatedAt: at,
    });
    return true;
  }

  async hold(n: NewNotification, reason: string, at: Date): Promise<boolean> {
    const key = notificationKey(n.kind, n.ref);
    if (this.rows.has(key)) return false;
    this.rows.set(key, {
      notificationKey: key,
      ...n,
      status: 'HELD',
      attempts: 0,
      nextAt: null,
      lastError: reason.slice(0, 200),
      sentAt: null,
      updatedAt: at,
    });
    return true;
  }

  async claimRetry(key: string, now: Date): Promise<boolean> {
    const r = this.rows.get(key);
    if (!r || r.status !== 'FAILED' || (r.nextAt && r.nextAt > now)) return false;
    r.status = 'SENDING';
    r.updatedAt = now;
    return true;
  }

  async markSent(key: string, at: Date): Promise<void> {
    const r = this.rows.get(key);
    if (r)
      Object.assign(r, {
        status: 'SENT',
        sentAt: at,
        nextAt: null,
        updatedAt: at,
        attempts: r.attempts + 1,
      });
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

  async markUnknown(key: string, error: string, at: Date): Promise<boolean> {
    const r = this.rows.get(key);
    if (!r || r.status !== 'SENDING') return false;
    Object.assign(r, {
      status: 'UNKNOWN',
      nextAt: null,
      lastError: error.slice(0, 200),
      updatedAt: at,
      attempts: r.attempts + 1,
    });
    return true;
  }

  async findStuckSending(before: Date, limit: number): Promise<NotificationRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.status === 'SENDING' && r.updatedAt <= before)
      .sort((x, y) => x.updatedAt.getTime() - y.updatedAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async markStuckUnknown(key: string, before: Date, at: Date): Promise<boolean> {
    const r = this.rows.get(key);
    if (!r || r.status !== 'SENDING' || r.updatedAt > before) return false;
    Object.assign(r, { status: 'UNKNOWN', nextAt: null, lastError: STUCK_SENDING, updatedAt: at });
    return true;
  }

  async findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.status === 'FAILED' && (!r.nextAt || r.nextAt <= now))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async findAccountsToAnnounce(since: Date, limit: number) {
    return this.accounts()
      .filter(
        (a) =>
          a.authorizedAt >= since &&
          !REVIEW_STATUSES.includes(a.nadStatus) &&
          !this.rows.has(`ACCOUNT_OPENED:${a.accountKey}`),
      )
      .sort((x, y) => x.authorizedAt.getTime() - y.authorizedAt.getTime())
      .slice(0, limit)
      .map((a) => ({ accountKey: a.accountKey, customerNo: a.customerNo }));
  }

  async accountNadState(accountKey: string) {
    const a = this.accounts().find((x) => x.accountKey === accountKey);
    return a
      ? { nadStatus: a.nadStatus, nadError: a.nadError, authorizedAt: a.authorizedAt }
      : null;
  }
}
