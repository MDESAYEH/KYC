import {
  IObdxAccountRepository,
  NadOutcome,
  obdxAccountKey,
  ObdxAccountRecord,
} from '../../src/persistence/obdx-account';

/** Behaves like TypeOrmObdxAccountRepository (checked by the shared contract test). */
export class InMemoryObdxAccounts implements IObdxAccountRepository {
  readonly rows = new Map<string, ObdxAccountRecord>();

  async recordAuthorized(
    a: { branch: string; account: string; customerNo: string },
    at: Date,
  ): Promise<void> {
    const accountKey = obdxAccountKey(a.branch, a.account);
    if (this.rows.has(accountKey)) return;
    this.rows.set(accountKey, {
      accountKey,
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
    });
  }

  async findNadDue(now: Date, limit: number): Promise<ObdxAccountRecord[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          (r.nadStatus === 'PENDING' || r.nadStatus === 'VERIFY_PENDING') &&
          (r.nadNextAt === null || r.nadNextAt <= now),
      )
      .sort((x, y) => x.authorizedAt.getTime() - y.authorizedAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async recordNad(accountKey: string, o: NadOutcome, at: Date): Promise<void> {
    const r = this.rows.get(accountKey);
    if (!r) return;
    this.rows.set(accountKey, {
      ...r,
      nadStatus: o.status,
      nadAttempts: o.attempts,
      nadNextAt: o.nextAt,
      nadError: o.error === null ? null : o.error.slice(0, 200),
      nadAt: at,
    });
  }

  async knownKeys(accountKeys: string[]): Promise<Set<string>> {
    return new Set(accountKeys.filter((k) => this.rows.has(k)));
  }

  async recordForReview(
    a: { branch: string; account: string; customerNo: string },
    status: 'REVIEW_MANUAL' | 'REVIEW_NOT_CLEAN',
    reason: string,
    at: Date,
  ): Promise<boolean> {
    const accountKey = obdxAccountKey(a.branch, a.account);
    if (this.rows.has(accountKey)) return false;
    this.rows.set(accountKey, {
      accountKey,
      branch: a.branch,
      account: a.account,
      customerNo: a.customerNo,
      authorizedAt: at,
      nadStatus: status,
      nadAttempts: 0,
      nadNextAt: null,
      nadError: reason.slice(0, 200),
      nadAt: null,
      smsStatus: 'NOT_SENT',
    });
    return true;
  }
}
