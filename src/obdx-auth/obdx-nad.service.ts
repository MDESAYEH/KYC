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
  /** Code of this bank in NAD answers (NAD_INSTITUTION_CODE, default 028): a 409 is accepted only for it. */
  institutionCode: string;
}

export interface NadPassResult {
  enrolled: number;
  failed: number;
  notEligible: number;
  /** refused by NAD: no retry */
  rejected: number;
  /** 409 whose lookup shows the account registered differently, or not at all: no retry */
  conflicts: number;
}

type Built = { enrollment: NadEnrollment } | { missing: string[] };

/**
 * Registers in NAD every account the adapter authorized (obdx_account, nad_status PENDING). The data is read from
 * FLEXCUBE at each attempt, so a corrected value is picked up by the next one. A 409 is NOT a success by itself: the
 * IBAN is looked up, and only when NAD shows this very account (same IBAN, same number, this bank) is it
 * ALREADY_ENROLLED; a different or missing registration is NAD_CONFLICT; a lookup that cannot be done leaves
 * VERIFY_PENDING (looked up again later, never enrolled again). A refusal of NAD (400 / 422) is REJECTED at once.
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
    const result: NadPassResult = {
      enrolled: 0,
      failed: 0,
      notEligible: 0,
      rejected: 0,
      conflicts: 0,
    };
    const due = await this.accounts.findNadDue(new Date(this.now()), this.options.batchSize);
    for (const record of due) {
      const outcome = await this.enroll(record);
      await this.accounts.recordNad(record.accountKey, outcome, new Date(this.now()));
      if (outcome.status === 'ENROLLED' || outcome.status === 'ALREADY_ENROLLED') result.enrolled++;
      else if (outcome.status === 'NOT_ELIGIBLE') result.notEligible++;
      else if (outcome.status === 'REJECTED') result.rejected++;
      else if (outcome.status === 'NAD_CONFLICT') result.conflicts++;
      else result.failed++;
    }
    return result;
  }

  private async enroll(record: ObdxAccountRecord): Promise<NadOutcome> {
    const ids = { branch: record.branch, account: record.account, customerNo: record.customerNo };
    const attempts = record.nadAttempts + 1;
    if (record.nadStatus === 'VERIFY_PENDING') return this.reverify(record, attempts, ids);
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
        this.logger.log({ event: 'obdx.nad.alreadyRegistered', code: answer.code, ...ids });
        return this.verifyExisting(built.enrollment.account, attempts, ids);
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

  /**
   * After a 409: is THIS account the one registered? Compares what NAD returns for our IBAN with what we sent
   * (IBAN, account number) and with this bank's institution code. The name is never used as proof. Values are
   * compared, never logged.
   */
  private async verifyExisting(
    sent: { iban: string; number: string },
    attempts: number,
    ids: Record<string, string>,
  ): Promise<NadOutcome> {
    const found = await this.nad.lookupByIban(sent.iban);
    if (found.kind === 'ERROR') return this.unverified(attempts, found.code, ids);
    if (found.kind === 'NOT_FOUND') {
      return this.conflict(attempts, 'NAD_409_NOT_REGISTERED', [], ids);
    }
    const mismatched = [
      sameIban(found.iban, sent.iban) ? null : 'iban',
      found.number.trim() === sent.number ? null : 'number',
      found.institutionCode === this.options.institutionCode ? null : 'institution',
    ].filter((v): v is string => v !== null);
    if (mismatched.length > 0) {
      return this.conflict(attempts, `NAD_409_MISMATCH:${mismatched.join(',')}`, mismatched, ids);
    }
    this.logger.log({ event: 'obdx.nad.alreadyEnrolledVerified', ...ids });
    return { status: 'ALREADY_ENROLLED', attempts, nextAt: null, error: 'NAD-001:VERIFIED' };
  }

  /**
   * A 409 still waiting for its check (VERIFY_PENDING): only the lookup is done again, never the enrollment, whatever
   * happens before it (FLEXCUBE read failure, account not found, data that became invalid). Only the IBAN and the
   * account number are needed; the other enrollment rules played their part before the 409.
   */
  private async reverify(
    record: ObdxAccountRecord,
    attempts: number,
    ids: Record<string, string>,
  ): Promise<NadOutcome> {
    let source: NadSourceData | null;
    try {
      source = await this.data.load(record.branch, record.account, record.customerNo);
    } catch (error) {
      return this.unverified(attempts, `DB:${oraCode(error)}`, ids);
    }
    if (!source) return this.unverified(attempts, 'ACCOUNT_NOT_FOUND', ids);
    const iban = nadIban(source.iban);
    const number = nadAccountNumber(
      source.account,
      record.branch,
      this.options.accountNumberFormat,
    );
    const missing = [iban ? null : 'account.iban', number ? null : 'account.number'].filter(
      (v): v is string => v !== null,
    );
    if (!iban || !number)
      return this.unverified(attempts, `INVALID_DATA:${missing.join(',')}`, ids);
    return this.verifyExisting({ iban, number }, attempts, ids);
  }

  /** The 409 is still unresolved: VERIFY_PENDING again (looked up later), GAVE_UP once attempts are exhausted. */
  private unverified(attempts: number, code: string, ids: Record<string, string>): NadOutcome {
    const error = `NAD_409_UNVERIFIED:${code}`;
    const exhausted = attempts >= this.options.maxAttempts;
    this.logger.warn({
      event: exhausted ? 'obdx.nad.gaveUp' : 'obdx.nad.verifyPending',
      attempt: attempts,
      maxAttempts: this.options.maxAttempts,
      error,
      ...ids,
    });
    return exhausted
      ? { status: 'GAVE_UP', attempts, nextAt: null, error }
      : {
          status: 'VERIFY_PENDING',
          attempts,
          nextAt: new Date(this.now() + this.options.retryDelayMs),
          error,
        };
  }

  private conflict(
    attempts: number,
    error: string,
    fields: string[],
    ids: Record<string, string>,
  ): NadOutcome {
    this.logger.warn({ event: 'obdx.nad.conflict', error, fields, ...ids });
    return { status: 'NAD_CONFLICT', attempts, nextAt: null, error };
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

const sameIban = (a: string, b: string): boolean =>
  a.replace(/\s+/g, '').toUpperCase() === b.replace(/\s+/g, '').toUpperCase();
