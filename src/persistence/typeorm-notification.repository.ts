import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { truncate } from '../common/truncate';
import { ObdxAccountEntity } from './entities/obdx-account.entity';
import { ObdxNotificationEntity } from './entities/obdx-notification.entity';
import {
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
});

@Injectable()
export class TypeOrmNotificationRepository implements INotificationRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private get repo() {
    return this.dataSource.getRepository(ObdxNotificationEntity);
  }

  async claimNew(n: NewNotification, _at: Date): Promise<boolean> {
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
      });
      return true;
    } catch (error) {
      // the primary key says this message exists already (sent, sending or failed): never a second one
      if (error instanceof Error && /UNIQUE|PRIMARY|constraint/i.test(error.message)) return false;
      throw error;
    }
  }

  async claimRetry(key: string, now: Date): Promise<boolean> {
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({ status: 'SENDING' })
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
      .set({ status: 'SENT', sentAt: at, nextAt: null, attempts: () => 'attempts + 1' })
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

  async findRetryDue(now: Date, limit: number): Promise<NotificationRecord[]> {
    const rows = await this.repo
      .createQueryBuilder('n')
      .where('n.status = :failed AND (n.next_at IS NULL OR n.next_at <= :now)', {
        failed: 'FAILED',
        now,
      })
      .orderBy('n.next_at', 'ASC')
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
      .where('a.authorized_at >= :since', { since })
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM obdx_notification n WHERE n.notification_key = 'ACCOUNT_OPENED:' || a.account_key)`,
      )
      .orderBy('a.authorized_at', 'ASC')
      .limit(limit)
      .getMany();
    return rows.map((r) => ({ accountKey: r.accountKey, customerNo: r.customerNo }));
  }
}
