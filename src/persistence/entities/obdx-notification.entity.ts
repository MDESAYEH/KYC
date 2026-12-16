import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { dateTime } from '../column-types';

/** ORM mapping for table obdx_notification (see obdx-notification.ts). Internal to the persistence module. */
@Entity('obdx_notification')
@Index('ix_obdx_notification_retry', ['status', 'nextAt'])
export class ObdxNotificationEntity {
  @PrimaryColumn({ name: 'notification_key', type: 'varchar', length: 120 })
  notificationKey: string;

  @Column({ name: 'kind', type: 'varchar', length: 30 })
  kind: string;

  @Column({ name: 'customer_no', type: 'varchar', length: 40 })
  customerNo: string;

  @Column({ name: 'ref', type: 'varchar', length: 80 })
  ref: string;

  @Column({ name: 'channel', type: 'varchar', length: 20 })
  channel: string;

  @Column({ name: 'status', type: 'varchar', length: 20 })
  status: string;

  @Column({ name: 'attempts', type: 'integer', default: 0 })
  attempts: number;

  @Column(dateTime({ name: 'next_at', nullable: true }))
  nextAt: Date | null;

  @Column({ name: 'last_error', type: 'varchar', length: 200, nullable: true })
  lastError: string | null;

  @Column(dateTime({ name: 'sent_at', nullable: true }))
  sentAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
