import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import { normalizeSyncStartDate } from '../flexcube/source/flexcube-kyc-source';
import { FlexcubeModule } from '../flexcube/flexcube.module';
import { FLEXCUBE_SQL_EXECUTOR, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';
import { FlexcubeSyncScheduler } from '../flexcube-sync/flexcube-sync.scheduler';
import { INotificationRepository, NOTIFICATION_REPOSITORY } from '../persistence/obdx-notification';
import { PersistenceModule } from '../persistence/persistence.module';
import { NotifySource } from './notify.source';
import { ObdxNotifyService } from './obdx-notify.service';
import { MasafaSmsSender } from './masafa-sms.sender';
import {
  DEFAULT_NAD_SMS_TEXTS,
  DEFAULT_SMS_TEXTS,
  ISmsSender,
  LogOnlyComplianceMailer,
  LogOnlySmsSender,
} from './senders';

export class ObdxNotifyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObdxNotifyConfigError';
  }
}

/** Every problem at once, naming environment variables only. */
export function obdxNotifyConfigProblems(n: AppConfig['obdxNotify']): string[] {
  const problems: string[] = [];
  if (normalizeSyncStartDate(n.since) === undefined) {
    problems.push(
      'OBDX_NOTIFY_SINCE (ISO date / timestamp) is required: earlier decisions are never announced',
    );
  }
  if (n.channel !== 'log' && n.channel !== 'masafa') {
    problems.push('OBDX_NOTIFY_CHANNEL must be log or masafa');
  }
  if (n.channel === 'masafa') {
    if (!n.masafa.username)
      problems.push('MASAFA_USERNAME is required for OBDX_NOTIFY_CHANNEL=masafa');
    if (!n.masafa.password)
      problems.push('MASAFA_PASSWORD is required for OBDX_NOTIFY_CHANNEL=masafa');
    if (!/^https:\/\//i.test(n.masafa.baseUrl))
      problems.push('MASAFA_BASE_URL must be an https URL');
  }
  return problems;
}

/**
 * L-6: a send still running must never be taken for an interrupted one. The stuck limit must be at least twice the
 * longest timeout of a channel (a send that times out is followed by its result write), and a real channel must say
 * how long a send can take. The log channel has no timeout. Names the variable only, never a value.
 */
export function notifyTimingProblems(
  stuckAfterMs: number,
  channels: { channel: string; timeoutMs?: number }[],
): string[] {
  const problems: string[] = [];
  for (const c of channels) {
    if (c.channel === 'log') continue;
    if (c.timeoutMs === undefined || !Number.isFinite(c.timeoutMs) || c.timeoutMs <= 0) {
      problems.push(
        `the ${c.channel} channel must declare its timeout before OBDX_NOTIFY_STUCK_MS can be checked`,
      );
    } else if (stuckAfterMs < 2 * c.timeoutMs) {
      problems.push(`OBDX_NOTIFY_STUCK_MS must be at least twice the ${c.channel} channel timeout`);
    }
  }
  return problems;
}

/** The messages pass, or null when OBDX_NOTIFY_ENABLED is not true. */
export function createObdxNotify(
  executor: IFlexcubeSqlExecutor | null,
  notifications: INotificationRepository,
  n: AppConfig['obdxNotify'],
  stagingTable: string,
  obdxMakerId: string,
  nadEnabled = false,
): ObdxNotifyService | null {
  if (!n.enabled) return null;
  if (!executor) {
    throw new ObdxNotifyConfigError(
      'OBDX_NOTIFY_ENABLED=true requires the FLEXCUBE database (FLEXCUBE_DB_*)',
    );
  }
  const problems = obdxNotifyConfigProblems(n);
  if (problems.length > 0) throw new ObdxNotifyConfigError(problems.join('; '));
  const sms: ISmsSender =
    n.channel === 'masafa'
      ? new MasafaSmsSender({
          baseUrl: n.masafa.baseUrl,
          username: n.masafa.username as string,
          password: n.masafa.password as string,
          senderId: n.masafa.senderId,
          timeoutMs: n.masafa.timeoutMs,
        })
      : new LogOnlySmsSender();
  const mailer = new LogOnlyComplianceMailer();
  const timing = notifyTimingProblems(n.stuckAfterMs, [sms, mailer]);
  if (timing.length > 0) throw new ObdxNotifyConfigError(timing.join('; '));
  return new ObdxNotifyService(
    new NotifySource(executor, stagingTable, obdxMakerId),
    notifications,
    sms,
    mailer,
    {
      since: normalizeSyncStartDate(n.since) as string,
      batchSize: n.batchSize,
      maxAttempts: n.maxAttempts,
      retryDelayMs: n.retryDelayMs,
      stuckAfterMs: n.stuckAfterMs,
      texts: {
        UNDER_REVIEW: n.texts.UNDER_REVIEW ?? DEFAULT_SMS_TEXTS.UNDER_REVIEW,
        BLOCKED: n.texts.BLOCKED ?? DEFAULT_SMS_TEXTS.BLOCKED,
        ACCOUNT_OPENED: n.texts.ACCOUNT_OPENED ?? DEFAULT_SMS_TEXTS.ACCOUNT_OPENED,
      },
      nadWaitMs: nadEnabled ? n.nadWaitMs : 0,
      nadTexts: {
        NAD_OK: n.nadTexts.NAD_OK ?? DEFAULT_NAD_SMS_TEXTS.NAD_OK,
        NAD_PHONE: n.nadTexts.NAD_PHONE ?? DEFAULT_NAD_SMS_TEXTS.NAD_PHONE,
        NAD_FAILED: n.nadTexts.NAD_FAILED ?? DEFAULT_NAD_SMS_TEXTS.NAD_FAILED,
      },
    },
  );
}

/** Messages of the OBDX flow (SMS / compliance mail). Off by default (OBDX_NOTIFY_ENABLED). */
@Module({
  imports: [FlexcubeModule, PersistenceModule],
  providers: [
    {
      provide: 'OBDX_NOTIFY_SCHEDULER',
      inject: [FLEXCUBE_SQL_EXECUTOR, NOTIFICATION_REPOSITORY, ConfigService],
      useFactory: (
        executor: IFlexcubeSqlExecutor | null,
        notifications: INotificationRepository,
        config: ConfigService,
      ) => {
        const n = config.getOrThrow<AppConfig['obdxNotify']>('obdxNotify');
        const obdx = config.getOrThrow<AppConfig['obdxAuth']>('obdxAuth');
        const flexcube = config.getOrThrow<AppConfig['flexcube']>('flexcube');
        const nad = config.getOrThrow<AppConfig['nad']>('nad');
        return new FlexcubeSyncScheduler(
          createObdxNotify(
            executor,
            notifications,
            n,
            flexcube.stagingTable,
            obdx.makerId,
            nad.enabled && obdx.enabled,
          ),
          n.intervalMs,
          'obdx.notify',
        );
      },
    },
  ],
})
export class ObdxNotifyModule {}
