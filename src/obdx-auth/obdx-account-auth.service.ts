import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { oraCode } from '../flexcube/oracle-error';
import { IObdxAccountRepository } from '../persistence/obdx-account';
import { FcubsIaTransportError, IFcubsIaClient } from './fcubs-ia.client';
import { ObdxAccountSource, PendingObdxAccount } from './obdx-account.source';
import { NadPassResult, ObdxNadService } from './obdx-nad.service';
import { ObdxReconcileService, ReconPassResult } from './obdx-recon.service';

export interface ObdxAccountAuthOptions {
  source: string;
  userId: string;
  entity?: string;
  batchSize: number;
  /** Failed calls per account revision (branch + account + MOD_NO) before it is left to the branch. */
  maxAttempts: number;
  retryDelayMs: number;
}

interface Failure {
  attempts: number;
  nextAt: number;
}

export interface ObdxAuthPassResult {
  authorized: number;
  failed: number;
  skipped: number;
  /** NAD step of the same pass, when OBDX_NAD_ENABLED */
  nad?: NadPassResult;
  /** Reconciliation of the same pass, when OBDX_RECON_ENABLED and its interval has passed */
  recon?: ReconPassResult;
}

/**
 * One pass: every OBDX account waiting for authorization whose customer REIS cleared is authorized through
 * FCUBSIAService. Failures are retried after retryDelayMs, up to maxAttempts per account revision, then reported once
 * and left alone (a branch user authorizes it, or a new MOD_NO starts over). The failure memory is in process: a
 * restart tries again, which is harmless (FLEXCUBE refuses an account that is no longer unauthorized).
 */
export class ObdxAccountAuthService {
  private readonly logger = new Logger(ObdxAccountAuthService.name);
  private readonly failures = new Map<string, Failure>();

  constructor(
    private readonly accounts: ObdxAccountSource,
    private readonly client: IFcubsIaClient,
    private readonly options: ObdxAccountAuthOptions,
    /** Every account authorized here is recorded for the follow-up steps (NAD, SMS). */
    private readonly registry: IObdxAccountRepository,
    private readonly nad: ObdxNadService | null = null,
    /** Runs after the authorizations and before NAD, in the same pass: never beside the normal path. */
    private readonly reconciler: ObdxReconcileService | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  async runOnce(): Promise<ObdxAuthPassResult> {
    const result: ObdxAuthPassResult = { authorized: 0, failed: 0, skipped: 0 };
    const pending = await this.accounts.findPending(this.options.batchSize);
    const seen = new Set<string>();
    for (const account of pending) {
      const key = keyOf(account);
      seen.add(key);
      const failure = this.failures.get(key);
      if (
        failure &&
        (failure.attempts >= this.options.maxAttempts || failure.nextAt > this.now())
      ) {
        result.skipped++;
        continue;
      }
      if (await this.authorize(account, key)) result.authorized++;
      else result.failed++;
    }
    // an account no longer listed was authorized (here or by a branch), closed or changed: forget it
    for (const key of [...this.failures.keys()]) if (!seen.has(key)) this.failures.delete(key);
    if (this.reconciler) {
      const recon = await this.reconciler.runIfDue();
      if (recon) result.recon = recon;
    }
    if (this.nad) result.nad = await this.nad.runOnce();
    return result;
  }

  private async authorize(account: PendingObdxAccount, key: string): Promise<boolean> {
    const msgId = randomUUID();
    const ids = {
      branch: account.branch,
      account: account.account,
      modNo: account.modNo,
      customerNo: account.customerNo,
      msgId,
    };
    try {
      const answer = await this.client.authorizeAccount({
        source: this.options.source,
        userId: this.options.userId,
        entity: this.options.entity,
        msgId,
        branch: account.branch,
        account: account.account,
        modNo: account.modNo,
      });
      if (answer.status === 'SUCCESS') {
        this.failures.delete(key);
        this.logger.log({ event: 'obdx.account.authorized', ...ids });
        await this.record(account);
        return true;
      }
      this.recordFailure(key, {
        ...ids,
        status: answer.status,
        errors: answer.errors.map((e) => `${e.code}: ${e.description}`.slice(0, 300)),
        warnings: answer.warnings.map((w) => w.code),
      });
    } catch (error) {
      this.recordFailure(key, {
        ...ids,
        status: 'TRANSPORT',
        error: error instanceof FcubsIaTransportError ? error.code : oraCode(error),
      });
    }
    return false;
  }

  /** A failed write here only delays NAD: the authorization itself is done and logged. */
  private async record(account: PendingObdxAccount): Promise<void> {
    try {
      await this.registry.recordAuthorized(account, new Date(this.now()));
    } catch (error) {
      this.logger.error({
        event: 'obdx.account.recordFailed',
        branch: account.branch,
        account: account.account,
        customerNo: account.customerNo,
        error: oraCode(error),
      });
    }
  }

  private recordFailure(key: string, detail: Record<string, unknown>): void {
    const previous = this.failures.get(key);
    const failure: Failure = {
      attempts: (previous?.attempts ?? 0) + 1,
      nextAt: this.now() + this.options.retryDelayMs,
    };
    const exhausted = failure.attempts >= this.options.maxAttempts;
    this.logger.warn({
      event: exhausted ? 'obdx.account.authorizeGaveUp' : 'obdx.account.authorizeFailed',
      attempt: failure.attempts,
      maxAttempts: this.options.maxAttempts,
      ...detail,
    });
    this.failures.set(key, failure);
  }
}

const keyOf = (a: PendingObdxAccount): string => `${a.branch}/${a.account}/${a.modNo ?? ''}`;
