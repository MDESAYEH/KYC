import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { loadConfiguration } from '../src/config/configuration';
import { MockFlexcubeStatusUpdater } from '../src/flexcube/mock-flexcube-status-updater';
import {
  CustomerTriggerSource,
  TRIGGER_ERROR,
  TRIGGER_PICKED,
  TRIGGER_READY,
} from '../src/flexcube/source/customer-trigger.source';
import {
  RECHECK_MARKERS,
  REFUSED_AGAIN_MARKER,
  REJECTED_MARKER,
  VALIDATION_MARKER,
} from '../src/flexcube/staging/staging-response-markers';
import {
  FlexcubeKycSource,
  KycDetailsNotFoundError,
} from '../src/flexcube/source/flexcube-kyc-source';
import { OWN_MSGID_PATTERN, StagingFinalStatus } from '../src/flexcube/staging/flexcube-staging';
import {
  createFlexcubeSqlExecutor,
  createFlexcubeStatusUpdater,
  FlexcubeDbConfigError,
} from '../src/flexcube/staging/flexcube-status-updater.factory';
import { ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import {
  StagingFlexcubeStatusUpdater,
  StagingRevisionRequiredError,
  StagingRowNotUpdatedError,
} from '../src/flexcube/staging/staging-flexcube-status-updater';
import {
  StagingProcessStatus,
  StagingSubmissionRepository,
} from '../src/flexcube/staging/staging-submission.repository';
import { ReisFinalStatus } from '../src/reis/reis-status';
import { collectSqlCatalog } from '../src/tools/sql-catalog';
import { oraError, work } from './support/builders';
import { RecordingSqlExecutor } from './support/fakes';

const TABLE = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';
const KEY = { kycRefNo: 'KYC-T-0001', seqNo: 2 };
const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();

describe('RESPONSE markers and status words (the UAT1 staging table already holds them)', () => {
  it('keeps the exact marker text the recheck SQL looks for', () => {
    assert.equal(VALIDATION_MARKER, '"stage":"VALIDATION"');
    assert.equal(REJECTED_MARKER, '"error":"REIS_ONBOARDING_HTTP_ERROR"');
    assert.equal(REFUSED_AGAIN_MARKER, '"duplicate":"PREVIOUS_ATTEMPT_FAILED"');
    assert.deepEqual(RECHECK_MARKERS, [VALIDATION_MARKER, REJECTED_MARKER, REFUSED_AGAIN_MARKER]);
    // what the poller writes contains them
    assert.ok(JSON.stringify({ error: 'X', stage: 'VALIDATION' }).includes(VALIDATION_MARKER));
    assert.ok(
      JSON.stringify({
        error: 'REIS_ONBOARDING_HTTP_ERROR',
        stage: 'REIS_ONBOARDING',
        detail: 'd',
      }).includes(REJECTED_MARKER),
    );
  });

  it('keeps the agreed trigger, process and final status words', () => {
    assert.deepEqual([TRIGGER_READY, TRIGGER_PICKED, TRIGGER_ERROR], ['U', 'P', 'E']);
    assert.deepEqual(
      [
        StagingProcessStatus.NEW,
        StagingProcessStatus.IN_PROGRESS,
        StagingProcessStatus.SUCCESS,
        StagingProcessStatus.ERROR,
      ],
      ['N', 'W', 'S', 'E'],
    );
    assert.deepEqual(StagingFinalStatus, {
      CLEAN: 'CLEAN',
      PENDING: 'PENDING',
      BLOCKED: 'BLOCKED',
    });
  });
});

/** The ownership condition of every write of a claimed row. */
const OWN =
  "PROCESS_STATUS = :claimedStatus AND REQ_DATE = TO_DATE(:claimedAt, 'YYYY-MM-DD HH24:MI:SS')";

describe('StagingSubmissionRepository SQL (binds checked like OracleSqlExecutor does)', () => {
  let db: RecordingSqlExecutor;
  let repo: StagingSubmissionRepository;
  beforeEach(() => {
    db = new RecordingSqlExecutor();
    repo = new StagingSubmissionRepository(db, TABLE);
  });

  it('insertNew: N with RETRY_COUNT 0 and our MSGID; false on ORA-00001, other errors thrown', async () => {
    assert.equal(await repo.insertNew(KEY, 'msg-1'), true);
    assert.equal(
      flat(db.last.sql),
      `INSERT INTO ${TABLE} (KYC_REF_NO, SEQ_NO, MSGID, PROCESS_STATUS, RETRY_COUNT) VALUES (:kycRefNo, :seqNo, :msgId, :initialStatus, 0)`,
    );
    assert.deepEqual(db.last.binds, { ...KEY, msgId: 'msg-1', initialStatus: 'N' });

    db.failWith = oraError('ORA-00001');
    assert.equal(await repo.insertNew(KEY, 'msg-1'), false);
    db.failWith = oraError('ORA-00942');
    await assert.rejects(repo.insertNew(KEY, 'msg-1'), /ORA-00942/);
  });

  it('claim: one UPDATE that returns its token; only when REQ_DATE is empty or older; null when not moved', async () => {
    db.returning = { claimedAt: ['2026-12-22 10:15:00'] };
    assert.deepEqual(await repo.claim(KEY), { key: KEY, at: '2026-12-22 10:15:00' });
    assert.equal(db.statements.length, 1, 'no read after the write');
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, REQ_DATE = SYSDATE WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        `AND PROCESS_STATUS = :sourceStatus AND (REQ_DATE IS NULL OR REQ_DATE < SYSDATE) ` +
        `RETURNING TO_CHAR(REQ_DATE, 'YYYY-MM-DD HH24:MI:SS') INTO :claimedAt`,
    );
    assert.deepEqual(db.last.binds, { ...KEY, targetStatus: 'W', sourceStatus: 'N' });

    for (const [rowsAffected, tokens] of [
      [0, []],
      [1, []],
      [1, ['a', 'b']],
      [1, [null]],
      [2, ['a', 'b']],
    ] as [number, (string | null)[]][]) {
      db.rowsAffected = rowsAffected;
      db.returning = { claimedAt: tokens };
      assert.equal(await repo.claim(KEY), null, JSON.stringify([rowsAffected, tokens]));
    }
  });

  it('release / unclaimFailed: W -> N / E by the holder of the claim; release keeps REQ_DATE', async () => {
    const claim = { key: KEY, at: '2026-12-22 10:15:00' };
    const moves: [() => Promise<boolean>, string, string][] = [
      [() => repo.release(claim), 'N', ''],
      [() => repo.unclaimFailed(claim), 'E', ', RES_DATE = SYSDATE'],
    ];
    for (const [move, target, extra] of moves) {
      db.rowsAffected = 1;
      assert.equal(await move(), true);
      assert.equal(
        flat(db.last.sql),
        `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus${extra} WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${OWN}`,
      );
      assert.deepEqual(db.last.binds, {
        ...KEY,
        targetStatus: target,
        claimedStatus: 'W',
        claimedAt: claim.at,
      });
      assert.doesNotMatch(db.last.sql, /REQ_DATE = NULL/);
      db.rowsAffected = 0;
      assert.equal(await move(), false, 'the claim was lost: nothing changes');
    }
  });

  it('every write of a claimed row needs a token: none, or an empty one, is refused before the database', async () => {
    for (const bad of [undefined, null, { key: KEY }, { key: KEY, at: '' }] as never[]) {
      const before = db.statements.length;
      await assert.rejects(repo.release(bad), /without a claim token/);
      await assert.rejects(repo.fail(bad, {}), /without a claim token/);
      await assert.rejects(repo.scheduleRetry(bad, { response: {} }), /without a claim token/);
      await assert.rejects(
        repo.complete(bad, { status: StagingProcessStatus.SUCCESS }),
        /without a claim token/,
      );
      await assert.rejects(repo.unclaimFailed(bad), /without a claim token/);
      assert.equal(db.statements.length, before);
    }
  });

  it('uses the configured in-progress letter', async () => {
    const custom = new StagingSubmissionRepository(db, TABLE, 'X');
    await custom.claim(KEY);
    assert.equal(db.last.binds.targetStatus, 'X');
    await custom.release({ key: KEY, at: '2026-12-22 10:15:00' });
    assert.equal(db.last.binds.claimedStatus, 'X');
    await custom.recoverStale(5);
    assert.equal(db.last.binds.sourceStatus, 'X');
  });

  it('reclaimFailed: E (or N, a handed-back recheck claim) -> W only with one of the markers, RETRY_COUNT back to 0', async () => {
    db.returning = { claimedAt: ['2026-12-22 10:16:00'] };
    assert.deepEqual(await repo.reclaimFailed(KEY), { key: KEY, at: '2026-12-22 10:16:00' });
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, REQ_DATE = SYSDATE, RETRY_COUNT = 0 ` +
        'WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS IN (:sourceStatus, :recoveredStatus) ' +
        'AND (INSTR(RESPONSE, :validationMarker) > 0 OR INSTR(RESPONSE, :rejectedMarker) > 0 ' +
        'OR INSTR(RESPONSE, :refusedAgainMarker) > 0) AND (REQ_DATE IS NULL OR REQ_DATE < SYSDATE) ' +
        "RETURNING TO_CHAR(REQ_DATE, 'YYYY-MM-DD HH24:MI:SS') INTO :claimedAt",
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      targetStatus: 'W',
      sourceStatus: 'E',
      recoveredStatus: 'N',
      validationMarker: '"stage":"VALIDATION"',
      rejectedMarker: '"error":"REIS_ONBOARDING_HTTP_ERROR"',
      refusedAgainMarker: '"duplicate":"PREVIOUS_ATTEMPT_FAILED"',
    });
    db.rowsAffected = 0;
    db.returning = { claimedAt: [] };
    assert.equal(await repo.reclaimFailed(KEY), null);
  });

  it('alreadySent counts S rows of the revision', async () => {
    db.rows = [{ N: 1 }];
    assert.equal(await repo.alreadySent(KEY), true);
    assert.equal(
      flat(db.last.sql),
      `SELECT COUNT(*) AS N FROM ${TABLE} WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :doneStatus`,
    );
    assert.deepEqual(db.last.binds, { ...KEY, doneStatus: 'S' });
    db.rows = [{ N: 0 }];
    assert.equal(await repo.alreadySent(KEY), false);
    db.rows = [];
    assert.equal(await repo.alreadySent(KEY), false);
  });

  it('stillOpen counts the row of the revision at N, or at W under our own MSGID only', async () => {
    db.rows = [{ N: 1 }];
    assert.equal(await repo.stillOpen(KEY), true);
    assert.equal(
      flat(db.last.sql),
      `SELECT COUNT(*) AS N FROM ${TABLE} WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        `AND (PROCESS_STATUS = :newStatus OR (PROCESS_STATUS = :claimedStatus ` +
        `AND REGEXP_LIKE(MSGID, '${OWN_MSGID_PATTERN}', 'i')))`,
    );
    assert.deepEqual(db.last.binds, { ...KEY, newStatus: 'N', claimedStatus: 'W' });
    db.rows = [{ N: 0 }];
    assert.equal(await repo.stillOpen(KEY), false);

    await new StagingSubmissionRepository(db, TABLE, 'X').stillOpen(KEY);
    assert.equal(db.last.binds.claimedStatus, 'X');
  });

  it('markPendingAnswer and repairDuplicateResponse look for their RESPONSE text', async () => {
    assert.equal(await repo.markPendingAnswer(KEY), true);
    assert.match(
      flat(db.last.sql),
      /SET REIS_FINAL_STATUS = :pendingStatus WHERE .* AND REIS_FINAL_STATUS IS NULL AND/,
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      pendingStatus: 'PENDING',
      doneStatus: 'S',
      pendingAnswer: '"status":"PENDING"',
      awaitingAnswer: '"duplicate":"AWAITING_FINAL_STATUS"',
    });

    assert.equal(
      await repo.repairDuplicateResponse(KEY, { status: 'PENDING', reisId: '247' }),
      true,
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      responseJson: '{"status":"PENDING","reisId":"247"}',
      doneStatus: 'S',
      duplicateMarker: '{"duplicate":',
    });
  });

  it('scheduleRetry / complete store only the given columns and count failed attempts', async () => {
    const claim = { key: KEY, at: '2026-12-22 10:15:00' };
    const own = { claimedStatus: 'W', claimedAt: claim.at };
    await repo.scheduleRetry(claim, { request: { a: 1 }, response: { error: 'X' } });
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, REQUEST = :requestJson, RESPONSE = :responseJson, ` +
        'RETRY_COUNT = NVL(RETRY_COUNT, 0) + :retryIncrement, RES_DATE = SYSDATE ' +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${OWN}`,
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      targetStatus: 'N',
      retryIncrement: 1,
      ...own,
      requestJson: '{"a":1}',
      responseJson: '{"error":"X"}',
    });

    await repo.scheduleRetry(claim, { response: { error: 'Y' } });
    assert.ok(!db.last.sql.includes('REQUEST'));

    await repo.complete(claim, {
      status: StagingProcessStatus.SUCCESS,
      response: { status: 'PENDING' },
      finalStatus: 'PENDING',
    });
    assert.match(db.last.sql, /REIS_FINAL_STATUS = NVL\(REIS_FINAL_STATUS, :finalWord\)/);
    assert.deepEqual(db.last.binds, {
      ...KEY,
      targetStatus: 'S',
      retryIncrement: 0,
      ...own,
      responseJson: '{"status":"PENDING"}',
      finalWord: 'PENDING',
    });

    await repo.complete(claim, { status: StagingProcessStatus.ERROR, response: { error: 'Z' } });
    assert.equal(db.last.binds.targetStatus, 'E');
    assert.equal(db.last.binds.retryIncrement, 1);

    db.rowsAffected = 0;
    await assert.rejects(
      repo.complete(claim, { status: StagingProcessStatus.SUCCESS }),
      /Staging row is not in progress \(or no longer ours\)/,
    );
    await assert.rejects(repo.scheduleRetry(claim, { response: {} }), /no longer ours/);
  });

  it('fail: W -> E with the reason as RESPONSE, only by the holder of the claim', async () => {
    const claim = { key: KEY, at: '2026-12-22 10:15:00' };
    assert.equal(await repo.fail(claim, { error: 'X' }), true);
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, RESPONSE = :responseJson, RES_DATE = SYSDATE ` +
        `WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND ${OWN}`,
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      targetStatus: 'E',
      responseJson: '{"error":"X"}',
      claimedStatus: 'W',
      claimedAt: claim.at,
    });
    db.rowsAffected = 0;
    assert.equal(await repo.fail(claim, { error: 'X' }), false);
  });

  it('failNew: N -> E only as the retry pass read it (RETRY_COUNT, REQ_DATE) and at the attempt limit', async () => {
    const seen = { retryCount: 5, reqDate: '2026-12-22 10:15:00' };
    assert.equal(await repo.failNew(KEY, { error: 'MAX_ATTEMPTS_REACHED' }, seen, 5), true);
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, RESPONSE = :responseJson, RES_DATE = SYSDATE ` +
        'WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo AND PROCESS_STATUS = :sourceStatus ' +
        'AND NVL(RETRY_COUNT, 0) = :seenRetryCount AND NVL(RETRY_COUNT, 0) >= :maxAttempts ' +
        "AND REQ_DATE = TO_DATE(:seenReqDate, 'YYYY-MM-DD HH24:MI:SS')",
    );
    assert.deepEqual(db.last.binds, {
      ...KEY,
      targetStatus: 'E',
      responseJson: '{"error":"MAX_ATTEMPTS_REACHED"}',
      sourceStatus: 'N',
      seenRetryCount: 5,
      maxAttempts: 5,
      seenReqDate: seen.reqDate,
    });
    assert.doesNotMatch(db.last.sql, /:sourceStatusWork|PROCESS_STATUS IN/);

    await repo.failNew(KEY, {}, { retryCount: 5, reqDate: null }, 5);
    assert.match(flat(db.last.sql), /AND REQ_DATE IS NULL$/);
    assert.equal(db.last.binds.seenReqDate, undefined);

    db.rowsAffected = 0;
    assert.equal(await repo.failNew(KEY, {}, seen, 5), false);
  });

  it('recoverStale: only our own stale W rows, counted as an attempt', async () => {
    db.rowsAffected = 3;
    assert.equal(await repo.recoverStale(5), 3);
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET PROCESS_STATUS = :targetStatus, RETRY_COUNT = NVL(RETRY_COUNT, 0) + 1, RES_DATE = SYSDATE ` +
        `WHERE PROCESS_STATUS = :sourceStatus AND REQ_DATE < SYSDATE - (:ageMinutes / 1440) AND REGEXP_LIKE(MSGID, '${OWN_MSGID_PATTERN}', 'i')`,
    );
    assert.deepEqual(db.last.binds, { targetStatus: 'N', sourceStatus: 'W', ageMinutes: 5 });
  });

  it('binds JSON (CLOB) values directly, never inside a SQL function', async () => {
    const claim = { key: KEY, at: '2026-12-22 10:15:00' };
    await repo.scheduleRetry(claim, { request: {}, response: {} });
    await repo.complete(claim, { status: StagingProcessStatus.SUCCESS, request: {}, response: {} });
    await repo.fail(claim, {});
    await repo.failNew(KEY, {}, { retryCount: 5, reqDate: null }, 5);
    await repo.repairDuplicateResponse(KEY, {});
    for (const { sql } of db.statements) {
      assert.doesNotMatch(sql, /\w+\(\s*:(requestJson|responseJson)/);
    }
  });
});

describe('CustomerTriggerSource SQL and rows', () => {
  let db: RecordingSqlExecutor;
  beforeEach(() => {
    db = new RecordingSqlExecutor();
  });

  it('findReady: U rows, individuals only unless corporates are proven, optional cut-off', async () => {
    const withCutOff = new CustomerTriggerSource(db, TABLE, '2026-11-01T08:00');
    await withCutOff.findReady(5, false);
    assert.deepEqual(db.last.binds, { readyStatus: 'U', since: '2026-11-01T08:00:00', maxRows: 5 });
    assert.match(
      flat(db.last.sql),
      /AND m.KYC_CUST_TYPE IN \('R'\) AND m.MAKER_DT_STAMP >= TO_DATE\(:since, /,
    );
    await withCutOff.findReady(5, true);
    assert.match(db.last.sql, /KYC_CUST_TYPE IN \('R', 'C'\)/);

    const all = new CustomerTriggerSource(db, TABLE);
    await all.findReady(5, false);
    assert.deepEqual(db.last.binds, { readyStatus: 'U', maxRows: 5 });
    assert.doesNotMatch(db.last.sql, /MAKER_DT_STAMP/);

    assert.throws(
      () => new CustomerTriggerSource(db, TABLE, '2026-02-30'),
      /FLEXCUBE_SYNC_START_DATE is not a valid date/,
    );
    assert.throws(() => new CustomerTriggerSource(db, 'BAD TABLE'), /FLEXCUBE_STAGING_TABLE/);
  });

  it('turns rows into work items: the CIF stays text, missing counts are 0', async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    db.rows = [
      {
        CUSTOMER_NO: '00012345',
        KYC_REF_NO: 'K1',
        SEQ_NO: 3,
        KYC_CUST_TYPE: 'C',
        STAGING_ROWS: 1,
        RETRY_COUNT: 4,
      },
      {
        CUSTOMER_NO: '00012346',
        KYC_REF_NO: 'K2',
        SEQ_NO: '4',
        KYC_CUST_TYPE: 'R',
        STAGING_ROWS: null,
        RETRY_COUNT: null,
      },
    ];
    assert.deepEqual(await source.findReady(5, true), [
      {
        customerNo: '00012345',
        kycRefNo: 'K1',
        seqNo: 3,
        customerType: 'CORPORATE',
        stagingRows: 1,
        higherRows: 0,
        retryCount: 4,
        picked: false,
        recheck: false,
      },
      {
        customerNo: '00012346',
        kycRefNo: 'K2',
        seqNo: 4,
        customerType: 'INDIVIDUAL',
        stagingRows: 0,
        higherRows: 0,
        retryCount: 0,
        picked: false,
        recheck: false,
      },
    ]);
  });

  it('findRetryDue: our N rows with a failed attempt and trigger P', async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    db.rows = [
      {
        CUSTOMER_NO: '00012345',
        KYC_REF_NO: 'K1',
        SEQ_NO: 3,
        KYC_CUST_TYPE: 'R',
        RETRY_COUNT: 2,
      },
    ];
    assert.deepEqual(await source.findRetryDue(5, false, 60), [
      {
        customerNo: '00012345',
        kycRefNo: 'K1',
        seqNo: 3,
        customerType: 'INDIVIDUAL',
        stagingRows: 1,
        higherRows: 0,
        retryCount: 2,
        picked: true,
        recheck: false,
      },
    ]);
    assert.deepEqual(db.last.binds, {
      newStatus: 'N',
      delaySeconds: 60,
      pickedStatus: 'P',
      maxRows: 5,
    });
    const sql = flat(db.last.sql);
    assert.ok(sql.includes(`REGEXP_LIKE(s.MSGID, '${OWN_MSGID_PATTERN}', 'i')`));
    assert.match(
      sql,
      /WHERE s.PROCESS_STATUS = :newStatus AND NOT EXISTS \(SELECT 1 FROM STTM_KYC_REIS_PAYLOAD_CUSTOM h WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO\) AND NVL\(s.RETRY_COUNT, 0\) > 0 /,
    );
    assert.match(
      sql,
      / AND \(s.RES_DATE IS NULL OR s.RES_DATE < SYSDATE - \(:delaySeconds \/ 86400\)\) /,
    );
    assert.match(sql, / AND t.READY_TO_SCAN = :pickedStatus /);
    // the SEQ_NO is the staging row's own (no longer tied to STTM_CUSTOMER.MOD_NO after the first submission)
    assert.match(sql, /^SELECT t.CUSTOMER_NO, t.KYC_REF_NO, s.SEQ_NO, /);
    assert.doesNotMatch(sql, /MOD_NO/);
  });

  it('findRecheckDue: our E rows (or N: a handed-back recheck claim) with a marker, trigger E, latest revision only, with the refused request', async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    db.rows = [
      {
        CUSTOMER_NO: '00012345',
        KYC_REF_NO: 'K1',
        SEQ_NO: 3,
        KYC_CUST_TYPE: 'R',
        PREVIOUS_REQUEST: '{"x":1}',
      },
      {
        CUSTOMER_NO: '00012346',
        KYC_REF_NO: 'K2',
        SEQ_NO: 1,
        KYC_CUST_TYPE: 'R',
        PREVIOUS_REQUEST: null,
      },
    ];
    const found = await source.findRecheckDue(5, false, 300);
    assert.deepEqual(found, [
      {
        customerNo: '00012345',
        kycRefNo: 'K1',
        seqNo: 3,
        customerType: 'INDIVIDUAL',
        stagingRows: 1,
        higherRows: 0,
        retryCount: 0,
        picked: false,
        recheck: true,
        previousRequest: '{"x":1}',
      },
      {
        customerNo: '00012346',
        kycRefNo: 'K2',
        seqNo: 1,
        customerType: 'INDIVIDUAL',
        stagingRows: 1,
        higherRows: 0,
        retryCount: 0,
        picked: false,
        recheck: true,
      },
    ]);
    assert.ok(!('previousRequest' in found[1]));
    assert.deepEqual(db.last.binds, {
      errorStatus: 'E',
      failedStatus: 'E',
      newStatus: 'N',
      validationMarker: VALIDATION_MARKER,
      rejectedMarker: REJECTED_MARKER,
      refusedAgainMarker: REFUSED_AGAIN_MARKER,
      delaySeconds: 300,
      maxRows: 5,
    });
    const sql = flat(db.last.sql);
    assert.match(
      sql,
      /NOT EXISTS \(SELECT 1 FROM STTM_KYC_REIS_PAYLOAD_CUSTOM h WHERE h.KYC_REF_NO = s.KYC_REF_NO AND h.SEQ_NO > s.SEQ_NO\)/,
    );
    assert.match(sql, /WHERE s.PROCESS_STATUS IN \(:failedStatus, :newStatus\) AND NOT EXISTS/);
    assert.ok(
      sql.includes(
        'AND (INSTR(s.RESPONSE, :validationMarker) > 0 OR INSTR(s.RESPONSE, :rejectedMarker) > 0 ' +
          'OR INSTR(s.RESPONSE, :refusedAgainMarker) > 0)',
      ),
    );
    assert.ok(sql.includes(`REGEXP_LIKE(s.MSGID, '${OWN_MSGID_PATTERN}', 'i')`));
    assert.match(
      sql,
      / AND \(s.RES_DATE IS NULL OR s.RES_DATE < SYSDATE - \(:delaySeconds \/ 86400\)\) /,
    );
    assert.match(sql, / AND t.READY_TO_SCAN = :errorStatus /);
  });

  it("findReady: the KYC's highest staged SEQ_NO, else MOD_NO (first submission)", async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    await source.findReady(5, false);
    const sql = flat(db.last.sql);
    assert.ok(
      sql.includes(
        'NVL((SELECT MAX(s.SEQ_NO) FROM STTM_KYC_REIS_PAYLOAD_CUSTOM s WHERE s.KYC_REF_NO = t.KYC_REF_NO), c.MOD_NO) AS SEQ_NO',
      ),
    );
    assert.doesNotMatch(sql, /HIGHER_ROWS/);
  });

  it('findRevaluations: R rows once the previous submission is closed; next SEQ_NO, or the open N row', async () => {
    const source = new CustomerTriggerSource(db, TABLE, undefined, 'W');
    db.rows = [
      {
        CUSTOMER_NO: '00012345',
        KYC_REF_NO: 'K1',
        KYC_CUST_TYPE: 'R',
        MAX_SEQ_NO: 2,
        OPEN_ROWS: 0,
        RETRY_COUNT: 0,
        LAST_REQUEST: '{"sent":2}',
      },
      {
        CUSTOMER_NO: '00012346',
        KYC_REF_NO: 'K2',
        KYC_CUST_TYPE: 'C',
        MAX_SEQ_NO: 3,
        OPEN_ROWS: 1,
        RETRY_COUNT: 1,
        LAST_REQUEST: '{"sent":2}',
      },
      {
        CUSTOMER_NO: '00012347',
        KYC_REF_NO: 'K3',
        KYC_CUST_TYPE: 'R',
        MAX_SEQ_NO: null,
        OPEN_ROWS: null,
        RETRY_COUNT: null,
      },
    ];
    const base = { higherRows: 0, picked: false, recheck: false, revaluation: true };
    assert.deepEqual(await source.findRevaluations(5, true, 300), [
      {
        customerNo: '00012345',
        kycRefNo: 'K1',
        seqNo: 3,
        customerType: 'INDIVIDUAL',
        stagingRows: 0,
        retryCount: 0,
        ...base,
        previousRequest: '{"sent":2}',
      },
      {
        customerNo: '00012346',
        kycRefNo: 'K2',
        seqNo: 3,
        customerType: 'CORPORATE',
        stagingRows: 1,
        retryCount: 1,
        ...base,
      },
      {
        customerNo: '00012347',
        kycRefNo: 'K3',
        seqNo: 1,
        customerType: 'INDIVIDUAL',
        stagingRows: 0,
        retryCount: 0,
        ...base,
      },
    ]);
    assert.deepEqual(db.last.binds, {
      newStatus: 'N',
      revalueStatus: 'R',
      claimedStatus: 'W',
      doneStatus: 'S',
      pendingWord: 'PENDING',
      pendingAnswer: '"status":"PENDING"',
      minGapSeconds: 300,
      maxRows: 5,
    });
    const sql = flat(db.last.sql);
    assert.match(sql, /WHERE t.READY_TO_SCAN = :revalueStatus /);
    assert.ok(
      sql.includes(
        'AND NOT EXISTS (SELECT 1 FROM STTM_KYC_REIS_PAYLOAD_CUSTOM g WHERE g.KYC_REF_NO = t.KYC_REF_NO ' +
          'AND g.REQ_DATE > SYSDATE - (:minGapSeconds / 86400))',
      ),
    );
    assert.match(sql, /AS LAST_REQUEST /);
    assert.match(sql, /KYC_CUST_TYPE IN \('R', 'C'\)/);
    assert.ok(
      sql.includes(
        'AND NOT EXISTS (SELECT 1 FROM STTM_KYC_REIS_PAYLOAD_CUSTOM b WHERE b.KYC_REF_NO = t.KYC_REF_NO ' +
          'AND (b.PROCESS_STATUS = :claimedStatus ' +
          'OR (b.PROCESS_STATUS = :doneStatus AND b.REIS_FINAL_STATUS = :pendingWord) ' +
          'OR (b.PROCESS_STATUS = :doneStatus AND b.REIS_FINAL_STATUS IS NULL AND INSTR(b.RESPONSE, :pendingAnswer) > 0)))',
      ),
    );
    assert.doesNotMatch(sql, /MAKER_DT_STAMP/);
    await source.findRevaluations(5, false, 300);
    assert.match(db.last.sql, /KYC_CUST_TYPE IN \('R'\)/);
  });

  it('markPicked (U / R / E -> P) and markError (U or R, or P -> E) check only the trigger letter', async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    const w = work({ seqNo: 3 });
    assert.equal(await source.markPicked(w), true);
    assert.deepEqual(db.last.binds, {
      pickedStatus: 'P',
      customerNo: w.customerNo,
      kycRefNo: w.kycRefNo,
      readyStatus: 'U',
    });
    assert.match(
      flat(db.last.sql),
      /WHERE t.CUSTOMER_NO = :customerNo AND t.KYC_REF_NO = :kycRefNo AND t.READY_TO_SCAN = :readyStatus$/,
    );
    await source.markPicked({ ...w, recheck: true });
    assert.equal(db.last.binds.readyStatus, 'E');
    await source.markPicked({ ...w, revaluation: true });
    assert.equal(db.last.binds.readyStatus, 'R');

    // only from the letter the work item holds (a U / R set meanwhile by FCUBS is a new request)
    assert.equal(await source.markError(w, true), true);
    assert.deepEqual(db.last.binds, {
      errorStatus: 'E',
      customerNo: w.customerNo,
      kycRefNo: w.kycRefNo,
      heldStatus: 'P',
    });
    assert.match(flat(db.last.sql), /AND t.READY_TO_SCAN = :heldStatus$/);
    await source.markError(w, false);
    assert.equal(db.last.binds.heldStatus, 'U');
    await source.markError({ ...w, revaluation: true }, false);
    assert.equal(db.last.binds.heldStatus, 'R');
    await source.markError({ ...w, recheck: true }, false);
    assert.equal(db.last.binds.heldStatus, 'E');

    db.rowsAffected = 2;
    assert.equal(await source.markPicked(w), false);
    db.rowsAffected = 0;
    assert.equal(await source.markError(w, true), false);
  });

  it('markScanTime: SCAN_TIME = SYSDATE; an empty KYC_CREATION_TIME from STTM_KYC_MASTER.MAKER_DT_STAMP', async () => {
    const source = new CustomerTriggerSource(db, TABLE);
    const w = work({ seqNo: 3 });
    assert.equal(await source.markScanTime(w), true);
    assert.deepEqual(db.last.binds, { customerNo: w.customerNo, kycRefNo: w.kycRefNo });
    assert.equal(
      flat(db.last.sql),
      'UPDATE STTM_CUSTOMER_CUSTOM t SET SCAN_TIME = SYSDATE, ' +
        'KYC_CREATION_TIME = NVL(t.KYC_CREATION_TIME, (SELECT MIN(m.MAKER_DT_STAMP) FROM STTM_KYC_MASTER m ' +
        'WHERE m.KYC_REF_NO = t.KYC_REF_NO)) ' +
        'WHERE t.CUSTOMER_NO = :customerNo AND t.KYC_REF_NO = :kycRefNo',
    );
  });
});

describe('FlexcubeKycSource', () => {
  it('load: one STTM_KYC_RETAIL row plus its products; text trimmed, blanks dropped, dates YYYY-MM-DD', async () => {
    const db = new RecordingSqlExecutor();
    const source = new FlexcubeKycSource(db);
    // The recording executor answers every SELECT with these rows, so the detail row also carries PRODUCT_CODE.
    db.rows = [
      {
        FIRST_NAME: ' Testfirstname ',
        LAST_NAME: 'Testlastname',
        BIRTH_DATE: new Date(1990, 0, 31),
        BIRTH_PLACE: '   ',
        PASSPORT_NO: 'P0000001',
        PASSPORT_EXPIRY_DATE: '2031-12-31',
        RELATION_PEP: 'N',
        NATIONALITY: 'LY',
        LOCAL_ADDR_COUNTRY: 'TN',
        OCCUPATION: 'ENG',
        ACC_PURPOSE: 'SAVING',
        RESIDENT: 'Y',
        FUNDS_SOURCE: 'SALARY',
        TOTAL_INCOME: '1,500.00',
        ACCOUNT_MANAGER_LOGIN: 'rm.user ',
        ACCOUNT_MANAGER_EMAIL: 'rm.user@bank.test',
        PEP: 'N',
        DISTRIBUTION_CHANNEL: null,
        PRODUCT_CODE: ' SAV1 ',
      },
    ];

    assert.deepEqual(await source.load({ kycRefNo: 'KYC-T-0001', customerType: 'INDIVIDUAL' }), {
      KYC_REF_NO: 'KYC-T-0001',
      CUSTOMER_TYPE: 'INDIVIDUAL',
      ACCOUNT_MANAGER_LOGIN: 'rm.user',
      ACCOUNT_MANAGER_EMAIL: 'rm.user@bank.test',
      PEP: 'N',
      PRODUCT_CODES: ['SAV1'],
      DISTRIBUTION_CHANNEL: undefined,
      individual: {
        FIRST_NAME: 'Testfirstname',
        LAST_NAME: 'Testlastname',
        BIRTH_DATE: '1990-01-31',
        BIRTH_PLACE: undefined,
        NID: 'P0000001',
        EXPIRY_DATE: '2031-12-31',
        RELATION_PEP: 'N',
        NATIONALITY: 'LY',
        CITIZENSHIP: 'TN',
        PROFESSION: 'ENG',
        ACC_PURPOSE: 'SAVING',
        RESIDENT: 'Y',
        FUND_SOURCE: 'SALARY',
        // passed on raw: the mapper parses it (parseStrictNumber)
        MONTHLY_INCOME: '1,500.00',
      },
    });
    assert.deepEqual(
      db.statements.map((x) => x.binds),
      [{ kycRefNo: 'KYC-T-0001' }, { kycRefNo: 'KYC-T-0001' }],
    );
    assert.match(db.statements[0].sql, /FROM STTM_KYC_RETAIL r/);
    assert.match(db.statements[1].sql, /FROM STTM_KYC_RETAIL_PRODUCT_CUSTOM/);

    for (const rows of [[], [{}, {}]]) {
      db.rows = rows;
      await assert.rejects(
        source.load({ kycRefNo: 'KYC-T-0001', customerType: 'INDIVIDUAL' }),
        (e: unknown) =>
          e instanceof KycDetailsNotFoundError &&
          e.kycRefNo === 'KYC-T-0001' &&
          !e.message.includes('KYC-T-0001'),
      );
    }
  });

  it('load (company): the revision date from STTM_KYC_MASTER, CHECKER_DT_STAMP else MAKER_DT_STAMP', async () => {
    const db = new RecordingSqlExecutor();
    const source = new FlexcubeKycSource(db);
    const load = async (row: Record<string, unknown>) => {
      db.rows = [row];
      const r = await source.load({ kycRefNo: 'KYC-T-0002', customerType: 'CORPORATE' });
      return r.corporate?.KYC_CHANGE_DATE;
    };
    assert.equal(
      await load({
        KYC_CHECKER_DT_STAMP: new Date(2026, 4, 31, 15),
        KYC_MAKER_DT_STAMP: new Date(2026, 4, 30),
      }),
      '2026-05-31',
    );
    assert.equal(
      await load({ KYC_CHECKER_DT_STAMP: null, KYC_MAKER_DT_STAMP: new Date(2026, 4, 30) }),
      '2026-05-30',
    );
    assert.equal(await load({}), undefined);
    const sql = db.statements.find((x) => /FROM STTM_KYC_CORPORATE k/.test(x.sql))!.sql;
    assert.match(sql, /LEFT JOIN STTM_KYC_MASTER m ON m\.KYC_REF_NO = k\.KYC_REF_NO/);
    assert.match(
      sql,
      /m\.CHECKER_DT_STAMP AS KYC_CHECKER_DT_STAMP, m\.MAKER_DT_STAMP AS KYC_MAKER_DT_STAMP/,
    );
  });

  it('refreshCorporateSupport: proves the key-person type column (metadata only), caches 10 minutes, fails safe', async () => {
    const db = new RecordingSqlExecutor();
    const source = new FlexcubeKycSource(db, 'kp_type');
    db.rows = [{ N: 1 }];
    assert.equal(await source.refreshCorporateSupport(0), true);
    assert.deepEqual(db.last.binds, { columnName: 'KP_TYPE' });
    db.rows = [{ N: 0 }];
    assert.equal(await source.refreshCorporateSupport(599_999), true);
    assert.equal(db.statements.length, 1);
    assert.equal(await source.refreshCorporateSupport(600_000), false);
    db.failWith = oraError('ORA-00942');
    assert.equal(await source.refreshCorporateSupport(1_200_000), false);
    assert.throws(() => new FlexcubeKycSource(db, 'KP TYPE'), /FLEXCUBE_KEYPERSON_TYPE_COLUMN/);
  });
});

describe('StagingFlexcubeStatusUpdater (REIS_FINAL_STATUS of the exact revision)', () => {
  beforeEach(() => logs.clear());

  it('writes CLEAN / BLOCKED only over nothing, PENDING or the same word', async () => {
    const db = new RecordingSqlExecutor();
    const updater = new StagingFlexcubeStatusUpdater(db, TABLE);
    const update = { kycRefNo: 'KYC-T-0001', customerNo: null, seqNo: 2, idempotencyKey: 'k' };

    await updater.updateStatus({ ...update, finalStatus: ReisFinalStatus.CUSTOMER });
    assert.equal(
      flat(db.last.sql),
      `UPDATE ${TABLE} SET REIS_FINAL_STATUS = :finalStatus WHERE KYC_REF_NO = :kycRefNo AND SEQ_NO = :seqNo ` +
        'AND (REIS_FINAL_STATUS IS NULL OR REIS_FINAL_STATUS = :finalStatus OR REIS_FINAL_STATUS = :pendingStatus)',
    );
    assert.deepEqual(db.last.binds, {
      finalStatus: 'CLEAN',
      pendingStatus: 'PENDING',
      kycRefNo: 'KYC-T-0001',
      seqNo: 2,
    });
    await updater.updateStatus({ ...update, finalStatus: ReisFinalStatus.BLOCKED });
    assert.equal(db.last.binds.finalStatus, 'BLOCKED');
    assert.deepEqual(logs.of('flexcube.staging.finalStatus'), [
      { event: 'flexcube.staging.finalStatus', status: 'CLEAN' },
      { event: 'flexcube.staging.finalStatus', status: 'BLOCKED' },
    ]);

    db.rowsAffected = 0;
    await assert.rejects(
      updater.updateStatus({ ...update, finalStatus: ReisFinalStatus.CUSTOMER }),
      StagingRowNotUpdatedError,
    );
    const before = db.statements.length;
    for (const seqNo of [1.5, Number.NaN]) {
      await assert.rejects(
        updater.updateStatus({ ...update, seqNo, finalStatus: ReisFinalStatus.CUSTOMER }),
        StagingRevisionRequiredError,
      );
    }
    assert.equal(db.statements.length, before);
  });

  it('factories: real updater with a database; mock outside production only; DB settings all or none', () => {
    const flexcube = loadConfiguration({}).flexcube;
    const warnings: string[] = [];
    const logger = { warn: (m: string) => void warnings.push(m) };
    assert.ok(
      createFlexcubeStatusUpdater(
        new RecordingSqlExecutor(),
        flexcube,
        'production',
        logger,
      ) instanceof StagingFlexcubeStatusUpdater,
    );
    assert.ok(
      createFlexcubeStatusUpdater(null, flexcube, 'development', logger) instanceof
        MockFlexcubeStatusUpdater,
    );
    assert.equal(warnings.length, 1);
    assert.throws(
      () => createFlexcubeStatusUpdater(null, flexcube, 'production', logger),
      (e: unknown) =>
        e instanceof FlexcubeDbConfigError &&
        e.message === 'The FLEXCUBE database (FLEXCUBE_DB_*) must be configured in production',
    );
    assert.equal(createFlexcubeSqlExecutor(flexcube), null);
    assert.throws(
      () => createFlexcubeSqlExecutor(loadConfiguration({ FLEXCUBE_DB_USER: 'u' }).flexcube),
      /FLEXCUBE_DB_USER, FLEXCUBE_DB_PASSWORD and FLEXCUBE_DB_CONNECT_STRING must be set together/,
    );
  });
});

describe('SQL catalog (statements check:oracle-sql sends to the Oracle parser)', () => {
  it('collects every statement offline; no bind name is an Oracle reserved word', async () => {
    const entries = await collectSqlCatalog({
      stagingTable: TABLE,
      inProgressStatus: 'W',
      keypersonTypeColumn: 'KYC_KEYPERSON_TYPE',
    });
    assert.ok(entries.length > 20);
    for (const entry of entries) {
      const reserved = entry.bindNames.filter((name) => ORACLE_RESERVED_WORDS.has(name));
      assert.deepEqual(reserved, [], entry.name);
    }
    assert.ok(entries.some((e) => e.name === 'updater.finalStatus'));
    assert.ok(entries.some((e) => e.name === 'staging.reclaimFailed'));
    assert.deepEqual(entries.find((e) => e.name === 'staging.stillOpen')?.bindNames, [
      'KYCREFNO',
      'SEQNO',
      'NEWSTATUS',
      'CLAIMEDSTATUS',
    ]);
  });
});
