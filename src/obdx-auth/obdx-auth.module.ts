import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import { FlexcubeModule } from '../flexcube/flexcube.module';
import {
  assertSafeTableName,
  FLEXCUBE_SQL_EXECUTOR,
  IFlexcubeSqlExecutor,
} from '../flexcube/staging/flexcube-staging';
import { FlexcubeSyncScheduler } from '../flexcube-sync/flexcube-sync.scheduler';
import { normalizeSyncStartDate } from '../flexcube/source/flexcube-kyc-source';
import { IObdxAccountRepository, OBDX_ACCOUNT_REPOSITORY } from '../persistence/obdx-account';
import { INotificationRepository, NOTIFICATION_REPOSITORY } from '../persistence/obdx-notification';
import { PersistenceModule } from '../persistence/persistence.module';
import { FcubsIaClient } from './fcubs-ia.client';
import { NadDataSource, sourceColumn } from './nad-data.source';
import { NadAccountNumberFormat, NadClient } from './nad.client';
import { ObdxAccountAuthService } from './obdx-account-auth.service';
import { ObdxAccountSource } from './obdx-account.source';
import { ObdxNadService } from './obdx-nad.service';
import { ObdxReconcileService } from './obdx-recon.service';
import { ObdxReconSource } from './obdx-recon.source';

export class ObdxAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObdxAuthConfigError';
  }
}

/** Every missing setting at once, naming environment variables only, never values. */
export function obdxAuthConfigProblems(config: AppConfig['obdxAuth']): string[] {
  const problems: string[] = [];
  if (!config.serviceUrl || !/^https?:\/\/\S+$/.test(config.serviceUrl)) {
    problems.push('OBDX_AUTH_SERVICE_URL must be the FCUBSIAService http(s) URL');
  }
  if (!config.userId) problems.push('OBDX_AUTH_USER_ID (the FLEXCUBE checker user) is required');
  if (config.branches.some((b) => !/^[0-9A-Z]{1,3}$/.test(b))) {
    problems.push('OBDX_AUTH_BRANCHES must list branch codes (comma separated, e.g. 001)');
  }
  return problems;
}

/** Every reconciliation setting problem at once, naming environment variables only, never values. */
export function reconConfigProblems(
  recon: AppConfig['obdxRecon'],
  obdx: AppConfig['obdxAuth'],
): string[] {
  const problems: string[] = [];
  if (!obdx.enabled) problems.push('OBDX_RECON_ENABLED=true requires OBDX_AUTH_ENABLED=true');
  if (normalizeSyncStartDate(recon.since) === undefined) {
    problems.push('OBDX_RECON_SINCE (go-live, ISO timestamp, database clock) is required');
  }
  if (!isBusinessDate(recon.businessSince)) {
    problems.push(
      'OBDX_RECON_BUSINESS_SINCE (go-live as a FLEXCUBE business date, YYYY-MM-DD) is required',
    );
  }
  if (
    recon.adapterCheckers.length === 0 ||
    recon.adapterCheckers.some((u) => !/^\w{1,12}$/.test(u))
  ) {
    problems.push(
      'OBDX_RECON_ADAPTER_CHECKERS (or OBDX_AUTH_USER_ID) must name the adapter FLEXCUBE user(s), comma separated',
    );
  }
  if (recon.adapterCheckers.some((u) => u.toUpperCase() === obdx.makerId.toUpperCase())) {
    problems.push(
      'OBDX_RECON_ADAPTER_CHECKERS must not hold OBDX_AUTH_MAKER_ID: the maker is OBDX itself, never the adapter',
    );
  }
  return problems;
}

const isBusinessDate = (v: string | undefined): boolean => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** The reconciliation, or null when OBDX_RECON_ENABLED is not true. */
export function createObdxRecon(
  executor: IFlexcubeSqlExecutor,
  registry: IObdxAccountRepository,
  notifications: INotificationRepository,
  recon: AppConfig['obdxRecon'],
  obdx: AppConfig['obdxAuth'],
  stagingTable: string,
): ObdxReconcileService | null {
  if (!recon.enabled) return null;
  const problems = reconConfigProblems(recon, obdx);
  if (problems.length > 0) throw new ObdxAuthConfigError(problems.join('; '));
  return new ObdxReconcileService(
    new ObdxReconSource(executor, stagingTable, obdx.makerId, obdx.branches),
    registry,
    notifications,
    {
      scope: {
        since: normalizeSyncStartDate(recon.since) as string,
        businessSince: recon.businessSince as string,
        lookbackDays: recon.lookbackDays,
        pageSize: recon.maxRows,
        maxPages: recon.maxPages,
      },
      intervalMs: recon.intervalMs,
      dryRun: recon.dryRun,
      adapterCheckers: recon.adapterCheckers,
    },
  );
}

/** Every NAD setting problem at once, naming environment variables only, never values. */
export function nadConfigProblems(nad: AppConfig['nad'], obdx: AppConfig['obdxAuth']): string[] {
  const problems: string[] = [];
  if (!obdx.enabled) problems.push('OBDX_NAD_ENABLED=true requires OBDX_AUTH_ENABLED=true');
  if (!nad.baseUrl || !/^https:\/\/\S+$/.test(nad.baseUrl)) {
    problems.push('NAD_BASE_URL must be the https URL of the NAD gateway');
  }
  if (!nad.apiKey) problems.push('NAD_API_KEY is required');
  if (!nad.nationalIdColumn) {
    problems.push('OBDX_NAD_NATIONAL_ID_COLUMN (TABLE.COLUMN of the national id) is required');
  }
  for (const [value, variable] of [
    [nad.nationalIdColumn, 'OBDX_NAD_NATIONAL_ID_COLUMN'],
    [nad.phoneColumn, 'OBDX_NAD_PHONE_COLUMN'],
  ] as const) {
    if (!value) continue;
    try {
      sourceColumn(value, variable);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (nad.accountNumberFormat !== 'full' && nad.accountNumberFormat !== 'without-branch') {
    problems.push('OBDX_NAD_ACCOUNT_NUMBER_FORMAT must be full or without-branch');
  }
  if (!/^\d{3}$/.test(nad.institutionCode)) {
    problems.push('NAD_INSTITUTION_CODE must be the 3-digit bank code (028 for AIIB)');
  }
  return problems;
}

/** The NAD step, or null when OBDX_NAD_ENABLED is not true. */
export function createObdxNad(
  executor: IFlexcubeSqlExecutor,
  registry: IObdxAccountRepository,
  nad: AppConfig['nad'],
  obdx: AppConfig['obdxAuth'],
): ObdxNadService | null {
  if (!nad.enabled) return null;
  const problems = nadConfigProblems(nad, obdx);
  if (problems.length > 0) throw new ObdxAuthConfigError(problems.join('; '));
  return new ObdxNadService(
    registry,
    new NadDataSource(executor, nad.nationalIdColumn as string, nad.phoneColumn),
    new NadClient(nad.baseUrl as string, nad.apiKey as string, nad.timeoutMs),
    {
      batchSize: nad.batchSize,
      maxAttempts: nad.maxAttempts,
      retryDelayMs: nad.retryDelayMs,
      accountNumberFormat: nad.accountNumberFormat as NadAccountNumberFormat,
      libyansOnly: nad.libyansOnly,
      institutionCode: nad.institutionCode,
    },
  );
}

/** The OBDX account authorizer (with its NAD step), or null when OBDX_AUTH_ENABLED is not true. */
export function createObdxAccountAuth(
  executor: IFlexcubeSqlExecutor | null,
  config: AppConfig['obdxAuth'],
  stagingTable: string,
  registry: IObdxAccountRepository,
  nad?: AppConfig['nad'],
  recon?: { config: AppConfig['obdxRecon']; notifications: INotificationRepository },
): ObdxAccountAuthService | null {
  if (!config.enabled) {
    if (nad?.enabled) throw new ObdxAuthConfigError(nadConfigProblems(nad, config).join('; '));
    if (recon?.config.enabled) {
      throw new ObdxAuthConfigError(reconConfigProblems(recon.config, config).join('; '));
    }
    return null;
  }
  if (!executor) {
    throw new ObdxAuthConfigError(
      'OBDX_AUTH_ENABLED=true requires the FLEXCUBE database (FLEXCUBE_DB_*)',
    );
  }
  const problems = obdxAuthConfigProblems(config);
  if (problems.length > 0) throw new ObdxAuthConfigError(problems.join('; '));
  assertSafeTableName(stagingTable);
  return new ObdxAccountAuthService(
    new ObdxAccountSource(executor, stagingTable, config.makerId, config.branches),
    new FcubsIaClient(config.serviceUrl as string, config.timeoutMs),
    {
      source: config.source,
      userId: config.userId as string,
      entity: config.entity,
      batchSize: config.batchSize,
      maxAttempts: config.maxAttempts,
      retryDelayMs: config.retryDelayMs,
    },
    registry,
    nad ? createObdxNad(executor, registry, nad, config) : null,
    recon
      ? createObdxRecon(executor, registry, recon.notifications, recon.config, config, stagingTable)
      : null,
  );
}

/** Authorizes the accounts OBDX opens once REIS cleared the customer. Off by default (OBDX_AUTH_ENABLED). */
@Module({
  imports: [FlexcubeModule, PersistenceModule],
  providers: [
    {
      provide: 'OBDX_AUTH_SCHEDULER',
      inject: [
        FLEXCUBE_SQL_EXECUTOR,
        OBDX_ACCOUNT_REPOSITORY,
        NOTIFICATION_REPOSITORY,
        ConfigService,
      ],
      useFactory: (
        executor: IFlexcubeSqlExecutor | null,
        registry: IObdxAccountRepository,
        notifications: INotificationRepository,
        config: ConfigService,
      ) => {
        const obdx = config.getOrThrow<AppConfig['obdxAuth']>('obdxAuth');
        const nad = config.getOrThrow<AppConfig['nad']>('nad');
        const flexcube = config.getOrThrow<AppConfig['flexcube']>('flexcube');
        return new FlexcubeSyncScheduler(
          createObdxAccountAuth(executor, obdx, flexcube.stagingTable, registry, nad, {
            config: config.getOrThrow<AppConfig['obdxRecon']>('obdxRecon'),
            notifications,
          }),
          obdx.intervalMs,
          'obdx.auth',
        );
      },
    },
  ],
})
export class ObdxAuthModule {}
