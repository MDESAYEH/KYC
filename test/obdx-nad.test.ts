import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { DataSource } from 'typeorm';
import { logs } from './support/logs';
import { InMemoryObdxAccounts } from './support/in-memory-obdx-accounts';
import { loadConfiguration } from '../src/config/configuration';
import { SqlBinds, SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { extractBindNames, ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import { NadDataSource, nadDataSql, sourceColumn } from '../src/obdx-auth/nad-data.source';
import {
  INadClient,
  classifyNadMessage,
  interpretNadAnswer,
  interpretNadLookup,
  nadAccountNumber,
  NadClient,
  NadEnrollment,
  NadEnrollResult,
  nadIban,
  NadLookupResult,
  nadNationalId,
  nadPhoneNumber,
} from '../src/obdx-auth/nad.client';
import {
  createObdxAccountAuth,
  nadConfigProblems,
  ObdxAuthConfigError,
} from '../src/obdx-auth/obdx-auth.module';
import { ObdxNadService } from '../src/obdx-auth/obdx-nad.service';
import { ENTITIES, MIGRATIONS } from '../src/persistence/database.config';
import { IObdxAccountRepository } from '../src/persistence/obdx-account';
import { TypeOrmObdxAccountRepository } from '../src/persistence/typeorm-obdx-account.repository';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

// synthetic test values only (valid shapes, no real person)
const NID = '119990000001';
const IBAN = 'LY00999048000020100120361';

describe('NAD data rules', () => {
  it('phone: NAD form 09XXXXXXXX from local and international forms', () => {
    for (const raw of [
      '0912345678',
      '912345678',
      '218912345678',
      '+218 91-234-5678',
      '00218912345678',
    ]) {
      assert.equal(nadPhoneNumber(raw), '0912345678', raw);
    }
    for (const raw of [
      '0952345678',
      '021234567',
      '09123',
      '',
      null,
      undefined,
      '+44 7700 900123',
    ]) {
      assert.equal(nadPhoneNumber(raw), null, String(raw));
    }
  });

  it('national id: 12 digits starting with 1 or 2', () => {
    assert.equal(nadNationalId(` ${NID} `), NID);
    assert.equal(nadNationalId('219990000001'), '219990000001');
    for (const raw of ['Aa752211', '319990000001', '11999000000', '', null]) {
      assert.equal(nadNationalId(raw), null, String(raw));
    }
  });

  it('account number: 10 to 15 digits, optionally without the branch code', () => {
    assert.equal(nadAccountNumber('0019990099041103', '001', 'full'), null, '16 digits');
    assert.equal(nadAccountNumber('0019990099041103', '001', 'without-branch'), '9990099041103');
    assert.equal(nadAccountNumber('0660059041', '001', 'full'), '0660059041');
    assert.equal(nadAccountNumber('ABC0059041103', '001', 'full'), null);
  });

  it('iban: LY, spaces removed', () => {
    assert.equal(nadIban('ly00 9990 4800 0020 1001 2036 1'), IBAN);
    assert.equal(nadIban('DE89370400440532013000'), null);
    assert.equal(nadIban(null), null);
  });
});

describe('NAD client', () => {
  it('posts JSON with X-API-Key to /api/v1/individuals/enroll', async () => {
    const calls: Record<string, unknown>[] = [];
    const http = {
      request: async (cfg: Record<string, unknown>) => {
        calls.push(cfg);
        return { status: 201, data: { ok: true } };
      },
    };
    const client = new NadClient('https://nad.example/', 'k-123', 1000, http as never);
    const enrollment: NadEnrollment = {
      nationalId: NID,
      phoneNumber: '0912345678',
      account: { number: '9990099041103', name: 'TEST', iban: IBAN },
    };
    assert.deepEqual(await client.enroll(enrollment), { kind: 'ENROLLED' });
    assert.equal(calls[0].url, 'https://nad.example/api/v1/individuals/enroll');
    assert.equal((calls[0].headers as Record<string, string>)['X-API-Key'], 'k-123');
    assert.deepEqual(calls[0].data, enrollment);
    const down = new NadClient('https://nad.example', 'k', 1000, {
      request: async () => {
        throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' });
      },
    } as never);
    assert.deepEqual(await down.enroll(enrollment), { kind: 'ERROR', code: 'ETIMEDOUT' });
  });

  it('reads the answers seen on the UAT gateway and the CBL codes', () => {
    const refused = interpretNadAnswer(422, {
      error: {
        code: 'VAL-101',
        message: 'Invalid input.',
        errors: {
          phoneNumber: ['This phone number is belongs for another individual.'],
          nationalId: ['The national id field must be 12 digits.', 'Id 119890000000 is unknown.'],
        },
      },
    });
    assert.deepEqual(refused, {
      kind: 'REFUSED',
      httpStatus: 422,
      code: 'VAL-101',
      fields: ['nationalId', 'phoneNumber'],
      messages: [
        'nationalId: INVALID_FORMAT',
        'nationalId: UNCLASSIFIED',
        'phoneNumber: BELONGS_TO_ANOTHER_INDIVIDUAL',
      ],
    });
    assert.deepEqual(interpretNadAnswer(409, { error: { code: 'NAD-001' } }), {
      kind: 'ALREADY_ENROLLED',
      code: 'NAD-001',
    });
    assert.deepEqual(interpretNadAnswer(503, '<html>'), { kind: 'ERROR', code: 'HTTP_503' });
    assert.deepEqual(interpretNadAnswer(401, { error: { code: 'AUTH-1' } }), {
      kind: 'ERROR',
      code: 'HTTP_401:AUTH-1',
    });
  });
});

describe('NAD refusals: no free text from NAD is kept (L-7)', () => {
  it('only categories, field names and codes: never a value NAD quotes back', () => {
    const secrets = [
      '219990000001',
      '0919990001',
      'LY00999048000020100120361',
      'محمد علي',
      'a@b.ly',
    ];
    const refused = interpretNadAnswer(422, {
      error: {
        code: 'VAL-101',
        errors: {
          nationalId: [`The id ${secrets[0]} does not exist.`],
          phoneNumber: [`${secrets[1]} is belongs for another individual`],
          'account.iban': [`IBAN ${secrets[2]} has already been taken`],
          'account.name': [`Name ${secrets[3]} is invalid`],
          [`x ${secrets[4]}`]: ['whatever'],
        },
      },
    });
    assert.equal(refused.kind, 'REFUSED');
    const text = JSON.stringify(refused);
    for (const s of secrets) assert.ok(!text.includes(s), s);
    if (refused.kind === 'REFUSED') {
      assert.deepEqual(refused.messages.sort(), [
        'FIELD: UNCLASSIFIED',
        'account.iban: ALREADY_EXISTS',
        'account.name: INVALID_FORMAT',
        'nationalId: NOT_FOUND',
        'phoneNumber: BELONGS_TO_ANOTHER_INDIVIDUAL',
      ]);
      assert.ok(refused.fields.includes('FIELD'));
    }
  });

  it('a code that is not a code is not kept', () => {
    assert.deepEqual(interpretNadAnswer(500, { error: { code: 'id 219990000001 failed' } }), {
      kind: 'ERROR',
      code: 'HTTP_500',
    });
    assert.deepEqual(interpretNadLookup(500, { error: { code: 'LY00999048000020100120361 x' } }), {
      kind: 'ERROR',
      code: 'HTTP_500',
    });
    assert.equal(classifyNadMessage('The phone number field is required.'), 'REQUIRED');
  });

  it('the rejection log carries categories only', async () => {
    logs.clear();
    const registry = new InMemoryObdxAccounts();
    await registry.recordAuthorized(
      { branch: '001', account: '0019990099041103', customerNo: '99905904' },
      new Date(0),
    );
    const nad = {
      enroll: async () =>
        interpretNadAnswer(422, {
          error: {
            code: 'VAL-101',
            errors: { phoneNumber: ['0919990001 is belongs for another individual'] },
          },
        }),
      lookupByIban: async () => ({ kind: 'NOT_FOUND' as const }),
    };
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async () => [
        {
          CUST_AC_NO: '0019990099041103',
          IBAN_AC_NO: IBAN,
          AC_DESC: 'TEST NAME',
          CCY: 'LYD',
          NATIONALITY: 'LY',
          NATIONAL_ID: NID,
          PHONE_NUMBER: '0919990001',
        },
      ],
    };
    await new ObdxNadService(
      registry,
      new NadDataSource(db, 'STTM_CUSTOMER.UNIQUE_ID_VALUE', 'STTM_CUST_PERSONAL.MOBILE_NUMBER'),
      nad,
      {
        batchSize: 5,
        maxAttempts: 3,
        retryDelayMs: 1000,
        accountNumberFormat: 'without-branch',
        libyansOnly: true,
        institutionCode: '028',
      },
      () => 1000,
    ).runOnce();
    const [log] = logs.of('obdx.nad.rejected');
    assert.deepEqual(log.messages, ['phoneNumber: BELONGS_TO_ANOTHER_INDIVIDUAL']);
    assert.ok(!logs.text().includes('0919990001'));
  });
});

describe('NAD lookup by IBAN', () => {
  it('reads the answers seen on the UAT gateway (15/12/2026)', () => {
    assert.deepEqual(
      interpretNadLookup(200, {
        data: {
          alias: '0289990000001',
          account: {
            name: 'x',
            type: 'P',
            iban: 'LY00999001001999000014113',
            number: '001999000014113',
            institution: { name: 'AIIB', code: '028' },
          },
        },
      }),
      {
        kind: 'FOUND',
        iban: 'LY00999001001999000014113',
        number: '001999000014113',
        institutionCode: '028',
      },
    );
    assert.deepEqual(
      interpretNadLookup(422, {
        error: {
          code: 'VAL-101',
          errors: { id: ['The selected id does not exists in the system.'] },
        },
      }),
      { kind: 'NOT_FOUND' },
    );
  });

  it('anything else is an error, never a finding', () => {
    assert.deepEqual(
      interpretNadLookup(422, {
        error: { code: 'VAL-101', errors: { schema: ['The selected schema is invalid.'] } },
      }),
      { kind: 'ERROR', code: 'HTTP_422:VAL-101' },
    );
    assert.deepEqual(interpretNadLookup(200, { data: { account: { iban: 'LY1' } } }), {
      kind: 'ERROR',
      code: 'LOOKUP_UNREADABLE',
    });
    assert.deepEqual(interpretNadLookup(503, '<html>'), { kind: 'ERROR', code: 'HTTP_503' });
  });

  it('client: GET with schema=iban, the key header, and network errors as ERROR', async () => {
    const calls: Record<string, unknown>[] = [];
    const ok = new NadClient('https://nad.example/', 'k', 1000, {
      request: async (cfg: Record<string, unknown>) => {
        calls.push(cfg);
        return { status: 422, data: { error: { errors: { id: ['does not exists'] } } } };
      },
    } as never);
    assert.deepEqual(await ok.lookupByIban(IBAN), { kind: 'NOT_FOUND' });
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'https://nad.example/api/v1/individuals/lookup');
    assert.deepEqual(calls[0].params, { schema: 'iban', id: IBAN });
    assert.equal((calls[0].headers as Record<string, string>)['X-API-Key'], 'k');
    const down = new NadClient('https://nad.example', 'k', 1000, {
      request: async () => {
        throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
      },
    } as never);
    assert.deepEqual(await down.lookupByIban(IBAN), { kind: 'ERROR', code: 'ECONNRESET' });
  });
});

describe('NAD data query', () => {
  it('reads the configured columns of STTM_CUSTOMER / STTM_CUST_PERSONAL only', () => {
    assert.equal(sourceColumn('sttm_cust_personal.mobile_number', 'X'), 'p.MOBILE_NUMBER');
    assert.equal(sourceColumn('STTM_CUSTOMER.UNIQUE_ID_VALUE', 'X'), 'c.UNIQUE_ID_VALUE');
    assert.equal(sourceColumn('STTM_KYC_RETAIL.MOBILE_TEL_NO', 'X'), 'k.MOBILE_TEL_NO');
    for (const bad of [
      'STTM_CUST_ACCOUNT.IBAN_AC_NO',
      'MOBILE_NUMBER',
      'STTM_CUSTOMER.X; DROP',
      '',
    ]) {
      assert.throws(() => sourceColumn(bad, 'OBDX_NAD_PHONE_COLUMN'), /OBDX_NAD_PHONE_COLUMN/, bad);
    }
    const sql = nadDataSql('c.UNIQUE_ID_VALUE', 'p.MOBILE_NUMBER');
    const binds = extractBindNames(sql).map((b) => b.toUpperCase());
    assert.deepEqual(binds, ['BRANCHCODE', 'ACCOUNTNO', 'CUSTOMERNO']);
    assert.deepEqual(
      binds.filter((b) => ORACLE_RESERVED_WORDS.has(b)),
      [],
    );
  });

  it('joins only the tables the settings name (no grant on STTM_CUST_PERSONAL on UAT1)', () => {
    const kycOnly = nadDataSql('c.UNIQUE_ID_VALUE', 'k.MOBILE_TEL_NO');
    assert.match(kycOnly, /LEFT JOIN STTM_KYC_RETAIL k ON k\.KYC_REF_NO = cc\.KYC_REF_NO/);
    assert.match(kycOnly, /LEFT JOIN STTM_CUSTOMER_CUSTOM cc ON cc\.CUSTOMER_NO = a\.CUST_NO/);
    assert.doesNotMatch(kycOnly, /STTM_CUST_PERSONAL/);
    const customerOnly = nadDataSql('c.UNIQUE_ID_VALUE', 'c.UNIQUE_ID_NAME');
    assert.doesNotMatch(customerOnly, /STTM_KYC_RETAIL|STTM_CUST_PERSONAL|STTM_CUSTOMER_CUSTOM/);
    assert.match(nadDataSql('p.X', 'k.Y'), /LEFT JOIN STTM_CUST_PERSONAL p/);
  });

  it('maps one row; none or several = not found', async () => {
    let rows: SqlRow[] = [];
    const seen: SqlBinds[] = [];
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (_sql: string, binds: SqlBinds) => {
        seen.push(binds);
        return rows;
      },
    };
    const source = new NadDataSource(
      db,
      'STTM_CUSTOMER.UNIQUE_ID_VALUE',
      'STTM_CUST_PERSONAL.MOBILE_NUMBER',
    );
    assert.equal(await source.load('001', 'A1', '99905904'), null);
    rows = [
      {
        CUST_AC_NO: 'A1',
        IBAN_AC_NO: IBAN,
        AC_DESC: 'TEST NAME',
        CCY: 'LYD',
        NATIONALITY: 'LY',
        NATIONAL_ID: NID,
        PHONE_NUMBER: ' 0912345678 ',
      },
    ];
    assert.deepEqual(await source.load('001', 'A1', '99905904'), {
      account: 'A1',
      iban: IBAN,
      accountName: 'TEST NAME',
      currency: 'LYD',
      nationality: 'LY',
      nationalId: NID,
      phoneNumber: '0912345678',
    });
    assert.deepEqual(seen[0], { branchCode: '001', accountNo: 'A1', customerNo: '99905904' });
  });

  it('is in the SQL catalog only when NAD is on', async () => {
    const base = {
      stagingTable: 'STTM_KYC_REIS_PAYLOAD_CUSTOM',
      inProgressStatus: 'W',
      keypersonTypeColumn: 'K',
    };
    assert.ok(!(await collectSqlCatalog(base)).some((e) => e.name === 'nad.load'));
    const on = await collectSqlCatalog({
      ...base,
      nad: {
        nationalIdColumn: 'STTM_CUSTOMER.UNIQUE_ID_VALUE',
        phoneColumn: 'STTM_CUST_PERSONAL.MOBILE_NUMBER',
      },
    });
    assert.ok(on.some((e) => e.name === 'nad.load'));
  });
});

class FakeNad implements INadClient {
  sent: NadEnrollment[] = [];
  answers: NadEnrollResult[] = [];
  lookedUp: string[] = [];
  lookups: NadLookupResult[] = [];
  async enroll(e: NadEnrollment): Promise<NadEnrollResult> {
    this.sent.push(e);
    return this.answers.shift() ?? { kind: 'ENROLLED' };
  }
  async lookupByIban(iban: string): Promise<NadLookupResult> {
    this.lookedUp.push(iban);
    return this.lookups.shift() ?? { kind: 'ERROR', code: 'NO_ANSWER_SCRIPTED' };
  }
}

describe('ObdxNadService', () => {
  let registry: InMemoryObdxAccounts;
  let nad: FakeNad;
  let row: SqlRow | null;
  let now: number;
  const db = {
    execute: async () => ({ rowsAffected: 0 }),
    query: async () => (row ? [row] : []),
  };
  const service = (overrides: Partial<ConstructorParameters<typeof ObdxNadService>[3]> = {}) =>
    new ObdxNadService(
      registry,
      new NadDataSource(db, 'STTM_CUSTOMER.UNIQUE_ID_VALUE', 'STTM_CUST_PERSONAL.MOBILE_NUMBER'),
      nad,
      {
        batchSize: 10,
        maxAttempts: 2,
        retryDelayMs: 1000,
        accountNumberFormat: 'without-branch',
        libyansOnly: true,
        institutionCode: '028',
        ...overrides,
      },
      () => now,
    );

  beforeEach(async () => {
    logs.clear();
    registry = new InMemoryObdxAccounts();
    nad = new FakeNad();
    now = 10_000;
    row = {
      CUST_AC_NO: '0019990099041103',
      IBAN_AC_NO: IBAN,
      AC_DESC: 'TEST NAME',
      CCY: 'LYD',
      NATIONALITY: 'LY',
      NATIONAL_ID: NID,
      PHONE_NUMBER: '218912345678',
    };
    await registry.recordAuthorized(
      { branch: '001', account: '0019990099041103', customerNo: '99905904' },
      new Date(1000),
    );
  });

  it('enrolls with the normalized values and never logs them', async () => {
    assert.deepEqual(await service().runOnce(), {
      enrolled: 1,
      failed: 0,
      notEligible: 0,
      rejected: 0,
      conflicts: 0,
    });
    assert.deepEqual(nad.sent[0], {
      nationalId: NID,
      phoneNumber: '0912345678',
      account: { number: '9990099041103', name: 'TEST NAME', iban: IBAN, currency: 'LYD' },
    });
    assert.equal(registry.rows.get('001/0019990099041103')?.nadStatus, 'ENROLLED');
    const text = logs.text();
    for (const secret of [NID, '0912345678', IBAN]) assert.ok(!text.includes(secret), secret);
    assert.equal(
      await service()
        .runOnce()
        .then((r) => r.enrolled),
      0,
      'done once',
    );
  });

  describe('409: verified by a lookup of the IBAN, never a success by itself', () => {
    const KEY = '001/0019990099041103';
    const mine: NadLookupResult = {
      kind: 'FOUND',
      iban: ` ${IBAN.toLowerCase()} `,
      number: '9990099041103',
      institutionCode: '028',
    };
    beforeEach(() => {
      nad.answers = [{ kind: 'ALREADY_ENROLLED', code: 'NAD-001' }];
    });

    it('this very account registered (IBAN, number, institution): ALREADY_ENROLLED', async () => {
      nad.lookups = [mine];
      assert.equal((await service().runOnce()).enrolled, 1);
      const r = registry.rows.get(KEY);
      assert.equal(r?.nadStatus, 'ALREADY_ENROLLED');
      assert.equal(r?.nadError, 'NAD-001:VERIFIED');
      assert.deepEqual(nad.lookedUp, [IBAN]);
      assert.equal(logs.of('obdx.nad.alreadyEnrolledVerified').length, 1);
    });

    it('IBAN unknown to NAD: the 409 was about something else -> NAD_CONFLICT, no retry', async () => {
      nad.lookups = [{ kind: 'NOT_FOUND' }];
      const s = service({ maxAttempts: 5 });
      assert.deepEqual(await s.runOnce(), {
        enrolled: 0,
        failed: 0,
        notEligible: 0,
        rejected: 0,
        conflicts: 1,
      });
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'NAD_CONFLICT');
      assert.equal(registry.rows.get(KEY)?.nadError, 'NAD_409_NOT_REGISTERED');
      now += 10_000_000;
      await s.runOnce();
      assert.equal(nad.sent.length, 1, 'never sent again');
    });

    it('registered with another number or another bank -> NAD_CONFLICT naming the fields', async () => {
      nad.lookups = [{ ...mine, number: '9990099049999', institutionCode: '002' }];
      await service().runOnce();
      const r = registry.rows.get(KEY);
      assert.equal(r?.nadStatus, 'NAD_CONFLICT');
      assert.equal(r?.nadError, 'NAD_409_MISMATCH:number,institution');
      const [log] = logs.of('obdx.nad.conflict');
      assert.deepEqual(log.fields, ['number', 'institution']);
    });

    it('lookup not possible: VERIFY_PENDING; later passes only look up again, never enroll', async () => {
      nad.lookups = [
        { kind: 'ERROR', code: 'ETIMEDOUT' },
        { kind: 'ERROR', code: 'HTTP_503' },
        mine,
      ];
      const s = service({ maxAttempts: 5 });
      await s.runOnce();
      let r = registry.rows.get(KEY);
      assert.equal(r?.nadStatus, 'VERIFY_PENDING');
      assert.equal(r?.nadError, 'NAD_409_UNVERIFIED:ETIMEDOUT');
      assert.ok(r?.nadNextAt);
      assert.equal((await s.runOnce()).enrolled, 0, 'waits for the delay');
      now += 1000;
      await s.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadError, 'NAD_409_UNVERIFIED:HTTP_503');
      now += 1000;
      await s.runOnce();
      r = registry.rows.get(KEY);
      assert.equal(r?.nadStatus, 'ALREADY_ENROLLED');
      assert.equal(nad.sent.length, 1, 'one enrollment only');
      assert.equal(nad.lookedUp.length, 3);
    });

    // M-1 (final review 21/12): a read failure or missing data while VERIFY_PENDING keeps VERIFY_PENDING
    it('VERIFY_PENDING then a FLEXCUBE read failure: stays VERIFY_PENDING, never enrolls again', async () => {
      nad.lookups = [{ kind: 'ERROR', code: 'ETIMEDOUT' }, mine];
      const s = service({ maxAttempts: 5 });
      await s.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'VERIFY_PENDING');
      const saved = row;
      row = null; // ACCOUNT_NOT_FOUND / a transient read problem
      now += 1000;
      await s.runOnce();
      row = saved;
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'VERIFY_PENDING');
      now += 1000;
      nad.answers = [{ kind: 'ALREADY_ENROLLED', code: 'NAD-001' }];
      await s.runOnce();
      assert.equal(nad.sent.length, 1, 'one enrollment only');
    });

    it('VERIFY_PENDING: an Oracle error, a missing IBAN, a nationality change: still VERIFY_PENDING, no enroll', async () => {
      nad.lookups = [{ kind: 'ERROR', code: 'ETIMEDOUT' }];
      const s = service({ maxAttempts: 6 });
      await s.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'VERIFY_PENDING');
      const saved = row;
      const steps: [() => void, string][] = [
        [
          () => (row = { ...saved, IBAN_AC_NO: null }),
          'NAD_409_UNVERIFIED:INVALID_DATA:account.iban',
        ],
        [() => (row = { ...saved, NATIONALITY: 'TN' }), 'NAD_409_UNVERIFIED:ETIMEDOUT'],
        [
          () => (row = { ...saved, CUST_AC_NO: 'X' }),
          'NAD_409_UNVERIFIED:INVALID_DATA:account.number',
        ],
      ];
      for (const [change, error] of steps) {
        change();
        if (error.endsWith('ETIMEDOUT')) nad.lookups = [{ kind: 'ERROR', code: 'ETIMEDOUT' }];
        now += 1000;
        await s.runOnce();
        assert.equal(registry.rows.get(KEY)?.nadStatus, 'VERIFY_PENDING', error);
        assert.equal(registry.rows.get(KEY)?.nadError, error);
      }
      assert.equal(nad.sent.length, 1, 'never enrolled again');
    });

    it('VERIFY_PENDING with a thrown read error: kept, then GAVE_UP at the last attempt', async () => {
      nad.lookups = [{ kind: 'ERROR', code: 'ETIMEDOUT' }];
      const failing = new ObdxNadService(
        registry,
        new NadDataSource(
          {
            execute: async () => ({ rowsAffected: 0 }),
            query: async () => {
              throw Object.assign(new Error('ORA-03113: end-of-file on communication channel'), {});
            },
          },
          'STTM_CUSTOMER.UNIQUE_ID_VALUE',
          'STTM_CUST_PERSONAL.MOBILE_NUMBER',
        ),
        nad,
        {
          batchSize: 10,
          maxAttempts: 3,
          retryDelayMs: 1000,
          accountNumberFormat: 'without-branch',
          libyansOnly: true,
          institutionCode: '028',
        },
        () => now,
      );
      await service({ maxAttempts: 3 }).runOnce();
      now += 1000;
      await failing.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'VERIFY_PENDING');
      assert.equal(registry.rows.get(KEY)?.nadError, 'NAD_409_UNVERIFIED:DB:ORA-03113');
      now += 1000;
      await failing.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'GAVE_UP');
      assert.equal(nad.sent.length, 1);
    });

    it('a second account of the same person: 409 + its IBAN unknown -> NAD_CONFLICT (not a success)', async () => {
      nad.lookups = [{ kind: 'NOT_FOUND' }];
      await service().runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'NAD_CONFLICT');
      assert.equal(logs.of('obdx.nad.alreadyEnrolledVerified').length, 0);
    });

    it('lookup answer with an empty account: never verified', async () => {
      nad.lookups = [{ kind: 'ERROR', code: 'LOOKUP_UNREADABLE' }];
      await service({ maxAttempts: 1 }).runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'GAVE_UP');
      assert.equal(registry.rows.get(KEY)?.nadError, 'NAD_409_UNVERIFIED:LOOKUP_UNREADABLE');
    });

    it('lookup never possible: GAVE_UP after maxAttempts, still unresolved in the error', async () => {
      nad.lookups = [
        { kind: 'ERROR', code: 'ETIMEDOUT' },
        { kind: 'ERROR', code: 'ETIMEDOUT' },
      ];
      const s = service({ maxAttempts: 2 });
      await s.runOnce();
      now += 1000;
      await s.runOnce();
      const r = registry.rows.get(KEY);
      assert.equal(r?.nadStatus, 'GAVE_UP');
      assert.equal(r?.nadError, 'NAD_409_UNVERIFIED:ETIMEDOUT');
    });

    it('an enrollment that timed out but reached NAD: the retry gets 409 and is verified', async () => {
      nad.answers = [
        { kind: 'ERROR', code: 'ETIMEDOUT' },
        { kind: 'ALREADY_ENROLLED', code: 'NAD-001' },
      ];
      nad.lookups = [mine];
      const s = service({ maxAttempts: 5 });
      await s.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'PENDING');
      now += 1000;
      await s.runOnce();
      assert.equal(registry.rows.get(KEY)?.nadStatus, 'ALREADY_ENROLLED');
    });

    it('never logs the IBAN, national id or phone, even on a conflict', async () => {
      nad.lookups = [{ ...mine, number: '1' }];
      await service().runOnce();
      for (const secret of [NID, '0912345678', IBAN])
        assert.ok(!logs.text().includes(secret), secret);
    });
  });

  it('data that breaks NAD rules is not sent; retried after the delay, then given up', async () => {
    row = { ...row, NATIONAL_ID: 'Aa752211', IBAN_AC_NO: null };
    const s = service();
    assert.deepEqual(await s.runOnce(), {
      enrolled: 0,
      failed: 1,
      notEligible: 0,
      rejected: 0,
      conflicts: 0,
    });
    assert.equal(nad.sent.length, 0);
    let r = registry.rows.get('001/0019990099041103');
    assert.equal(r?.nadStatus, 'PENDING');
    assert.equal(r?.nadError, 'INVALID_DATA:nationalId,account.iban');
    assert.deepEqual(
      await s.runOnce(),
      { enrolled: 0, failed: 0, notEligible: 0, rejected: 0, conflicts: 0 },
      'waits',
    );
    now += 1000;
    await s.runOnce();
    r = registry.rows.get('001/0019990099041103');
    assert.equal(r?.nadStatus, 'GAVE_UP');
    assert.equal(logs.of('obdx.nad.gaveUp').length, 1);
    assert.ok(!logs.text().includes('Aa752211'));
  });

  it('a corrected value is picked up by the next attempt', async () => {
    row = { ...row, PHONE_NUMBER: '021234567' };
    const s = service({ maxAttempts: 5 });
    await s.runOnce();
    row = { ...row, PHONE_NUMBER: '0922222222' };
    now += 1000;
    assert.equal((await s.runOnce()).enrolled, 1);
    assert.equal(nad.sent[0].phoneNumber, '0922222222');
  });

  it('a NAD refusal is REJECTED at once (no retry), with the code, fields and NAD messages in the log', async () => {
    nad.answers = [
      {
        kind: 'REFUSED',
        httpStatus: 422,
        code: 'VAL-101',
        fields: ['phoneNumber'],
        messages: ['phoneNumber: This phone number is belongs for another individual.'],
      },
    ];
    const s = service({ maxAttempts: 5 });
    assert.deepEqual(await s.runOnce(), {
      enrolled: 0,
      failed: 0,
      notEligible: 0,
      rejected: 1,
      conflicts: 0,
    });
    const r = registry.rows.get('001/0019990099041103');
    assert.equal(r?.nadStatus, 'REJECTED');
    assert.equal(r?.nadError, 'VAL-101:phoneNumber');
    assert.equal(r?.nadNextAt, null);
    const [log] = logs.of('obdx.nad.rejected');
    assert.deepEqual(log.messages, [
      'phoneNumber: This phone number is belongs for another individual.',
    ]);
    now += 1000;
    assert.deepEqual(
      await s.runOnce(),
      { enrolled: 0, failed: 0, notEligible: 0, rejected: 0, conflicts: 0 },
      'not retried',
    );
    assert.equal(nad.sent.length, 1);
    assert.ok(!logs.text().includes('0912345678'));
  });

  it('a gateway error keeps its code and is retried', async () => {
    nad.answers = [{ kind: 'ERROR', code: 'HTTP_503' }];
    const s = service({ maxAttempts: 5 });
    await s.runOnce();
    assert.equal(registry.rows.get('001/0019990099041103')?.nadError, 'HTTP_503');
    now += 1000;
    await s.runOnce();
    assert.equal(registry.rows.get('001/0019990099041103')?.nadAttempts, 2);
  });

  it('not Libyan: NOT_ELIGIBLE, nothing sent (unless the rule is off)', async () => {
    row = { ...row, NATIONALITY: 'EG' };
    assert.deepEqual(await service().runOnce(), {
      enrolled: 0,
      failed: 0,
      notEligible: 1,
      rejected: 0,
      conflicts: 0,
    });
    assert.equal(nad.sent.length, 0);
    assert.equal(registry.rows.get('001/0019990099041103')?.nadStatus, 'NOT_ELIGIBLE');
  });

  it('an account missing in FLEXCUBE or a database error is a failure, retried', async () => {
    row = null;
    await service({ maxAttempts: 5 }).runOnce();
    assert.equal(registry.rows.get('001/0019990099041103')?.nadError, 'ACCOUNT_NOT_FOUND');
  });
});

describe('obdx_account repository (TypeORM on the migrations) behaves like the test fake', () => {
  const impls: {
    name: string;
    open(): Promise<{ repo: IObdxAccountRepository; close(): Promise<void> }>;
  }[] = [
    {
      name: 'TypeOrmObdxAccountRepository',
      async open() {
        const ds = new DataSource({
          type: 'better-sqlite3',
          database: ':memory:',
          entities: ENTITIES,
          migrations: MIGRATIONS,
          synchronize: false,
          logging: false,
        });
        await ds.initialize();
        await ds.runMigrations();
        return { repo: new TypeOrmObdxAccountRepository(ds), close: () => ds.destroy() };
      },
    },
    {
      name: 'InMemoryObdxAccounts',
      async open() {
        return { repo: new InMemoryObdxAccounts(), close: async () => undefined };
      },
    },
  ];
  for (const impl of impls) {
    it(`${impl.name}: insert once, due list, outcome`, async () => {
      const { repo, close } = await impl.open();
      try {
        const a = { branch: '001', account: 'ACC1', customerNo: 'C1' };
        await repo.recordAuthorized(a, new Date(1000));
        await repo.recordAuthorized({ ...a, customerNo: 'OTHER' }, new Date(5000));
        await repo.recordAuthorized(
          { branch: '002', account: 'ACC2', customerNo: 'C2' },
          new Date(2000),
        );
        let due = await repo.findNadDue(new Date(10_000), 10);
        assert.deepEqual(
          due.map((r) => [r.accountKey, r.customerNo, r.nadStatus]),
          [
            ['001/ACC1', 'C1', 'PENDING'],
            ['002/ACC2', 'C2', 'PENDING'],
          ],
        );
        await repo.recordNad(
          '001/ACC1',
          { status: 'PENDING', attempts: 1, nextAt: new Date(20_000), error: 'HTTP_503' },
          new Date(10_000),
        );
        await repo.recordNad(
          '002/ACC2',
          { status: 'ENROLLED', attempts: 1, nextAt: null, error: null },
          new Date(10_000),
        );
        due = await repo.findNadDue(new Date(15_000), 10);
        assert.deepEqual(due, [], 'waits until nextAt; ENROLLED is done');
        due = await repo.findNadDue(new Date(20_000), 10);
        assert.equal(due.length, 1);
        assert.equal(due[0].nadAttempts, 1);
        assert.equal(due[0].nadError, 'HTTP_503');
        assert.equal(due[0].smsStatus, 'NOT_SENT');
        assert.equal((await repo.findNadDue(new Date(20_000), 0)).length, 0);
        await repo.recordNad(
          '001/ACC1',
          { status: 'VERIFY_PENDING', attempts: 2, nextAt: new Date(30_000), error: 'NAD_409_X' },
          new Date(20_000),
        );
        await repo.recordAuthorized(
          { branch: '003', account: 'ACC3', customerNo: 'C3' },
          new Date(3000),
        );
        await repo.recordNad(
          '003/ACC3',
          { status: 'NAD_CONFLICT', attempts: 1, nextAt: null, error: 'NAD_409_NOT_REGISTERED' },
          new Date(20_000),
        );
        due = await repo.findNadDue(new Date(30_000), 10);
        assert.deepEqual(
          due.map((r) => [r.accountKey, r.nadStatus]),
          [['001/ACC1', 'VERIFY_PENDING']],
          'VERIFY_PENDING is due again, NAD_CONFLICT never',
        );
      } finally {
        await close();
      }
    });
  }
});

describe('NAD settings', () => {
  it('off by default; on needs OBDX authorization, https URL, key, national id column', () => {
    const off = loadConfiguration({});
    assert.equal(off.nad.enabled, false);
    assert.equal(off.nad.phoneColumn, 'STTM_KYC_RETAIL.MOBILE_TEL_NO');
    assert.equal(off.nad.accountNumberFormat, 'full');
    assert.equal(off.nad.libyansOnly, true);

    const env = {
      OBDX_NAD_ENABLED: 'true',
      NAD_BASE_URL: 'http://plain',
      NAD_API_KEY: 'secret-key',
    };
    const cfg = loadConfiguration(env);
    const problems = nadConfigProblems(cfg.nad, cfg.obdxAuth);
    assert.equal(problems.length, 3);
    assert.ok(problems.every((p) => !p.includes('secret-key')));
    assert.throws(
      () =>
        createObdxAccountAuth(
          null,
          cfg.obdxAuth,
          'STTM_KYC_REIS_PAYLOAD_CUSTOM',
          new InMemoryObdxAccounts(),
          cfg.nad,
        ),
      ObdxAuthConfigError,
    );

    const good = loadConfiguration({
      ...env,
      NAD_BASE_URL: 'https://naduat.example',
      OBDX_AUTH_ENABLED: 'true',
      OBDX_AUTH_SERVICE_URL: 'http://10.0.0.1:9005/FCUBSIAService/FCUBSIAService',
      OBDX_AUTH_USER_ID: 'KYCCHECKER',
      OBDX_NAD_NATIONAL_ID_COLUMN: 'STTM_CUSTOMER.UNIQUE_ID_VALUE',
      OBDX_NAD_ACCOUNT_NUMBER_FORMAT: 'without-branch',
    });
    assert.deepEqual(nadConfigProblems(good.nad, good.obdxAuth), []);
    const db = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    assert.ok(
      createObdxAccountAuth(
        db,
        good.obdxAuth,
        'STTM_KYC_REIS_PAYLOAD_CUSTOM',
        new InMemoryObdxAccounts(),
        good.nad,
      ),
    );
    const bad = loadConfiguration({
      ...env,
      OBDX_NAD_ACCOUNT_NUMBER_FORMAT: 'x',
      OBDX_NAD_PHONE_COLUMN: 'X',
    });
    assert.ok(
      nadConfigProblems(bad.nad, bad.obdxAuth).some((p) =>
        p.includes('OBDX_NAD_ACCOUNT_NUMBER_FORMAT'),
      ),
    );
    assert.ok(
      nadConfigProblems(bad.nad, bad.obdxAuth).some((p) => p.includes('OBDX_NAD_PHONE_COLUMN')),
    );
  });
});
