import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { dateTime } from '../column-types';

/** ORM mapping for table obdx_account. Internal to the persistence module (see obdx-account.ts). */
@Entity('obdx_account')
@Index('ix_obdx_account_nad_due', ['nadStatus', 'nadNextAt'])
export class ObdxAccountEntity {
  @PrimaryColumn({ name: 'account_key', type: 'varchar', length: 60 })
  accountKey: string;

  @Column({ name: 'branch', type: 'varchar', length: 10 })
  branch: string;

  @Column({ name: 'account', type: 'varchar', length: 40 })
  account: string;

  @Column({ name: 'customer_no', type: 'varchar', length: 40 })
  customerNo: string;

  @Column(dateTime({ name: 'authorized_at' }))
  authorizedAt: Date;

  @Column({ name: 'nad_status', type: 'varchar', length: 20, default: 'PENDING' })
  nadStatus: string;

  @Column({ name: 'nad_attempts', type: 'integer', default: 0 })
  nadAttempts: number;

  @Column(dateTime({ name: 'nad_next_at', nullable: true }))
  nadNextAt: Date | null;

  @Column({ name: 'nad_error', type: 'varchar', length: 200, nullable: true })
  nadError: string | null;

  @Column(dateTime({ name: 'nad_at', nullable: true }))
  nadAt: Date | null;

  @Column({ name: 'sms_status', type: 'varchar', length: 20, default: 'NOT_SENT' })
  smsStatus: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
