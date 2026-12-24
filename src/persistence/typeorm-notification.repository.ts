import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { truncate } from '../common/truncate';
import { ObdxAccountEntity } from './entities/obdx-account.entity';
import { NadStatus, REVIEW_STATUSES } from './obdx-account';
import { ObdxNotificationEntity } from './entities/obdx-notification.entity';
import {
  AccountNadState,
  STUCK_SENDING,
  INotificationRepository,
  NewNotification,
  notificationKey,
  NotificationKind,
  NotificationRecord,
  NotificationStatus,
} from './obdx-notification';

const toDomain = (e: ObdxNotificationEntity): NotificationRecord => ({
  notificationKey: e.notificationKey,
  kind: e.kind as NotificationKind,
  customerNo: e.customerNo,
  ref: e.ref,
  channel: e.channel,
  status: e.status as NotificationStatus,
  attempts: e.attempts,
  nextAt: e.nextAt,
  lastError: e.lastError,
  sentAt: e.sentAt,
  updatedAt: e.updatedAt,
});

@Injectable()
export class TypeOrmNotificationRepository implements INotificationRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private get repo() {
    return this.dataSource.getRepository(ObdxNotificationEntity);
  }

  // updated_at is set from the adapter's clock (not the database default) so the stuck check compares like with like
  async claimNew(n: NewNotification, at: Date): Promise<boolean> {
    try {
      await this.repo.insert({
        notificationKey: notificationKey(n.kind, n.ref),
        kind: n.kind,
        customerNo: n.customerNo,
        ref: n.ref,
        channel: n.channel,
        status: 'SENDING',
        attempts: 0,
        nextAt: null,
        lastError: null,
        sentAt: null,
        updatedAt: at,
      });
      return true;
    } catch (error) {
      // the primary key says this message exists already (sent, sending or failed): never a second one
      if (error instanceof Error && /UNIQUE|PRIMARY|constraint/i.test(error.message)) return false;
      throw error;
    }
  }

  async hold(n: NewNotification, reason: string, at: Date): Promise<boolean> {
    try {
      await this.repo.insert({
        notificationKey: notificationKey(n.kind, n.ref),
        kind: n.kind,
        customerNo: n.customerNo,
        ref: n.ref,
        channel: n.channel,
        status: 'HELD',
        attempts: 0,
        nextAt: null,
        lastError: truncate(reason, 200),
        sentAt: null,
        updatedAt: at,
      });
      return true;
    } catch (error) {
      if (error instanceof Error && /UNIQUE|PRIMARY|constraint/i.test(error.message)) return false;
      throw error;
    }
  }

  async claimRetry(key: string, now: Date): Promise<boolean> {
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({ status: 'SENDING', updatedAt: now })
      .where(
        'notification_key = :key AND status = :failed AND (next_at IS NULL OR next_at <= :now)',
        {
          key,
          failed: 'FAILED',
          now,
        },
      )
      .execute();
    return res.affected === 1;
  }

  async markSent(key: string, at: Date): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .update()
      .set({
        status: 'SENT',
        sentAt: at,
        nextAt: null,
        updatedAt: at,
        attempts: () => 'attempts + 1',
      })
      .where('notification_key = :key', { key })
      .execute();
  }

  async markFailed(key: string, error: string, nextAt: Date | null): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .update()
      .set({
        status: nextAt ? 'FAILED' : 'GAVE_UP',
        nextAt,
        lastError: truncate(error, 200),
        attempts: () => 'attempts + 1',
      })
      .where('notification_key = :key', { key })
      .execute();
  }

  async markUnknown(key: string, error: string, at: Date): Promise<boolean> {
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({
        status: 'UNKNOWN',
        nextAt: null,
        lastError: truncate(error, 200),
        updatedAt: at,
        attempts: () => 'attempts + 1',
      })
      .where('notification_key = :key AND status = :sending', { key, sending: 'SENDING' })
      .execute();
    return res.affected === 1;
  }

  async findStuckSending(before: Date, limit: number): Promise<NotificationRecord[]> {
    const rows = await this.repo
      .createQueryBuilder('n')
      .where('n.status = :sending AND n.updatedAt <= :before', { sending: 'SENDING', before })
      .orderBy('n.updatedAt', 'ASC')
      .limit(limit)
      .getMany();
    return rows.map(toDomain);
  }

  async markStuckUnknown(key: string, before: Date, at: Date): Promise<boolean> {
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({ status: 'UNKNOWN', nextAt: null, lastError: STUCK_SENDING, updatedAt: at })
      .where('notification_key = :key AND status = :sending AND updated_at <= :before', {
        key,
        sending: 'SENDING',
        before,
      })
      .execute();
    return res.affected === 1;
  }

  async findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]> {
    const rows = await this.repo
      .createQueryBuilder('n')
      .where('n.status = :failed AND (n.nextAt IS NULL OR n.nextAt <= :now)', {
        failed: 'FAILED',
        now,
      })
      .orderBy('n.nextAt', 'ASC')
      .limit(limit)
      .getMany();
    return rows.map(toDomain);
  }

  async findAccountsToAnnounce(
    since: Date,
    limit: number,
  ): Promise<{ accountKey: string; customerNo: string }[]> {
    const rows = await this.dataSource
      .getRepository(ObdxAccountEntity)
      .createQueryBuilder('a')
      .where('a.authorizedAt >= :since', { since })
      .andWhere('a.nadStatus NOT IN (:...review)', { review: [...REVIEW_STATUSES] })
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM obdx_notification n WHERE n.notification_key = 'ACCOUNT_OPENED:' || a.accountKey)`,
      )
      .orderBy('a.authorizedAt', 'ASC')
      .limit(limit)
      .getMany();
    return rows.map((r) => ({ accountKey: r.accountKey, customerNo: r.customerNo }));
  }

  async accountNadState(accountKey: string): Promise<AccountNadState | null> {
    const a = await this.dataSource.getRepository(ObdxAccountEntity).findOneBy({ accountKey });
    return a
      ? { nadStatus: a.nadStatus as NadStatus, nadError: a.nadError, authorizedAt: a.authorizedAt }
      : null;
  }
}
