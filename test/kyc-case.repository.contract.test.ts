import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DataSource } from 'typeorm';
import './support/logs';
import { CustomerType } from '../src/canonical';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../src/common/kyc-status';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { KycCase, NewKycCase } from '../src/persistence/kyc-case';
import {
  CustomerNoConflictError,
  DuplicateKycCaseError,
  KycCaseNotFoundError,
} from '../src/persistence/persistence.errors';
import { IKycCaseRepository, RETRYABLE_STATUSES } from '../src/persistence/persistence.interfaces';
import { TypeOrmKycCaseRepository } from '../src/persistence/typeorm-kyc-case.repository';
import { ReisFinalStatus, ReisOnboardingStatus } from '../src/reis/reis-status';
import { CIF, KYC_REF } from './support/builders';
import { InMemoryKycCaseRepository } from './support/in-memory-kyc-cases';
import { openOracleTestDataSource, oracleTestSettings } from './support/oracle-test-db';
import { setColumnDialect } from '../src/persistence/column-types';

/**
 * The same cases against the real TypeORM repository (in-memory SQLite, the application's migrations) and
 * against Oracle when KYC_TEST_ORACLE_* is set (see test/support/oracle-test-db.ts), and against the in-memory
 * fake the workflow / webhook tests use: the fake must behave like the real thing.
 */
const implementations: {
  name: string;
  open(): Promise<{ repo: IKycCaseRepository; close(): Promise<void> }>;
}[] = [
  {
    name: 'TypeOrmKycCaseRepository (in-memory SQLite, migrations)',
    async open() {
      setColumnDialect('sqlite');
      const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: ENTITIES,
        migrations: MIGRATIONS,
        synchronize: false,
        migrationsRun: false,
        logging: false,
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      return { repo: new TypeOrmKycCaseRepository(dataSource), close: () => dataSource.destroy() };
    },
  },
  ...(oracleTestSettings
    ? [
        {
          name: 'TypeOrmKycCaseRepository (Oracle, migrations)',
          async open() {
            const dataSource = await openOracleTestDataSource();
            return {
              repo: new TypeOrmKycCaseRepository(dataSource),
              close: () => dataSource.destroy(),
            };
          },
        },
      ]
    : []),
  {
    name: 'InMemoryKycCaseRepository (test fake)',
    async open() {
      return { repo: new InMemoryKycCaseRepository(), close: async () => undefined };
    },
  },
];

const S = KycRequestStatus;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

/** The fields a test compares (ids and timestamps are checked separately). */
const view = (c: KycCase | null) =>
  c && {
    kycRefNo: c.kycRefNo,
    customerNo: c.customerNo,
    reisSystemId: c.reisSystemId,
    reisCustomerId: c.reisCustomerId,
    riskCalculationId: c.riskCalculationId,
    reisId: c.reisId,
    customerType: c.customerType,
    internalRequestStatus: c.internalRequestStatus,
    reisOnboardingStatus: c.reisOnboardingStatus,
    finalStatus: c.finalStatus,
    finalStatusReceivedCount: c.finalStatusReceivedCount,
    conflictingFinalStatus: c.conflictingFinalStatus,
    reisInstruction: c.reisInstruction,
    reisErrorMessage: c.reisErrorMessage,
    flexcubeUpdateStatus: c.flexcubeUpdateStatus,
    flexcubeUpdateErrorCode: c.flexcubeUpdateErrorCode,
    flexcubeUpdateErrorMessage: c.flexcubeUpdateErrorMessage,
    flexcubeUpdateAttemptCount: c.flexcubeUpdateAttemptCount,
    seqNo: c.seqNo,
    revisionCount: c.revisionCount,
    retryCount: c.retryCount,
    lastErrorCode: c.lastErrorCode,
    lastErrorMessage: c.lastErrorMessage,
  };

const fresh = (over: Partial<ReturnType<typeof view>> = {}) => ({
  kycRefNo: KYC_REF,
  customerNo: CIF,
  reisSystemId: CIF,
  reisCustomerId: null,
  riskCalculationId: null,
  reisId: null,
  customerType: CustomerType.INDIVIDUAL,
  internalRequestStatus: S.RECEIVED,
  reisOnboardingStatus: null,
  finalStatus: null,
  finalStatusReceivedCount: 0,
  conflictingFinalStatus: null,
  reisInstruction: null,
  reisErrorMessage: null,
  flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
  flexcubeUpdateErrorCode: null,
  flexcubeUpdateErrorMessage: null,
  flexcubeUpdateAttemptCount: 0,
  seqNo: 1,
  revisionCount: 1,
  retryCount: 0,
  lastErrorCode: null,
  lastErrorMessage: null,
  ...over,
});

for (const impl of implementations) {
  describe(`IKycCaseRepository contract: ${impl.name}`, () => {
    let repo: IKycCaseRepository;
    let close: () => Promise<void>;
    beforeEach(async () => {
      ({ repo, close } = await impl.open());
    });
    afterEach(() => close());

    const create = (over: Partial<NewKycCase> = {}) =>
      repo.create({
        kycRefNo: KYC_REF,
        customerType: CustomerType.INDIVIDUAL,
        customerNo: CIF,
        reisSystemId: CIF,
        ...over,
      });
    const err = { code: 'SOME_CODE', message: 'Some message' };
    /** A case REIS answered PENDING. */
    const pendingCase = async (over: Partial<NewKycCase> = {}) => {
      const c = await create(over);
      return repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        reisId: '247',
      });
    };

    it('create: RECEIVED with defaults; systemId defaults to the KYC reference', async () => {
      const c = await repo.create({ kycRefNo: 'KYC-T-0100', customerType: CustomerType.CORPORATE });
      assert.match(c.internalId, UUID);
      assert.ok(c.createdAt instanceof Date && c.updatedAt instanceof Date);
      assert.deepEqual(
        view(c),
        fresh({
          kycRefNo: 'KYC-T-0100',
          reisSystemId: 'KYC-T-0100',
          customerNo: null,
          customerType: CustomerType.CORPORATE,
        }),
      );
      const explicit = await create({ seqNo: 4 });
      assert.deepEqual(view(explicit), fresh({ seqNo: 4 }));
      assert.deepEqual(await repo.findByKycRefNo(KYC_REF), explicit);
      assert.equal(await repo.findByKycRefNo('nothing'), null);
    });

    it('create: refuses a second case for the KYC reference or the systemId', async () => {
      await create();
      await assert.rejects(create({ reisSystemId: '00000001' }), DuplicateKycCaseError);
      await assert.rejects(create({ kycRefNo: 'KYC-T-0101' }), DuplicateKycCaseError);
    });

    it('findByReisCustomerId: the single case with that REIS id (reis_id or reis_customer_id)', async () => {
      const a = await pendingCase();
      assert.equal((await repo.findByReisCustomerId(247))?.internalId, a.internalId);
      assert.equal(await repo.findByReisCustomerId(248), null);

      await pendingCase({ kycRefNo: 'KYC-T-0102', reisSystemId: '00000002' });
      assert.equal(await repo.findByReisCustomerId(247), null);

      const c = await create({ kycRefNo: 'KYC-T-0103', reisSystemId: '00000003' });
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        reisCustomerId: 300,
      });
      assert.equal((await repo.findByReisCustomerId(300))?.internalId, c.internalId);
    });

    it('recordOnboardingResult: CLEAN / REJECT are final at once, PENDING waits for the callback', async () => {
      const clean = await create();
      await repo.recordValidationFailure(clean.internalId, err);
      const c = await repo.recordOnboardingResult(clean.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
        riskCalculationId: '9001',
        reisId: '247',
        instruction: 'i'.repeat(4100),
        errorMessage: null,
      });
      assert.ok(c.finalStatusAt instanceof Date);
      assert.deepEqual(
        view(c),
        fresh({
          internalRequestStatus: S.REIS_CLEAN,
          reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
          finalStatus: ReisFinalStatus.CUSTOMER,
          flexcubeUpdateStatus: FlexcubeUpdateStatus.PENDING,
          riskCalculationId: '9001',
          reisId: '247',
          reisInstruction: 'i'.repeat(4000),
        }),
      );

      const rejected = await create({ kycRefNo: 'KYC-T-0104', reisSystemId: '00000004' });
      const r = await repo.recordOnboardingResult(rejected.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.REJECT,
        errorMessage: 'listed',
      });
      assert.equal(r.internalRequestStatus, S.REIS_REJECTED);
      assert.equal(r.finalStatus, ReisFinalStatus.BLOCKED);
      assert.equal(r.reisErrorMessage, 'listed');
      assert.equal(r.flexcubeUpdateStatus, FlexcubeUpdateStatus.PENDING);

      const p = await pendingCase({ kycRefNo: 'KYC-T-0105', reisSystemId: '00000005' });
      assert.equal(p.internalRequestStatus, S.REIS_PENDING);
      assert.equal(p.finalStatus, null);
      assert.equal(p.finalStatusAt, null);
      assert.equal(p.flexcubeUpdateStatus, FlexcubeUpdateStatus.NOT_ATTEMPTED);
    });

    it('attachCustomerNo: once; the same value again is fine, another one conflicts', async () => {
      const c = await create({ customerNo: null });
      assert.equal((await repo.attachCustomerNo(c.internalId, '00012345')).customerNo, '00012345');
      assert.equal((await repo.attachCustomerNo(c.internalId, '00012345')).customerNo, '00012345');
      await assert.rejects(
        repo.attachCustomerNo(c.internalId, '00099999'),
        CustomerNoConflictError,
      );
    });

    it('error recording: status, bounded error text, retry count only for retryable errors', async () => {
      const c = await create();
      const long = { code: 'C'.repeat(150), message: 'm'.repeat(1200) };
      let x = await repo.recordValidationFailure(c.internalId, long);
      assert.equal(x.internalRequestStatus, S.VALIDATION_FAILED);
      assert.equal(x.lastErrorCode, 'C'.repeat(100));
      assert.equal(x.lastErrorMessage, 'm'.repeat(1000));
      await repo.recordRetryableError(c.internalId, err);
      x = await repo.recordRetryableError(c.internalId, err);
      assert.deepEqual(
        [x.internalRequestStatus, x.retryCount, x.lastErrorCode],
        [S.FAILED_RETRYABLE, 2, 'SOME_CODE'],
      );
      x = await repo.recordDeliveryUncertain(c.internalId, err);
      assert.deepEqual([x.internalRequestStatus, x.retryCount], [S.DELIVERY_UNCERTAIN, 2]);
      x = await repo.recordPermanentError(c.internalId, err);
      assert.deepEqual([x.internalRequestStatus, x.retryCount], [S.FAILED_PERMANENT, 2]);
      x = await repo.updateInternalStatus(c.internalId, S.SUBMITTED_TO_REIS);
      assert.equal(x.internalRequestStatus, S.SUBMITTED_TO_REIS);
    });

    it('reopenForRetry: only from the given statuses (default RETRYABLE_STATUSES), error cleared', async () => {
      const c = await create();
      const reach: Record<string, () => Promise<unknown>> = {
        [S.RECEIVED]: async () => undefined,
        [S.SUBMITTED_TO_REIS]: () => repo.updateInternalStatus(c.internalId, S.SUBMITTED_TO_REIS),
        [S.VALIDATION_FAILED]: () => repo.recordValidationFailure(c.internalId, err),
        [S.FAILED_RETRYABLE]: () => repo.recordRetryableError(c.internalId, err),
        [S.DELIVERY_UNCERTAIN]: () => repo.recordDeliveryUncertain(c.internalId, err),
      };
      for (const status of RETRYABLE_STATUSES) {
        await reach[status]();
        const reopened = await repo.reopenForRetry(c.internalId, CustomerType.CORPORATE);
        assert.equal(reopened?.internalRequestStatus, S.RECEIVED, status);
        assert.equal(reopened?.customerType, CustomerType.CORPORATE);
        assert.equal(reopened?.lastErrorCode, null);
      }

      await repo.recordPermanentError(c.internalId, err);
      assert.equal(await repo.reopenForRetry(c.internalId, CustomerType.INDIVIDUAL), null);
      assert.equal((await repo.findByKycRefNo(KYC_REF))?.internalRequestStatus, S.FAILED_PERMANENT);
      assert.equal(
        (await repo.reopenForRetry(c.internalId, CustomerType.INDIVIDUAL, [S.FAILED_PERMANENT]))
          ?.internalRequestStatus,
        S.RECEIVED,
      );
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
      });
      assert.equal(
        await repo.reopenForRetry(c.internalId, CustomerType.INDIVIDUAL, [
          ...RETRYABLE_STATUSES,
          S.FAILED_PERMANENT,
        ]),
        null,
      );
      assert.equal(await repo.reopenForRetry(UNKNOWN_ID, CustomerType.INDIVIDUAL), null);
    });

    it('reopenForAmendment: a closed revision with a higher SEQ_NO starts again; anything else is null', async () => {
      const c = await create();
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
        riskCalculationId: '9001',
        reisId: '247',
        instruction: 'x',
      });
      await repo.recordFlexcubeUpdateResult(c.internalId, { status: FlexcubeUpdateStatus.APPLIED });
      await repo.recordRetryableError(c.internalId, err);

      assert.equal(await repo.reopenForAmendment(c.internalId, 1, CustomerType.INDIVIDUAL), null);
      const amended = await repo.reopenForAmendment(c.internalId, 3, CustomerType.CORPORATE);
      assert.ok(amended);
      assert.equal(amended.finalStatusAt, null);
      assert.equal(amended.flexcubeUpdatedAt, null);
      assert.equal(amended.flexcubeLastAttemptAt, null);
      assert.deepEqual(
        view(amended),
        fresh({ seqNo: 3, revisionCount: 2, customerType: CustomerType.CORPORATE }),
      );
      assert.equal(await repo.reopenForAmendment(c.internalId, 3, CustomerType.INDIVIDUAL), null);

      // waiting for REIS' decision: not replaced
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
      });
      assert.equal(await repo.reopenForAmendment(c.internalId, 9, CustomerType.INDIVIDUAL), null);
      // closed without a decision: replaced; a revision that failed validation never reached REIS and is not counted
      await repo.recordValidationFailure(c.internalId, err);
      assert.equal(
        (await repo.reopenForAmendment(c.internalId, 4, CustomerType.INDIVIDUAL))?.revisionCount,
        2,
      );
      // REIS refused the data (it did receive it): counted
      await repo.recordPermanentError(c.internalId, err);
      assert.equal(
        (await repo.reopenForAmendment(c.internalId, 5, CustomerType.INDIVIDUAL))?.revisionCount,
        3,
      );
      // attempts given up (the poller sends a revaluation only once the staging row is final): replaced, counted
      await repo.recordRetryableError(c.internalId, err);
      assert.equal(
        (await repo.reopenForAmendment(c.internalId, 6, CustomerType.INDIVIDUAL))?.revisionCount,
        4,
      );
      await repo.recordDeliveryUncertain(c.internalId, err);
      assert.equal(
        (await repo.reopenForAmendment(c.internalId, 7, CustomerType.INDIVIDUAL))?.revisionCount,
        5,
      );
    });

    it('reopenForAmendment: a revision that went to REIS is counted even when its retry failed validation', async () => {
      const c = await create();
      await repo.updateInternalStatus(c.internalId, S.SUBMITTED_TO_REIS); // sent: SEQ_NO 1 reached REIS
      await repo.recordDeliveryUncertain(c.internalId, err);
      await repo.reopenForRetry(c.internalId, CustomerType.INDIVIDUAL);
      await repo.recordValidationFailure(c.internalId, err); // the retry's data was invalid

      const amended = await repo.reopenForAmendment(c.internalId, 2, CustomerType.INDIVIDUAL);
      assert.equal(amended?.revisionCount, 2);
      assert.equal(amended?.internalRequestStatus, S.RECEIVED);
    });

    it('applyFinalStatus: APPLIED once, then DUPLICATE (counted) or CONFLICT (original kept)', async () => {
      const c = await pendingCase();

      const applied = await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 247);
      assert.equal(applied.outcome, 'APPLIED');
      assert.ok(applied.kycCase?.finalStatusAt instanceof Date);
      assert.deepEqual(
        view(applied.kycCase),
        fresh({
          internalRequestStatus: S.FINALIZED,
          reisOnboardingStatus: ReisOnboardingStatus.PENDING,
          reisId: '247',
          reisCustomerId: 247,
          finalStatus: ReisFinalStatus.CUSTOMER,
          finalStatusReceivedCount: 1,
          flexcubeUpdateStatus: FlexcubeUpdateStatus.PENDING,
        }),
      );

      const again = await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, null);
      assert.equal(again.outcome, 'DUPLICATE');
      assert.equal(again.kycCase?.finalStatusReceivedCount, 2);

      const other = await repo.applyFinalStatus(CIF, ReisFinalStatus.BLOCKED);
      assert.equal(other.outcome, 'CONFLICT');
      assert.equal(other.kycCase?.finalStatus, ReisFinalStatus.CUSTOMER);
      assert.equal(other.kycCase?.conflictingFinalStatus, ReisFinalStatus.BLOCKED);
      assert.equal(other.kycCase?.finalStatusReceivedCount, 2);

      const mismatch = await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 248);
      assert.equal(mismatch.outcome, 'CUSTOMER_ID_MISMATCH');
      assert.equal(mismatch.kycCase?.internalId, c.internalId);
      assert.equal(mismatch.kycCase?.finalStatusReceivedCount, 2);
    });

    it('applyFinalStatus: nothing is applied outside REIS_PENDING', async () => {
      assert.deepEqual(await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER), {
        outcome: 'UNKNOWN_CASE',
        kycCase: null,
      });

      const c = await create();
      const outcome = async () =>
        (await repo.applyFinalStatus(CIF, ReisFinalStatus.BLOCKED)).outcome;
      assert.equal(await outcome(), 'INCONSISTENT_STATE'); // RECEIVED
      await repo.recordPermanentError(c.internalId, err);
      assert.equal(await outcome(), 'INCONSISTENT_STATE');
      await repo.recordDeliveryUncertain(c.internalId, err);
      assert.equal(await outcome(), 'RECONCILIATION_REQUIRED');
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
      });
      assert.equal(await outcome(), 'INCONSISTENT_STATE'); // final at once, a callback is unexpected
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.REJECT,
      });
      assert.equal(await outcome(), 'INCONSISTENT_STATE');
      const after = await repo.findByKycRefNo(KYC_REF);
      assert.equal(after?.finalStatus, ReisFinalStatus.BLOCKED);
      assert.equal(after?.conflictingFinalStatus, null);
    });

    it('applyFinalStatus: a PENDING revaluation (later revision) gets the decision (one revision waits at a time)', async () => {
      const c = await create();
      // the first revision reached REIS (refused): the later one is a second revision
      await repo.recordPermanentError(c.internalId, err);
      await repo.reopenForAmendment(c.internalId, 2, CustomerType.INDIVIDUAL);
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
      });

      const result = await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER);
      assert.equal(result.outcome, 'APPLIED');
      assert.equal(result.kycCase?.revisionCount, 2);
      assert.equal(result.kycCase?.seqNo, 2);
      assert.equal(result.kycCase?.finalStatus, ReisFinalStatus.CUSTOMER);
    });

    it('applyFinalStatus: a stored REIS customer id must match; a missing one is filled in', async () => {
      const c = await create();
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        reisCustomerId: 247,
      });
      assert.equal(
        (await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 248)).outcome,
        'CUSTOMER_ID_MISMATCH',
      );
      assert.equal((await repo.findByKycRefNo(KYC_REF))?.finalStatus, null);
      assert.equal(
        (await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 247)).outcome,
        'APPLIED',
      );
    });

    it('applyFinalStatus: a resubmission REIS answers under a new customer id takes the callback for that id', async () => {
      // UAT1 14/12/2026: 99905863 BLOCKED as REIS customer 286, resubmitted (R) and answered as 302
      const c = await create();
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        reisId: '286',
      });
      assert.equal(
        (await repo.applyFinalStatus(CIF, ReisFinalStatus.BLOCKED, 286)).outcome,
        'APPLIED',
      );
      await repo.reopenForAmendment(c.internalId, 2, CustomerType.INDIVIDUAL);
      await repo.recordOnboardingResult(c.internalId, {
        reisOnboardingStatus: ReisOnboardingStatus.PENDING,
        reisId: '302',
      });

      assert.equal(
        (await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 286)).outcome,
        'CUSTOMER_ID_MISMATCH',
      );
      const applied = await repo.applyFinalStatus(CIF, ReisFinalStatus.CUSTOMER, 302);
      assert.equal(applied.outcome, 'APPLIED');
      assert.equal(applied.kycCase?.finalStatus, ReisFinalStatus.CUSTOMER);
      assert.equal(applied.kycCase?.reisCustomerId, 302);
      assert.equal((await repo.findByReisCustomerId(302))?.internalId, c.internalId);
    });

    it('applyFinalStatus: a numeric systemId without leading zeros finds exactly one case', async () => {
      const c = await pendingCase();
      assert.equal(
        (await repo.applyFinalStatus('12345', ReisFinalStatus.CUSTOMER)).kycCase?.internalId,
        c.internalId,
      );

      await pendingCase({ kycRefNo: 'KYC-T-0110', reisSystemId: '012345' });
      assert.equal(
        (await repo.applyFinalStatus('12345', ReisFinalStatus.CUSTOMER)).outcome,
        'UNKNOWN_CASE',
      );
      assert.equal(
        (await repo.applyFinalStatus('012345', ReisFinalStatus.CUSTOMER)).outcome,
        'APPLIED',
      );
      assert.equal(
        (await repo.applyFinalStatus('A12345', ReisFinalStatus.CUSTOMER)).outcome,
        'UNKNOWN_CASE',
      );
    });

    it('recordFlexcubeUpdateResult: every call is one counted attempt; APPLIED clears the error', async () => {
      const c = await create();
      let x = await repo.recordFlexcubeUpdateResult(c.internalId, {
        status: FlexcubeUpdateStatus.FAILED,
        errorCode: 'FLEXCUBE_UPDATE_FAILED',
        errorMessage: 'FLEXCUBE status update failed (Error)',
      });
      assert.deepEqual(
        [
          x.flexcubeUpdateStatus,
          x.flexcubeUpdateErrorCode,
          x.flexcubeUpdateErrorMessage,
          x.flexcubeUpdateAttemptCount,
        ],
        [
          FlexcubeUpdateStatus.FAILED,
          'FLEXCUBE_UPDATE_FAILED',
          'FLEXCUBE status update failed (Error)',
          1,
        ],
      );
      assert.ok(x.flexcubeLastAttemptAt instanceof Date);
      assert.equal(x.flexcubeUpdatedAt, null);
      x = await repo.recordFlexcubeUpdateResult(c.internalId, {
        status: FlexcubeUpdateStatus.FAILED,
      });
      assert.deepEqual(
        [x.flexcubeUpdateErrorCode, x.flexcubeUpdateErrorMessage],
        ['FLEXCUBE_UPDATE_FAILED', null],
      );
      x = await repo.recordFlexcubeUpdateResult(c.internalId, {
        status: FlexcubeUpdateStatus.APPLIED,
      });
      assert.deepEqual(
        [
          x.flexcubeUpdateStatus,
          x.flexcubeUpdateErrorCode,
          x.flexcubeUpdateErrorMessage,
          x.flexcubeUpdateAttemptCount,
        ],
        [FlexcubeUpdateStatus.APPLIED, null, null, 3],
      );
      assert.ok(x.flexcubeUpdatedAt instanceof Date);
    });

    it('updates of an unknown case throw KycCaseNotFoundError', async () => {
      for (const update of [
        () => repo.updateInternalStatus(UNKNOWN_ID, S.RECEIVED),
        () =>
          repo.recordOnboardingResult(UNKNOWN_ID, {
            reisOnboardingStatus: ReisOnboardingStatus.CLEAN,
          }),
        () => repo.attachCustomerNo(UNKNOWN_ID, CIF),
        () => repo.recordValidationFailure(UNKNOWN_ID, err),
        () => repo.recordRetryableError(UNKNOWN_ID, err),
        () => repo.recordPermanentError(UNKNOWN_ID, err),
        () => repo.recordDeliveryUncertain(UNKNOWN_ID, err),
        () => repo.recordFlexcubeUpdateResult(UNKNOWN_ID, { status: FlexcubeUpdateStatus.APPLIED }),
      ]) {
        await assert.rejects(update(), KycCaseNotFoundError);
      }
    });
  });
}
