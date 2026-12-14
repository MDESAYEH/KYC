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
import { DEFAULT_SMS_TEXTS, LogOnlyComplianceMailer, LogOnlySmsSender } from './senders';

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
  if (n.channel !== 'log') {
    problems.push('OBDX_NOTIFY_CHANNEL must be log (the SMS gateway is not configured yet)');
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
): ObdxNotifyService | null {
  if (!n.enabled) return null;
  if (!executor) {
    throw new ObdxNotifyConfigError(
      'OBDX_NOTIFY_ENABLED=true requires the FLEXCUBE database (FLEXCUBE_DB_*)',
    );
  }
  const problems = obdxNotifyConfigProblems(n);
  if (problems.length > 0) throw new ObdxNotifyConfigError(problems.join('; '));
  return new ObdxNotifyService(
    new NotifySource(executor, stagingTable, obdxMakerId),
    notifications,
    new LogOnlySmsSender(),
    new LogOnlyComplianceMailer(),
    {
      since: normalizeSyncStartDate(n.since) as string,
      batchSize: n.batchSize,
      maxAttempts: n.maxAttempts,
      retryDelayMs: n.retryDelayMs,
      texts: {
        UNDER_REVIEW: n.texts.UNDER_REVIEW ?? DEFAULT_SMS_TEXTS.UNDER_REVIEW,
        BLOCKED: n.texts.BLOCKED ?? DEFAULT_SMS_TEXTS.BLOCKED,
        ACCOUNT_OPENED: n.texts.ACCOUNT_OPENED ?? DEFAULT_SMS_TEXTS.ACCOUNT_OPENED,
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
        return new FlexcubeSyncScheduler(
          createObdxNotify(executor, notifications, n, flexcube.stagingTable, obdx.makerId),
          n.intervalMs,
          'obdx.notify',
        );
      },
    },
  ],
})
export class ObdxNotifyModule {}
