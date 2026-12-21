import { Logger } from '@nestjs/common';
import { oraCode } from '../flexcube/oracle-error';
import { IObdxAccountRepository, obdxAccountKey } from '../persistence/obdx-account';
import { INotificationRepository } from '../persistence/obdx-notification';
import { minusDays, ObdxReconSource, ReconCandidate } from './obdx-recon.source';

export interface ReconScope {
  /** go-live, database clock (YYYY-MM-DDTHH:MI:SS): an older CLEAN does not count */
  since: string;
  /** go-live, FLEXCUBE business date (YYYY-MM-DD): accounts created earlier are history, never read */
  businessSince: string;
  /** business days looked back from each branch's business date (a bound on the work, not on correctness) */
  lookbackDays: number;
  /** rows per page (OBDX_RECON_MAX_ROWS) */
  pageSize: number;
  /** pages per branch and run (OBDX_RECON_MAX_PAGES): reaching it leaves the run INCOMPLETE */
  maxPages: number;
}

export interface ObdxReconOptions {
  scope: ReconScope;
  /** Pause between two reconciliations (the authorization pass runs much more often). */
  intervalMs: number;
  /** Log what would be done, change nothing (default). */
  dryRun: boolean;
  /**
   * FLEXCUBE users the adapter authorizes with. Since the final review (H-3) they PROVE nothing: an account they
   * authorized is still reviewed by a person (reason ADAPTER_USER_UNPROVEN), because a person may sign in with the
   * same user (TEST004 is shared on UAT1). They only make the reason more precise.
   */
  adapterCheckers: string[];
}

/**
 * REVIEW_MANUAL / REVIEW_NOT_CLEAN: written for a person (no NAD, no message).
 * UNDETERMINED: not written at all (M-2): whether the account is history or new cannot be told; listed only.
 */
export type ReconDecision = 'REVIEW_MANUAL' | 'REVIEW_NOT_CLEAN' | 'UNDETERMINED';

export interface ReconItem {
  candidate: ReconCandidate;
  decision: ReconDecision;
  reason: string;
}

export interface ReconScanResult {
  items: ReconItem[];
  /** every configured branch read to its end */
  complete: boolean;
  /** `<branch|*>:<reason>`: BUSINESS_DATES_UNAVAILABLE, NO_BUSINESS_DATE, READ_FAILED:<code>, MAX_PAGES */
  incomplete: string[];
  pages: number;
  /** authorized OBDX accounts read, known ones included */
  candidates: number;
}

export interface ReconPassResult {
  ran: boolean;
  dryRun: boolean;
  complete: boolean;
  incomplete: string[];
  pages: number;
  candidates: number;
  unknown: number;
  reviewManual: number;
  reviewNotClean: number;
  undetermined: number;
  errors: number;
}

/**
 * The decision for one authorized OBDX account the adapter never recorded. No automatic completion (H-3): the
 * adapter cannot prove from FLEXCUBE that IT authorized the account (CHECKER_ID is a user name, a person may use the
 * same one), so every such account is reviewed by a person. The order only picks the alert level and the reasons:
 *  1. created on the go-live business day, or creation day unreadable: UNDETERMINED (history or new, nobody knows);
 *  2. no valid CLEAN (no KYC, several KYC records, a revision on its way, latest SEQ_NO not CLEAN): REVIEW_NOT_CLEAN;
 *  3. otherwise REVIEW_MANUAL, with every reason found (restrictions, record status, modification, checker).
 */
export function classifyReconCandidate(
  c: ReconCandidate,
  adapterCheckers: string[],
  businessSince: string,
): { decision: ReconDecision; reason: string } {
  if (!c.createdOn) return { decision: 'UNDETERMINED', reason: 'CREATION_DAY_UNKNOWN' };
  if (c.createdOn <= businessSince) return { decision: 'UNDETERMINED', reason: 'GO_LIVE_DAY' };

  const manual: string[] = [];
  const restricted = Object.entries(c.restrictions)
    .filter(([, v]) => v !== 'N')
    .map(([k, v]) => `${k}=${v === 'Y' ? 'Y' : '?'}`);
  if (restricted.length > 0) manual.push(`RESTRICTED:${restricted.join(',')}`);
  if (c.recordStat !== 'O') manual.push(`RECORD_STAT:${c.recordStat || '?'}`);
  if (c.modNo !== 1) manual.push(`MOD_NO:${c.modNo ?? '?'}`);
  const checker = c.checkerId.toUpperCase();
  manual.push(
    adapterCheckers.some((u) => u.toUpperCase() === checker) && checker
      ? `ADAPTER_USER_UNPROVEN:${c.checkerId}`
      : `CHECKER:${c.checkerId || 'NONE'}`,
  );

  const notClean =
    c.kycCount === 0
      ? 'NO_KYC'
      : c.kycCount > 1
        ? 'MULTIPLE_KYC'
        : c.openRevision
          ? 'OPEN_REVISION'
          : !c.latestClean
            ? 'NO_VALID_CLEAN'
            : null;
  if (notClean) return { decision: 'REVIEW_NOT_CLEAN', reason: [notClean, ...manual].join(';') };
  return { decision: 'REVIEW_MANUAL', reason: manual.join(';') };
}

/** Marker of the held "account opened" message (the late-message policy is the bank's decision, not taken yet). */
export const RECON_HOLD_CHANNEL = 'reconciliation';

/**
 * Reconciliation of the OBDX accounts authorized in FLEXCUBE that obdx_account does not hold (lost SOAP answer,
 * branch authorization, failed record). Off by default; dry run by default. Runs INSIDE the authorization pass (after
 * it, before NAD), never beside it. It never authorizes, registers or sends anything: every account it finds is
 * written for a person (REVIEW_MANUAL / REVIEW_NOT_CLEAN), with its "account opened" message HELD first, or only
 * listed (UNDETERMINED). A run that could not read everything says so (complete=false, obdx.recon.incomplete).
 */
export class ObdxReconcileService {
  private readonly logger = new Logger(ObdxReconcileService.name);
  private lastRunAt: number | null = null;

  constructor(
    private readonly source: ObdxReconSource,
    private readonly accounts: IObdxAccountRepository,
    private readonly notifications: INotificationRepository,
    private readonly options: ObdxReconOptions,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs when the interval has passed since the last run (the first call runs). */
  async runIfDue(): Promise<ReconPassResult | null> {
    const t = this.now();
    if (this.lastRunAt !== null && t - this.lastRunAt < this.options.intervalMs) return null;
    this.lastRunAt = t;
    return this.runOnce();
  }

  /**
   * Reads every branch page by page and judges the accounts obdx_account does not hold. Writes nothing (the daily
   * report uses it as is). Stops a branch at the first failure and reports it; the other branches go on.
   */
  async scan(): Promise<ReconScanResult> {
    const s = this.options.scope;
    const result: ReconScanResult = {
      items: [],
      complete: true,
      incomplete: [],
      pages: 0,
      candidates: 0,
    };
    const stop = (where: string, reason: string) => {
      result.complete = false;
      result.incomplete.push(`${where}:${reason}`);
      this.logger.error({ event: 'obdx.recon.incomplete', branch: where, reason });
    };
    let dates: Map<string, string>;
    try {
      dates = await this.source.businessDates();
    } catch (error) {
      stop('*', `BUSINESS_DATES_UNAVAILABLE:${oraCode(error)}`);
      return result;
    }
    const configured = this.source.configuredBranches;
    const branches = configured.length > 0 ? configured : [...dates.keys()];
    if (branches.length === 0) stop('*', 'NO_BUSINESS_DATE');
    for (const branch of branches) {
      const today = dates.get(branch);
      if (!today) {
        stop(branch, 'NO_BUSINESS_DATE');
        continue;
      }
      const lookback = minusDays(today, s.lookbackDays);
      const windowStart = lookback > s.businessSince ? lookback : s.businessSince;
      let after: string | null = null;
      for (let page = 1; ; page++) {
        let rows: ReconCandidate[];
        let known: Set<string>;
        try {
          rows = await this.source.page({
            branch,
            windowStart,
            since: s.since,
            afterAccount: after,
            pageSize: s.pageSize,
          });
          known = await this.accounts.knownKeys(
            rows.map((c) => obdxAccountKey(c.branch, c.account)),
          );
        } catch (error) {
          stop(branch, `READ_FAILED:${oraCode(error)}`);
          break;
        }
        result.pages++;
        result.candidates += rows.length;
        for (const c of rows) {
          if (known.has(obdxAccountKey(c.branch, c.account))) continue;
          result.items.push({
            candidate: c,
            ...classifyReconCandidate(c, this.options.adapterCheckers, s.businessSince),
          });
        }
        if (rows.length < s.pageSize) break;
        const last = rows[rows.length - 1].cursor;
        if (after !== null && last <= after) {
          stop(branch, 'CURSOR_NOT_ADVANCING');
          break;
        }
        after = last;
        if (page >= s.maxPages) {
          stop(branch, 'MAX_PAGES');
          break;
        }
      }
    }
    return result;
  }

  async runOnce(): Promise<ReconPassResult> {
    const scan = await this.scan();
    const result: ReconPassResult = {
      ran: true,
      dryRun: this.options.dryRun,
      complete: scan.complete,
      incomplete: scan.incomplete,
      pages: scan.pages,
      candidates: scan.candidates,
      unknown: scan.items.length,
      reviewManual: 0,
      reviewNotClean: 0,
      undetermined: 0,
      errors: 0,
    };
    for (const { candidate: c, decision, reason } of scan.items) {
      if (decision === 'REVIEW_MANUAL') result.reviewManual++;
      else if (decision === 'REVIEW_NOT_CLEAN') result.reviewNotClean++;
      else result.undetermined++;
      const ids = {
        branch: c.branch,
        account: c.account,
        customerNo: c.customerNo,
        decision,
        reason,
      };
      if (decision === 'UNDETERMINED') {
        this.logger.warn({ event: 'obdx.recon.undetermined', ...ids });
        continue;
      }
      if (this.options.dryRun) {
        this.logger.log({ event: 'obdx.recon.dryRun', ...ids });
        continue;
      }
      try {
        await this.act(c, decision, reason);
        if (decision === 'REVIEW_NOT_CLEAN') {
          this.logger.error({ event: 'obdx.recon.authorizedWithoutClean', ...ids });
        } else {
          this.logger.warn({ event: 'obdx.recon.found', ...ids });
        }
      } catch (error) {
        result.errors++;
        this.logger.error({ event: 'obdx.recon.writeFailed', ...ids, error: oraCode(error) });
      }
    }
    this.logger.log({
      event: 'obdx.recon.pass',
      ...result,
      incomplete: result.incomplete.join(' '),
    });
    return result;
  }

  private async act(
    c: ReconCandidate,
    decision: 'REVIEW_MANUAL' | 'REVIEW_NOT_CLEAN',
    reason: string,
  ): Promise<void> {
    const at = new Date(this.now());
    const accountKey = obdxAccountKey(c.branch, c.account);
    // the hold first: the message scheduler runs on its own timer and must never see the account without it
    await this.notifications.hold(
      {
        kind: 'ACCOUNT_OPENED',
        customerNo: c.customerNo,
        ref: accountKey,
        channel: RECON_HOLD_CHANNEL,
      },
      `RECON:${decision}`,
      at,
    );
    await this.accounts.recordForReview(
      { branch: c.branch, account: c.account, customerNo: c.customerNo },
      decision,
      `RECON:${reason}`,
      at,
    );
  }
}
