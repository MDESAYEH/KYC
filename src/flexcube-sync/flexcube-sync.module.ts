import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import {
  FLEXCUBE_STATUS_UPDATER,
  FLEXCUBE_TO_CANONICAL_MAPPER,
  IFlexcubeStatusUpdater,
  IFlexcubeToCanonicalMapper,
} from '../flexcube/flexcube.interfaces';
import { FlexcubeModule } from '../flexcube/flexcube.module';
import { CustomerTriggerSource } from '../flexcube/source/customer-trigger.source';
import { FlexcubeKycSource, normalizeSyncStartDate } from '../flexcube/source/flexcube-kyc-source';
import {
  assertSafeColumnName,
  assertSafeTableName,
  FLEXCUBE_SQL_EXECUTOR,
  IFlexcubeSqlExecutor,
  isReturningExecutor,
} from '../flexcube/staging/flexcube-staging';
import {
  assertSafeStatusCode,
  StagingSubmissionRepository,
} from '../flexcube/staging/staging-submission.repository';
import { KycWorkflow } from '../kyc/kyc.workflow';
import { IKycCaseRepository, KYC_CASE_REPOSITORY } from '../persistence/persistence.interfaces';
import { PersistenceModule } from '../persistence/persistence.module';
import {
  CANONICAL_TO_REIS_TRANSFORMER,
  ICanonicalToReisTransformer,
  IReisOnboardingClient,
  REIS_ONBOARDING_CLIENT,
} from '../reis/reis.interfaces';
import { ReisModule } from '../reis/reis.module';
import { FlexcubeSyncScheduler } from './flexcube-sync.scheduler';
import { TriggerSyncService } from './trigger-sync.service';

export class FlexcubeSyncConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlexcubeSyncConfigError';
  }
}

const CIF_PATTERN = /^[0-9A-Z]{1,36}$/;

/**
 * Every problem of the poller settings at once, naming environment variables only, never values. The identifier
 * rules are the ones the trigger source, the staging repository and the key-person query enforce themselves.
 */
export function triggerSyncConfigProblems(flexcube: AppConfig['flexcube']): string[] {
  const problems: string[] = [];
  const check = (assert: () => unknown) => {
    try {
      assert();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  };
  if (
    flexcube.syncStartDate !== undefined &&
    normalizeSyncStartDate(flexcube.syncStartDate) === undefined
  ) {
    problems.push(
      'FLEXCUBE_SYNC_START_DATE must be an ISO date or timestamp (or empty for no cut-off)',
    );
  }
  if (flexcube.syncCifAllowlist.some((cif) => !CIF_PATTERN.test(cif))) {
    problems.push('FLEXCUBE_SYNC_CIF_ALLOWLIST must list CIFs (comma separated)');
  }
  check(() => assertSafeTableName(flexcube.stagingTable));
  check(() => assertSafeStatusCode(flexcube.stagingStatusInProgress));
  check(() => assertSafeColumnName(flexcube.keypersonTypeColumn));
  return problems;
}

export interface TriggerSyncDeps {
  mapper: IFlexcubeToCanonicalMapper;
  transformer: ICanonicalToReisTransformer;
  cases: IKycCaseRepository;
  reis: IReisOnboardingClient;
  updater: IFlexcubeStatusUpdater;
}

/**
 * The trigger-table poller, or null when FLEXCUBE_POLL_ENABLED is not true. Startup fails on a missing FLEXCUBE
 * database or on any invalid poller setting (all of them listed: triggerSyncConfigProblems).
 */
/** The staging repository needs RETURNING (claim tokens): the Oracle executor has it. */
function returningExecutor(executor: IFlexcubeSqlExecutor) {
  if (!isReturningExecutor(executor)) {
    throw new FlexcubeSyncConfigError('the FLEXCUBE SQL executor does not support RETURNING');
  }
  return executor;
}

export function createTriggerSync(
  executor: IFlexcubeSqlExecutor | null,
  deps: TriggerSyncDeps,
  flexcube: AppConfig['flexcube'],
): TriggerSyncService | null {
  if (!flexcube.pollEnabled) return null;
  if (!executor) {
    throw new FlexcubeSyncConfigError(
      'FLEXCUBE_POLL_ENABLED=true requires the FLEXCUBE database (FLEXCUBE_DB_*)',
    );
  }
  const problems = triggerSyncConfigProblems(flexcube);
  if (problems.length > 0) throw new FlexcubeSyncConfigError(problems.join('; '));
  return new TriggerSyncService(
    new CustomerTriggerSource(
      executor,
      flexcube.stagingTable,
      flexcube.syncStartDate,
      flexcube.stagingStatusInProgress,
    ),
    new FlexcubeKycSource(
      executor,
      flexcube.keypersonTypeColumn,
      flexcube.keypersonIdentity === 'CIF',
    ),
    new StagingSubmissionRepository(
      returningExecutor(executor),
      flexcube.stagingTable,
      flexcube.stagingStatusInProgress,
    ),
    new KycWorkflow(deps.mapper, deps.transformer, deps.cases, deps.reis, deps.updater),
    {
      batchSize: flexcube.pollBatchSize,
      maxAttempts: flexcube.syncMaxAttempts,
      retryDelayMs: flexcube.syncRetryDelayMs,
      recheckDelayMs: flexcube.syncRecheckDelayMs,
      cifAllowlist: new Set(flexcube.syncCifAllowlist),
      scanTimeEnabled: flexcube.scanTimeEnabled,
      revalueMinGapMs: flexcube.syncRevalueMinGapMs,
      revalueLinkedCompanies: flexcube.keypersonIdentity === 'CIF',
    },
  );
}

/** Polls FLEXCUBE's trigger table (FLEXCUBE never calls the integration layer). */
@Module({
  imports: [FlexcubeModule, ReisModule, PersistenceModule],
  providers: [
    {
      provide: FlexcubeSyncScheduler,
      inject: [
        FLEXCUBE_SQL_EXECUTOR,
        FLEXCUBE_TO_CANONICAL_MAPPER,
        CANONICAL_TO_REIS_TRANSFORMER,
        KYC_CASE_REPOSITORY,
        REIS_ONBOARDING_CLIENT,
        FLEXCUBE_STATUS_UPDATER,
        ConfigService,
      ],
      useFactory: (
        executor: IFlexcubeSqlExecutor | null,
        mapper: IFlexcubeToCanonicalMapper,
        transformer: ICanonicalToReisTransformer,
        cases: IKycCaseRepository,
        reis: IReisOnboardingClient,
        updater: IFlexcubeStatusUpdater,
        config: ConfigService,
      ) => {
        const flexcube = config.getOrThrow<AppConfig['flexcube']>('flexcube');
        return new FlexcubeSyncScheduler(
          createTriggerSync(executor, { mapper, transformer, cases, reis, updater }, flexcube),
          flexcube.pollIntervalMs,
        );
      },
    },
  ],
})
export class FlexcubeSyncModule {}
