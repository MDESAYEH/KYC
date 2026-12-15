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
  interpretNadAnswer,
  nadAccountNumber,
  NadClient,
  NadEnrollment,
  NadEnrollResult,
  nadIban,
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
const IBAN = 'LY83002048000020100120361';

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
    assert.equal(nadAccountNumber('0010660059041103', '001', 'full'), null, '16 digits');
    assert.equal(nadAccountNumber('0010660059041103', '001', 'without-branch'), '0660059041103');
    assert.equal(nadAccountNumber('0660059041', '001', 'full'), '0660059041');
    assert.equal(nadAccountNumber('ABC0059041103', '001', 'full'), null);
  });

  it('iban: LY, spaces removed', () => {
    assert.equal(nadIban('ly83 0020 4800 0020 1001 2036 1'), IBAN);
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
      account: { number: '0660059041103', name: 'TEST', iban: IBAN },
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
        'nationalId: The national id field must be 12 digits.',
        'nationalId: Id # is unknown.',
        'phoneNumber: This phone number is belongs for another individual.',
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
    assert.equal(await source.load('001', 'A1', '00005904'), null);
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
    assert.deepEqual(await source.load('001', 'A1', '00005904'), {
      account: 'A1',
      iban: IBAN,
      accountName: 'TEST NAME',
      currency: 'LYD',
      nationality: 'LY',
      nationalId: NID,
      phoneNumber: '0912345678',
    });
    assert.deepEqual(seen[0], { branchCode: '001', accountNo: 'A1', customerNo: '00005904' });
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
  async enroll(e: NadEnrollment): Promise<NadEnrollResult> {
    this.sent.push(e);
    return this.answers.shift() ?? { kind: 'ENROLLED' };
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
      CUST_AC_NO: '0010660059041103',
      IBAN_AC_NO: IBAN,
      AC_DESC: 'TEST NAME',
      CCY: 'LYD',
      NATIONALITY: 'LY',
      NATIONAL_ID: NID,
      PHONE_NUMBER: '218912345678',
    };
    await registry.recordAuthorized(
      { branch: '001', account: '0010660059041103', customerNo: '00005904' },
      new Date(1000),
    );
  });

  it('enrolls with the normalized values and never logs them', async () => {
    assert.deepEqual(await service().runOnce(), {
      enrolled: 1,
      failed: 0,
      notEligible: 0,
      rejected: 0,
    });
    assert.deepEqual(nad.sent[0], {
      nationalId: NID,
      phoneNumber: '0912345678',
      account: { number: '0660059041103', name: 'TEST NAME', iban: IBAN, currency: 'LYD' },
    });
    assert.equal(registry.rows.get('001/0010660059041103')?.nadStatus, 'ENROLLED');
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

  it('409 closes the account like a success', async () => {
    nad.answers = [{ kind: 'ALREADY_ENROLLED', code: 'NAD-001' }];
    await service().runOnce();
    const r = registry.rows.get('001/0010660059041103');
    assert.equal(r?.nadStatus, 'ALREADY_ENROLLED');
    assert.equal(r?.nadError, 'NAD-001');
  });

  it('data that breaks NAD rules is not sent; retried after the delay, then given up', async () => {
    row = { ...row, NATIONAL_ID: 'Aa752211', IBAN_AC_NO: null };
    const s = service();
    assert.deepEqual(await s.runOnce(), { enrolled: 0, failed: 1, notEligible: 0, rejected: 0 });
    assert.equal(nad.sent.length, 0);
    let r = registry.rows.get('001/0010660059041103');
    assert.equal(r?.nadStatus, 'PENDING');
    assert.equal(r?.nadError, 'INVALID_DATA:nationalId,account.iban');
    assert.deepEqual(
      await s.runOnce(),
      { enrolled: 0, failed: 0, notEligible: 0, rejected: 0 },
      'waits',
    );
    now += 1000;
    await s.runOnce();
    r = registry.rows.get('001/0010660059041103');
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
    assert.deepEqual(await s.runOnce(), { enrolled: 0, failed: 0, notEligible: 0, rejected: 1 });
    const r = registry.rows.get('001/0010660059041103');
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
      { enrolled: 0, failed: 0, notEligible: 0, rejected: 0 },
      'not retried',
    );
    assert.equal(nad.sent.length, 1);
    assert.ok(!logs.text().includes('0912345678'));
  });

  it('a gateway error keeps its code and is retried', async () => {
    nad.answers = [{ kind: 'ERROR', code: 'HTTP_503' }];
    const s = service({ maxAttempts: 5 });
    await s.runOnce();
    assert.equal(registry.rows.get('001/0010660059041103')?.nadError, 'HTTP_503');
    now += 1000;
    await s.runOnce();
    assert.equal(registry.rows.get('001/0010660059041103')?.nadAttempts, 2);
  });

  it('not Libyan: NOT_ELIGIBLE, nothing sent (unless the rule is off)', async () => {
    row = { ...row, NATIONALITY: 'EG' };
    assert.deepEqual(await service().runOnce(), {
      enrolled: 0,
      failed: 0,
      notEligible: 1,
      rejected: 0,
    });
    assert.equal(nad.sent.length, 0);
    assert.equal(registry.rows.get('001/0010660059041103')?.nadStatus, 'NOT_ELIGIBLE');
  });

  it('an account missing in FLEXCUBE or a database error is a failure, retried', async () => {
    row = null;
    await service({ maxAttempts: 5 }).runOnce();
    assert.equal(registry.rows.get('001/0010660059041103')?.nadError, 'ACCOUNT_NOT_FOUND');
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
