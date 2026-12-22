import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, FindOptionsWhere, QueryDeepPartialEntity } from 'typeorm';
import { CustomerType } from '../canonical';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../common/kyc-status';
import { truncate } from '../common/truncate';
import { IMMEDIATE_FINAL_STATUS, ReisFinalStatus, ReisOnboardingStatus } from '../reis/reis-status';
import { KycCaseEntity } from './entities/kyc-case.entity';
import {
  CaseError,
  expectedReisCustomerId,
  FinalStatusOutcome,
  FinalStatusResult,
  FlexcubeUpdateResult,
  KycCase,
  NewKycCase,
  OnboardingResult,
} from './kyc-case';
import {
  CustomerNoConflictError,
  DuplicateKycCaseError,
  KycCaseNotFoundError,
} from './persistence.errors';
import { IKycCaseRepository, RETRYABLE_STATUSES } from './persistence.interfaces';

const MAX_ERROR_CODE = 100;
const MAX_ERROR_MESSAGE = 1000;
const MAX_REIS_TEXT = 4000;

const INTERNAL_STATUS_FOR_ONBOARDING: Record<ReisOnboardingStatus, KycRequestStatus> = {
  [ReisOnboardingStatus.CLEAN]: KycRequestStatus.REIS_CLEAN,
  [ReisOnboardingStatus.PENDING]: KycRequestStatus.REIS_PENDING,
  [ReisOnboardingStatus.REJECT]: KycRequestStatus.REIS_REJECTED,
};

function toDomain(e: KycCaseEntity): KycCase {
  return {
    internalId: e.internalId,
    kycRefNo: e.kycRefNo,
    customerNo: e.customerNo,
    reisSystemId: e.reisSystemId,
    reisCustomerId: e.reisCustomerId,
    riskCalculationId: e.riskCalculationId,
    reisId: e.reisId,
    customerType: e.customerType as CustomerType,
    internalRequestStatus: e.internalRequestStatus as KycRequestStatus,
    reisOnboardingStatus: e.reisOnboardingStatus as ReisOnboardingStatus | null,
    finalStatus: e.finalStatus as ReisFinalStatus | null,
    finalStatusAt: e.finalStatusAt,
    finalStatusReceivedCount: e.finalStatusReceivedCount,
    conflictingFinalStatus: e.conflictingFinalStatus as ReisFinalStatus | null,
    reisInstruction: e.reisInstruction,
    reisErrorMessage: e.reisErrorMessage,
    flexcubeUpdateStatus: e.flexcubeUpdateStatus as FlexcubeUpdateStatus,
    flexcubeUpdateErrorCode: e.flexcubeUpdateErrorCode,
    flexcubeUpdateErrorMessage: e.flexcubeUpdateErrorMessage,
    flexcubeUpdatedAt: e.flexcubeUpdatedAt,
    flexcubeUpdateAttemptCount: e.flexcubeUpdateAttemptCount,
    flexcubeLastAttemptAt: e.flexcubeLastAttemptAt,
    seqNo: e.seqNo,
    revisionCount: e.revisionCount,
    retryCount: e.retryCount,
    lastErrorCode: e.lastErrorCode,
    lastErrorMessage: e.lastErrorMessage,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

/**
 * Why a /customerStatus callback must leave this case alone, or null when it may be applied or compared.
 *  - a callback for another REIS customer than the one of the current revision is refused (see
 *    expectedReisCustomerId);
 *  - CLEAN / REJECT were final in the onboarding response: REIS sends no callback for them;
 *  - without a stored decision, only a REIS_PENDING case of a single revision takes one: an uncertain delivery
 *    needs reconciliation (Bank / REIS decision), and with more than one revision sent under the systemId a late
 *    callback of an earlier revision cannot be told from the current one (B5): never guess.
 */
function callbackRefusal(
  current: KycCase,
  reisCustomerId?: number | null,
): FinalStatusOutcome | null {
  const expected = expectedReisCustomerId(current);
  if (reisCustomerId != null && expected !== null && expected !== reisCustomerId) {
    return 'CUSTOMER_ID_MISMATCH';
  }
  if (
    current.internalRequestStatus === KycRequestStatus.REIS_CLEAN ||
    current.internalRequestStatus === KycRequestStatus.REIS_REJECTED
  ) {
    return 'INCONSISTENT_STATE';
  }
  if (current.finalStatus !== null) return null;
  if (current.internalRequestStatus === KycRequestStatus.DELIVERY_UNCERTAIN) {
    return 'RECONCILIATION_REQUIRED';
  }
  if (current.internalRequestStatus !== KycRequestStatus.REIS_PENDING) return 'INCONSISTENT_STATE';
  // A callback applies to the revision waiting for REIS' decision, whatever revisionCount says: a revaluation (R) is
  // sent only once the previous submission is closed (FCUBS agreement 01/12/2026), so at most one revision of a CIF
  // is ever PENDING, and REIS decides on the customer as it holds it now (its latest data).
  return null;
}

/** TypeORM implementation. The ORM never leaves the persistence module. */
@Injectable()
export class TypeOrmKycCaseRepository implements IKycCaseRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private get repo() {
    return this.dataSource.getRepository(KycCaseEntity);
  }

  async create(input: NewKycCase): Promise<KycCase> {
    const reisSystemId = input.reisSystemId ?? input.kycRefNo;
    const existing = await this.repo
      .createQueryBuilder('c')
      .where('c.kycRefNo = :kycRefNo OR c.reisSystemId = :reisSystemId', {
        kycRefNo: input.kycRefNo,
        reisSystemId,
      })
      .getCount();
    if (existing > 0) throw new DuplicateKycCaseError(input.kycRefNo, reisSystemId);

    const entity = this.repo.create({
      internalId: randomUUID(),
      kycRefNo: input.kycRefNo,
      customerNo: input.customerNo ?? null,
      reisSystemId,
      customerType: input.customerType,
      internalRequestStatus: KycRequestStatus.RECEIVED,
      seqNo: input.seqNo ?? 1,
      revisionCount: 1,
      retryCount: 0,
      finalStatusReceivedCount: 0,
      flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
    });
    try {
      await this.repo.insert(entity);
    } catch (err) {
      // Lost a race against a concurrent create: the unique indexes are the final guard.
      if (err instanceof Error && /unique/i.test(err.message)) {
        throw new DuplicateKycCaseError(input.kycRefNo, reisSystemId);
      }
      throw err;
    }
    return this.require(entity.internalId);
  }

  async findByReisCustomerId(reisCustomerId: number): Promise<KycCase | null> {
    const rows = await this.repo
      .createQueryBuilder('c')
      .where('c.reisId = :asText OR c.reisCustomerId = :asNumber', {
        asText: String(reisCustomerId),
        asNumber: reisCustomerId,
      })
      .limit(2)
      .getMany();
    return rows.length === 1 ? toDomain(rows[0]) : null;
  }

  async findByKycRefNo(kycRefNo: string): Promise<KycCase | null> {
    return this.findOne({ kycRefNo });
  }

  async updateInternalStatus(internalId: string, status: KycRequestStatus): Promise<KycCase> {
    return this.update(internalId, {
      internalRequestStatus: status,
      // The revision goes to REIS now: its SEQ_NO is remembered, so an amendment counts it (reopenForAmendment).
      ...(status === KycRequestStatus.SUBMITTED_TO_REIS ? { sentSeqNo: () => 'seq_no' } : {}),
    });
  }

  async recordOnboardingResult(internalId: string, result: OnboardingResult): Promise<KycCase> {
    const changes: Partial<KycCaseEntity> = {
      reisOnboardingStatus: result.reisOnboardingStatus,
      internalRequestStatus: INTERNAL_STATUS_FOR_ONBOARDING[result.reisOnboardingStatus],
      lastErrorCode: null,
      lastErrorMessage: null,
    };
    // Reis (03/11/2026): CLEAN and REJECT are final in the onboarding response - no webhook
    // follows. The decision is stored as the final status at once (received count stays 0:
    // no callback) and the FLEXCUBE update becomes PENDING, exactly as after a callback.
    const immediate = IMMEDIATE_FINAL_STATUS[result.reisOnboardingStatus];
    if (immediate) {
      changes.finalStatus = immediate;
      changes.finalStatusAt = new Date();
      changes.flexcubeUpdateStatus = FlexcubeUpdateStatus.PENDING;
    }
    if (result.reisCustomerId !== undefined) changes.reisCustomerId = result.reisCustomerId;
    if (result.riskCalculationId !== undefined)
      changes.riskCalculationId = result.riskCalculationId;
    if (result.reisId !== undefined) changes.reisId = result.reisId;
    // REIS response text: persisted on purpose (may be sensitive; never logged here).
    if (result.instruction !== undefined) {
      changes.reisInstruction =
        result.instruction === null ? null : truncate(result.instruction, MAX_REIS_TEXT);
    }
    if (result.errorMessage !== undefined) {
      changes.reisErrorMessage =
        result.errorMessage === null ? null : truncate(result.errorMessage, MAX_REIS_TEXT);
    }
    return this.update(internalId, changes);
  }

  async attachCustomerNo(internalId: string, customerNo: string): Promise<KycCase> {
    const current = await this.require(internalId);
    if (current.customerNo === customerNo) return current;
    if (current.customerNo !== null) {
      throw new CustomerNoConflictError(internalId, current.customerNo, customerNo);
    }
    // Conditional update so two concurrent attachers cannot both win with different values.
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({ customerNo })
      .where('internal_id = :internalId AND customer_no IS NULL', { internalId })
      .execute();
    if (!res.affected) {
      const latest = await this.require(internalId);
      if (latest.customerNo === customerNo) return latest;
      throw new CustomerNoConflictError(internalId, latest.customerNo ?? '', customerNo);
    }
    return this.require(internalId);
  }

  async recordValidationFailure(internalId: string, error: CaseError): Promise<KycCase> {
    return this.recordError(internalId, KycRequestStatus.VALIDATION_FAILED, error);
  }

  async recordDeliveryUncertain(internalId: string, error: CaseError): Promise<KycCase> {
    return this.recordError(internalId, KycRequestStatus.DELIVERY_UNCERTAIN, error);
  }

  async reopenForRetry(
    internalId: string,
    customerType: CustomerType,
    statuses: readonly KycRequestStatus[] = RETRYABLE_STATUSES,
  ): Promise<KycCase | null> {
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({
        internalRequestStatus: KycRequestStatus.RECEIVED,
        customerType,
        lastErrorCode: null,
        lastErrorMessage: null,
      })
      .where('internal_id = :internalId AND internal_request_status IN (:...retryable)', {
        internalId,
        retryable: statuses,
      })
      .execute();
    if (!res.affected) return null;
    return this.require(internalId);
  }

  async reopenForAmendment(
    internalId: string,
    seqNo: number,
    customerType: CustomerType,
  ): Promise<KycCase | null> {
    // Only a closed previous submission may be replaced: a final decision exists, or REIS was never
    // reached / refused it permanently. A submission still in progress is never overwritten.
    const res = await this.repo
      .createQueryBuilder()
      .update()
      .set({
        seqNo,
        // Counted unless the previous revision failed validation and never went to REIS (its SEQ_NO was never marked
        // SUBMITTED_TO_REIS): a callback can only come from a revision REIS received (callback binding, B5).
        revisionCount: () =>
          'revision_count + CASE WHEN internal_request_status = :neverSentStatus ' +
          'AND (sent_seq_no IS NULL OR sent_seq_no <> seq_no) THEN 0 ELSE 1 END',
        customerType,
        internalRequestStatus: KycRequestStatus.RECEIVED,
        reisOnboardingStatus: null,
        riskCalculationId: null,
        reisId: null,
        reisInstruction: null,
        reisErrorMessage: null,
        finalStatus: null,
        finalStatusAt: null,
        finalStatusReceivedCount: 0,
        conflictingFinalStatus: null,
        flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
        flexcubeUpdateErrorCode: null,
        flexcubeUpdateErrorMessage: null,
        flexcubeUpdatedAt: null,
        flexcubeUpdateAttemptCount: 0,
        flexcubeLastAttemptAt: null,
        retryCount: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
      })
      .where(
        'internal_id = :internalId AND seq_no < :seqNo AND (final_status IS NOT NULL OR ' +
          'internal_request_status IN (:...closed))',
        {
          internalId,
          seqNo,
          // Retryable statuses count as closed here: an amendment comes only from a revaluation (R), which the poller
          // takes once the previous staging row is final (E after the last attempt, or S).
          closed: [
            KycRequestStatus.VALIDATION_FAILED,
            KycRequestStatus.FAILED_PERMANENT,
            KycRequestStatus.FAILED_RETRYABLE,
            KycRequestStatus.DELIVERY_UNCERTAIN,
          ],
          neverSentStatus: KycRequestStatus.VALIDATION_FAILED,
        },
      )
      .execute();
    if (!res.affected) return null;
    return this.require(internalId);
  }

  async recordRetryableError(internalId: string, error: CaseError): Promise<KycCase> {
    return this.recordError(internalId, KycRequestStatus.FAILED_RETRYABLE, error, {
      retryCount: () => 'retry_count + 1',
    });
  }

  async recordPermanentError(internalId: string, error: CaseError): Promise<KycCase> {
    return this.recordError(internalId, KycRequestStatus.FAILED_PERMANENT, error);
  }

  async applyFinalStatus(
    reisSystemId: string,
    status: ReisFinalStatus,
    reisCustomerId?: number | null,
  ): Promise<FinalStatusResult> {
    // No wrapping transaction: every write below is a single atomic conditional/incremental
    // UPDATE, which stays correct under concurrent callbacks. This is the SQLite-safe design, NOT
    // the final production transaction design: review it when the production database is chosen.
    const manager = this.dataSource.manager;
    const current =
      (await this.findOneIn(manager, { reisSystemId })) ??
      (await this.findByCifWithoutLeadingZeros(manager, reisSystemId));
    if (!current) return { outcome: 'UNKNOWN_CASE', kycCase: null };

    const refused = callbackRefusal(current, reisCustomerId);
    if (refused) return { outcome: refused, kycCase: current };

    if (
      current.finalStatus === null &&
      (await this.storeFirstFinalStatus(manager, current, status, reisCustomerId))
    ) {
      return { outcome: 'APPLIED', kycCase: await this.requireIn(manager, current.internalId) };
    }
    // A final status was stored before, or a concurrent callback just won the race: compare with it.
    return this.compareWithStoredFinalStatus(manager, current.internalId, status);
  }

  async recordFlexcubeUpdateResult(
    internalId: string,
    result: FlexcubeUpdateResult,
  ): Promise<KycCase> {
    const now = new Date();
    const changes =
      result.status === FlexcubeUpdateStatus.APPLIED
        ? {
            flexcubeUpdateStatus: FlexcubeUpdateStatus.APPLIED,
            flexcubeUpdateErrorCode: null,
            flexcubeUpdateErrorMessage: null,
            flexcubeUpdatedAt: now,
          }
        : {
            flexcubeUpdateStatus: FlexcubeUpdateStatus.FAILED,
            flexcubeUpdateErrorCode: truncate(
              result.errorCode ?? 'FLEXCUBE_UPDATE_FAILED',
              MAX_ERROR_CODE,
            ),
            // no message = NULL on every engine (Oracle stores an empty string as NULL anyway)
            flexcubeUpdateErrorMessage: result.errorMessage
              ? truncate(result.errorMessage, MAX_ERROR_MESSAGE)
              : null,
          };
    // Every recorded result is one call of the updater: count it and stamp the attempt.
    return this.update(internalId, {
      ...changes,
      flexcubeUpdateAttemptCount: () => 'flexcube_update_attempt_count + 1',
      flexcubeLastAttemptAt: now,
    });
  }

  // ---- internals -------------------------------------------------------------------------

  /** Failure status with the error (truncated to its column); `extra` adds per-status changes. */
  private recordError(
    internalId: string,
    status: KycRequestStatus,
    error: CaseError,
    extra: QueryDeepPartialEntity<KycCaseEntity> = {},
  ): Promise<KycCase> {
    return this.update(internalId, {
      internalRequestStatus: status,
      lastErrorCode: truncate(error.code, MAX_ERROR_CODE),
      lastErrorMessage: truncate(error.message, MAX_ERROR_MESSAGE),
      ...extra,
    });
  }

  /** Unconditional update of an existing case (KycCaseNotFoundError otherwise); returns the stored case. */
  private async update(
    internalId: string,
    changes: QueryDeepPartialEntity<KycCaseEntity>,
  ): Promise<KycCase> {
    await this.require(internalId);
    await this.repo
      .createQueryBuilder()
      .update()
      .set(changes)
      .where('internal_id = :internalId', { internalId })
      .execute();
    return this.require(internalId);
  }

  /** The first final status of a REIS_PENDING case; false when a concurrent callback stored one first. */
  private async storeFirstFinalStatus(
    manager: EntityManager,
    current: KycCase,
    status: ReisFinalStatus,
    reisCustomerId?: number | null,
  ): Promise<boolean> {
    const res = await manager
      .getRepository(KycCaseEntity)
      .createQueryBuilder()
      .update()
      .set({
        finalStatus: status,
        finalStatusAt: new Date(),
        finalStatusReceivedCount: 1,
        internalRequestStatus: KycRequestStatus.FINALIZED,
        // The REIS decision is stored; the FLEXCUBE update is tracked separately from here on.
        flexcubeUpdateStatus: FlexcubeUpdateStatus.PENDING,
        // Already checked against the current revision's REIS customer: it becomes the stored one.
        ...(reisCustomerId != null ? { reisCustomerId } : {}),
      })
      .where('internal_id = :id AND final_status IS NULL AND internal_request_status = :pending', {
        id: current.internalId,
        pending: KycRequestStatus.REIS_PENDING,
      })
      .execute();
    return Boolean(res.affected);
  }

  /** The same status again counts a duplicate; a different one is flagged, the stored decision is kept. */
  private async compareWithStoredFinalStatus(
    manager: EntityManager,
    internalId: string,
    status: ReisFinalStatus,
  ): Promise<FinalStatusResult> {
    const latest = await this.requireIn(manager, internalId);
    if (latest.finalStatus === null) {
      return {
        outcome:
          latest.internalRequestStatus === KycRequestStatus.DELIVERY_UNCERTAIN
            ? 'RECONCILIATION_REQUIRED'
            : 'INCONSISTENT_STATE',
        kycCase: latest,
      };
    }
    const duplicate = latest.finalStatus === status;
    await manager
      .getRepository(KycCaseEntity)
      .createQueryBuilder()
      .update()
      .set(
        duplicate
          ? { finalStatusReceivedCount: () => 'final_status_received_count + 1' }
          : { conflictingFinalStatus: status },
      )
      .where('internal_id = :id', { id: latest.internalId })
      .execute();
    return {
      outcome: duplicate ? 'DUPLICATE' : 'CONFLICT',
      kycCase: await this.requireIn(manager, latest.internalId),
    };
  }

  private async findOne(where: FindOptionsWhere<KycCaseEntity>): Promise<KycCase | null> {
    return this.findOneIn(this.dataSource.manager, where);
  }

  /** A numeric systemId may arrive without the CIF's leading zeros: exactly one case must match. */
  private async findByCifWithoutLeadingZeros(
    manager: EntityManager,
    systemId: string,
  ): Promise<KycCase | null> {
    if (!/^\d+$/.test(systemId)) return null;
    const rows = await manager
      .getRepository(KycCaseEntity)
      .createQueryBuilder('c')
      .where("ltrim(c.reisSystemId, '0') = ltrim(:systemId, '0')", { systemId })
      .limit(2)
      .getMany();
    return rows.length === 1 ? toDomain(rows[0]) : null;
  }

  private async findOneIn(
    manager: EntityManager,
    where: FindOptionsWhere<KycCaseEntity>,
  ): Promise<KycCase | null> {
    const entity = await manager.getRepository(KycCaseEntity).findOne({ where });
    return entity ? toDomain(entity) : null;
  }

  private async require(internalId: string): Promise<KycCase> {
    return this.requireIn(this.dataSource.manager, internalId);
  }

  private async requireIn(manager: EntityManager, internalId: string): Promise<KycCase> {
    const found = await this.findOneIn(manager, { internalId });
    if (!found) throw new KycCaseNotFoundError(internalId);
    return found;
  }
}
