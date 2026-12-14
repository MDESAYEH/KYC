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
import { FcubsIaClient } from './fcubs-ia.client';
import { ObdxAccountAuthService } from './obdx-account-auth.service';
import { ObdxAccountSource } from './obdx-account.source';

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

/** The OBDX account authorizer, or null when OBDX_AUTH_ENABLED is not true. */
export function createObdxAccountAuth(
  executor: IFlexcubeSqlExecutor | null,
  config: AppConfig['obdxAuth'],
  stagingTable: string,
): ObdxAccountAuthService | null {
  if (!config.enabled) return null;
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
  );
}

/** Authorizes the accounts OBDX opens once REIS cleared the customer. Off by default (OBDX_AUTH_ENABLED). */
@Module({
  imports: [FlexcubeModule],
  providers: [
    {
      provide: 'OBDX_AUTH_SCHEDULER',
      inject: [FLEXCUBE_SQL_EXECUTOR, ConfigService],
      useFactory: (executor: IFlexcubeSqlExecutor | null, config: ConfigService) => {
        const obdx = config.getOrThrow<AppConfig['obdxAuth']>('obdxAuth');
        const flexcube = config.getOrThrow<AppConfig['flexcube']>('flexcube');
        return new FlexcubeSyncScheduler(
          createObdxAccountAuth(executor, obdx, flexcube.stagingTable),
          obdx.intervalMs,
          'obdx.auth',
        );
      },
    },
  ],
})
export class ObdxAuthModule {}
