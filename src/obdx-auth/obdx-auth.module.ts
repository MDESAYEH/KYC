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
import { IObdxAccountRepository, OBDX_ACCOUNT_REPOSITORY } from '../persistence/obdx-account';
import { PersistenceModule } from '../persistence/persistence.module';
import { FcubsIaClient } from './fcubs-ia.client';
import { NadDataSource, sourceColumn } from './nad-data.source';
import { NadAccountNumberFormat, NadClient } from './nad.client';
import { ObdxAccountAuthService } from './obdx-account-auth.service';
import { ObdxAccountSource } from './obdx-account.source';
import { ObdxNadService } from './obdx-nad.service';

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
  if (config.userId && config.userId.toUpperCase() === config.makerId.toUpperCase()) {
    problems.push('OBDX_AUTH_USER_ID must differ from OBDX_AUTH_MAKER_ID (maker and checker)');
  }
  return problems;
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
): ObdxAccountAuthService | null {
  if (!config.enabled) {
    if (nad?.enabled) throw new ObdxAuthConfigError(nadConfigProblems(nad, config).join('; '));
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
    new ObdxAccountSource(executor, stagingTable, config.makerId),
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
  );
}

/** Authorizes the accounts OBDX opens once REIS cleared the customer. Off by default (OBDX_AUTH_ENABLED). */
@Module({
  imports: [FlexcubeModule, PersistenceModule],
  providers: [
    {
      provide: 'OBDX_AUTH_SCHEDULER',
      inject: [FLEXCUBE_SQL_EXECUTOR, OBDX_ACCOUNT_REPOSITORY, ConfigService],
      useFactory: (
        executor: IFlexcubeSqlExecutor | null,
        registry: IObdxAccountRepository,
        config: ConfigService,
      ) => {
        const obdx = config.getOrThrow<AppConfig['obdxAuth']>('obdxAuth');
        const nad = config.getOrThrow<AppConfig['nad']>('nad');
        const flexcube = config.getOrThrow<AppConfig['flexcube']>('flexcube');
        return new FlexcubeSyncScheduler(
          createObdxAccountAuth(executor, obdx, flexcube.stagingTable, registry, nad),
          obdx.intervalMs,
          'obdx.auth',
        );
      },
    },
  ],
})
export class ObdxAuthModule {}
