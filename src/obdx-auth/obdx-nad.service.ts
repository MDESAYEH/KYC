import { Logger } from '@nestjs/common';
import { oraCode } from '../flexcube/oracle-error';
import { IObdxAccountRepository, NadOutcome, ObdxAccountRecord } from '../persistence/obdx-account';
import { NadDataSource, NadSourceData } from './nad-data.source';
import {
  INadClient,
  NadAccountNumberFormat,
  nadAccountNumber,
  NadEnrollment,
  nadIban,
  nadNationalId,
  nadPhoneNumber,
} from './nad.client';

export interface ObdxNadOptions {
  batchSize: number;
  maxAttempts: number;
  retryDelayMs: number;
  accountNumberFormat: NadAccountNumberFormat;
  /** Only customers whose STTM_CUSTOMER.NATIONALITY is LY are sent (NAD needs a Libyan national id). */
  libyansOnly: boolean;
}

export interface NadPassResult {
  enrolled: number;
  failed: number;
  notEligible: number;
  /** refused by NAD: no retry */
  rejected: number;
}

type Built = { enrollment: NadEnrollment } | { missing: string[] };

/**
 * Registers in NAD every account the adapter authorized (obdx_account, nad_status PENDING). The data is read from
 * FLEXCUBE at each attempt, so a corrected value is picked up by the next one. 409 (already registered) closes the
 * account like a success. A refusal of NAD (400 / 422) is REJECTED at once: the same data would be refused again.
 * Other failures wait retryDelayMs, up to maxAttempts, then the account is GAVE_UP for an operator.
 * The national id, phone number and IBAN are never logged nor stored here.
 */
export class ObdxNadService {
  private readonly logger = new Logger(ObdxNadService.name);

  constructor(
    private readonly accounts: IObdxAccountRepository,
    private readonly data: NadDataSource,
    private readonly nad: INadClient,
    private readonly options: ObdxNadOptions,
    private readonly now: () => number = Date.now,
  ) {}

  async runOnce(): Promise<NadPassResult> {
    const result: NadPassResult = { enrolled: 0, failed: 0, notEligible: 0, rejected: 0 };
    const due = await this.accounts.findNadDue(new Date(this.now()), this.options.batchSize);
    for (const record of due) {
      const outcome = await this.enroll(record);
      await this.accounts.recordNad(record.accountKey, outcome, new Date(this.now()));
      if (outcome.status === 'ENROLLED' || outcome.status === 'ALREADY_ENROLLED') result.enrolled++;
      else if (outcome.status === 'NOT_ELIGIBLE') result.notEligible++;
      else if (outcome.status === 'REJECTED') result.rejected++;
      else result.failed++;
    }
    return result;
  }

  private async enroll(record: ObdxAccountRecord): Promise<NadOutcome> {
    const ids = { branch: record.branch, account: record.account, customerNo: record.customerNo };
    const attempts = record.nadAttempts + 1;
    let source: NadSourceData | null;
    try {
      source = await this.data.load(record.branch, record.account, record.customerNo);
    } catch (error) {
      return this.failed(attempts, `DB:${oraCode(error)}`, ids);
    }
    if (!source) return this.failed(attempts, 'ACCOUNT_NOT_FOUND', ids);
    if (this.options.libyansOnly && (source.nationality ?? '').toUpperCase() !== 'LY') {
      this.logger.log({ event: 'obdx.nad.notEligible', reason: 'NOT_LIBYAN', ...ids });
      return { status: 'NOT_ELIGIBLE', attempts, nextAt: null, error: 'NOT_LIBYAN' };
    }
    const built = this.build(record, source);
    if ('missing' in built) {
      return this.failed(attempts, `INVALID_DATA:${built.missing.join(',')}`, ids);
    }
    const answer = await this.nad.enroll(built.enrollment);
    switch (answer.kind) {
      case 'ENROLLED':
        this.logger.log({ event: 'obdx.nad.enrolled', ...ids });
        return { status: 'ENROLLED', attempts, nextAt: null, error: null };
      case 'ALREADY_ENROLLED':
        this.logger.log({ event: 'obdx.nad.alreadyEnrolled', code: answer.code, ...ids });
        return { status: 'ALREADY_ENROLLED', attempts, nextAt: null, error: answer.code };
      case 'REFUSED': {
        const error = `${answer.code}:${answer.fields.join(',')}`;
        this.logger.warn({
          event: 'obdx.nad.rejected',
          code: answer.code,
          httpStatus: answer.httpStatus,
          fields: answer.fields,
          messages: answer.messages,
          ...ids,
        });
        return { status: 'REJECTED', attempts, nextAt: null, error };
      }
      default:
        return this.failed(attempts, answer.code, ids);
    }
  }

  /** The request, or the names of the values that break NAD's rules (never the values). */
  private build(record: ObdxAccountRecord, s: NadSourceData): Built {
    const nationalId = nadNationalId(s.nationalId);
    const phoneNumber = nadPhoneNumber(s.phoneNumber);
    const number = nadAccountNumber(s.account, record.branch, this.options.accountNumberFormat);
    const iban = nadIban(s.iban);
    const name = s.accountName;
    const missing = [
      nationalId ? null : 'nationalId',
      phoneNumber ? null : 'phoneNumber',
      number ? null : 'account.number',
      name ? null : 'account.name',
      iban ? null : 'account.iban',
    ].filter((v): v is string => v !== null);
    if (missing.length > 0 || !nationalId || !phoneNumber || !number || !iban || !name) {
      return { missing };
    }
    return {
      enrollment: {
        nationalId,
        phoneNumber,
        account: { number, name, iban, ...(s.currency ? { currency: s.currency } : {}) },
      },
    };
  }

  private failed(attempts: number, error: string, ids: Record<string, string>): NadOutcome {
    const exhausted = attempts >= this.options.maxAttempts;
    this.logger.warn({
      event: exhausted ? 'obdx.nad.gaveUp' : 'obdx.nad.failed',
      attempt: attempts,
      maxAttempts: this.options.maxAttempts,
      error,
      ...ids,
    });
    return exhausted
      ? { status: 'GAVE_UP', attempts, nextAt: null, error }
      : {
          status: 'PENDING',
          attempts,
          nextAt: new Date(this.now() + this.options.retryDelayMs),
          error,
        };
  }
}
