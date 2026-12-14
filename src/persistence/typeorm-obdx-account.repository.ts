import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { truncate } from '../common/truncate';
import { ObdxAccountEntity } from './entities/obdx-account.entity';
import {
  IObdxAccountRepository,
  NadOutcome,
  NadStatus,
  obdxAccountKey,
  ObdxAccountRecord,
} from './obdx-account';

function toDomain(e: ObdxAccountEntity): ObdxAccountRecord {
  return {
    accountKey: e.accountKey,
    branch: e.branch,
    account: e.account,
    customerNo: e.customerNo,
    authorizedAt: e.authorizedAt,
    nadStatus: e.nadStatus as NadStatus,
    nadAttempts: e.nadAttempts,
    nadNextAt: e.nadNextAt,
    nadError: e.nadError,
    nadAt: e.nadAt,
    smsStatus: e.smsStatus,
  };
}

@Injectable()
export class TypeOrmObdxAccountRepository implements IObdxAccountRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private get repo() {
    return this.dataSource.getRepository(ObdxAccountEntity);
  }

  async recordAuthorized(
    a: { branch: string; account: string; customerNo: string },
    at: Date,
  ): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .insert()
      .values({
        accountKey: obdxAccountKey(a.branch, a.account),
        branch: a.branch,
        account: a.account,
        customerNo: a.customerNo,
        authorizedAt: at,
        nadStatus: 'PENDING',
        nadAttempts: 0,
        nadNextAt: null,
        nadError: null,
        nadAt: null,
        smsStatus: 'NOT_SENT',
      })
      .orIgnore()
      .execute();
  }

  async findNadDue(now: Date, limit: number): Promise<ObdxAccountRecord[]> {
    const rows = await this.repo
      .createQueryBuilder('a')
      .where('a.nad_status = :pending', { pending: 'PENDING' })
      .andWhere('(a.nad_next_at IS NULL OR a.nad_next_at <= :now)', { now })
      .orderBy('a.authorized_at', 'ASC')
      .limit(limit)
      .getMany();
    return rows.map(toDomain);
  }

  async recordNad(accountKey: string, outcome: NadOutcome, at: Date): Promise<void> {
    await this.repo.update(
      { accountKey },
      {
        nadStatus: outcome.status,
        nadAttempts: outcome.attempts,
        nadNextAt: outcome.nextAt,
        nadError: outcome.error === null ? null : truncate(outcome.error, 200),
        nadAt: at,
      },
    );
  }
}
