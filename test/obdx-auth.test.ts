import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { logs } from './support/logs';
import { InMemoryObdxAccounts } from './support/in-memory-obdx-accounts';
import { loadConfiguration } from '../src/config/configuration';
import { SqlBinds, SqlRow } from '../src/flexcube/staging/flexcube-staging';
import { extractBindNames, ORACLE_RESERVED_WORDS } from '../src/flexcube/staging/sql-binds';
import {
  AuthorizeAccountRequest,
  AuthorizeAccountResult,
  buildAuthorizeAccountRequest,
  FcubsIaClient,
  FcubsIaTransportError,
  IFcubsIaClient,
  parseAuthorizeAccountResponse,
} from '../src/obdx-auth/fcubs-ia.client';
import { ObdxAccountAuthService } from '../src/obdx-auth/obdx-account-auth.service';
import { ObdxAccountSource, pendingObdxAccountsSql } from '../src/obdx-auth/obdx-account.source';
import {
  createObdxAccountAuth,
  ObdxAuthConfigError,
  obdxAuthConfigProblems,
} from '../src/obdx-auth/obdx-auth.module';
import { collectSqlCatalog } from '../src/tools/sql-catalog';

const STAGING = 'STTM_KYC_REIS_PAYLOAD_CUSTOM';

const request: AuthorizeAccountRequest = {
  source: 'FCAT',
  userId: 'KYCCHECKER',
  msgId: '11111111-2222-4333-8444-555555555555',
  branch: '001',
  account: '0010000123456',
  modNo: 1,
};

const response = (stat: string, extra = ''): string =>
  `<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>` +
  `<AUTHORIZEIACUSTACC_IOPK_RES xmlns="http://fcubs.ofss.com/service/FCUBSIAService">` +
  `<FCUBS_HEADER><SOURCE>FCAT</SOURCE><UBSCOMP>FCUBS</UBSCOMP><MSGSTAT>${stat}</MSGSTAT></FCUBS_HEADER>` +
  `<FCUBS_BODY>${extra}</FCUBS_BODY></AUTHORIZEIACUSTACC_IOPK_RES></S:Body></S:Envelope>`;

describe('FCUBSIAService AuthorizeIACustAcc', () => {
  it('builds the IO request in the XSD order, escaped', () => {
    const xml = buildAuthorizeAccountRequest({ ...request, entity: 'ENTITY_ID1', account: 'A<&>' });
    assert.match(xml, /<fcub:AUTHORIZEIACUSTACC_IOPK_REQ>/);
    const order = [
      'SOURCE',
      'UBSCOMP',
      'MSGID',
      'USERID',
      'ENTITY',
      'BRANCH',
      'SERVICE',
      'OPERATION',
    ];
    const at = order.map((t) => xml.indexOf(`<fcub:${t}>`));
    assert.ok(
      at.every((p, i) => p > 0 && (i === 0 || p > at[i - 1])),
      'header order',
    );
    const body = ['BRN', 'ACC', 'MODNO'].map((t) => xml.indexOf(`<fcub:${t}>`));
    assert.ok(body[0] < body[1] && body[1] < body[2], 'body order');
    assert.match(xml, /<fcub:ACC>A&lt;&amp;&gt;<\/fcub:ACC>/);
    assert.match(xml, /<fcub:OPERATION>AuthorizeIACustAcc<\/fcub:OPERATION>/);
    assert.match(xml, /<fcub:Cust-Account-IO>/);
  });

  it('leaves optional elements out', () => {
    const xml = buildAuthorizeAccountRequest({ ...request, modNo: null });
    assert.doesNotMatch(xml, /ENTITY|MODNO/);
  });

  it('reads MSGSTAT, errors and warnings whatever the prefixes', () => {
    assert.deepEqual(parseAuthorizeAccountResponse(response('SUCCESS')), {
      status: 'SUCCESS',
      errors: [],
      warnings: [],
    });
    const failed = parseAuthorizeAccountResponse(
      response(
        'FAILURE',
        '<FCUBS_ERROR_RESP><ERROR><ECODE>ST-AUTH-01</ECODE><EDESC>Record already authorized</EDESC></ERROR></FCUBS_ERROR_RESP>' +
          '<FCUBS_WARNING_RESP><WARNING><WCODE>W-1</WCODE><WDESC>w</WDESC></WARNING></FCUBS_WARNING_RESP>',
      ),
    );
    assert.equal(failed.status, 'FAILURE');
    assert.deepEqual(failed.errors, [
      { code: 'ST-AUTH-01', description: 'Record already authorized' },
    ]);
    assert.deepEqual(failed.warnings, [{ code: 'W-1', description: 'w' }]);
    const prefixed = parseAuthorizeAccountResponse(
      '<a:Envelope><a:Body><b:MSGSTAT>WARNING</b:MSGSTAT></a:Body></a:Envelope>',
    );
    assert.equal(prefixed.status, 'WARNING');
    assert.equal(parseAuthorizeAccountResponse('<Envelope/>').status, 'UNKNOWN');
    const fault = parseAuthorizeAccountResponse(
      '<S:Envelope><S:Body><S:Fault><faultcode>S:Server</faultcode><faultstring>bad &amp; wrong</faultstring></S:Fault></S:Body></S:Envelope>',
    );
    assert.equal(fault.status, 'FAULT');
    assert.deepEqual(fault.errors[0], { code: 'SOAP_FAULT', description: 'bad & wrong' });
  });

  it('client: posts SOAP, reads a fault body on HTTP 500, throws on a non-SOAP answer', async () => {
    const calls: Record<string, unknown>[] = [];
    let next: { status: number; data: string } = { status: 200, data: response('SUCCESS') };
    const http = {
      request: async (cfg: Record<string, unknown>) => {
        calls.push(cfg);
        if (cfg.validateStatus && !(cfg.validateStatus as (s: number) => boolean)(next.status)) {
          throw new Error('status');
        }
        return next;
      },
    };
    const client = new FcubsIaClient(
      'http://fcubs:9005/FCUBSIAService/FCUBSIAService',
      1000,
      http as never,
    );
    assert.equal((await client.authorizeAccount(request)).status, 'SUCCESS');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://fcubs:9005/FCUBSIAService/FCUBSIAService');
    assert.match(String((calls[0].headers as Record<string, string>)['Content-Type']), /text\/xml/);
    next = {
      status: 500,
      data: '<S:Envelope><S:Body><S:Fault><faultstring>x</faultstring></S:Fault></S:Body></S:Envelope>',
    };
    assert.equal((await client.authorizeAccount(request)).status, 'FAULT');
    next = { status: 502, data: '<html>Bad gateway</html>' };
    await assert.rejects(client.authorizeAccount(request), (e: unknown) => {
      assert.ok(e instanceof FcubsIaTransportError);
      assert.equal(e.code, 'HTTP_502');
      return true;
    });
    const down = new FcubsIaClient('http://x', 1000, {
      request: async () => {
        throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
      },
    } as never);
    await assert.rejects(down.authorizeAccount(request), (e: unknown) => {
      assert.ok(e instanceof FcubsIaTransportError);
      assert.equal(e.code, 'ECONNREFUSED');
      return true;
    });
  });
});

describe('OBDX account query', () => {
  it('binds are named, never reserved words, and the staging table is the only text placed in the SQL', () => {
    const sql = pendingObdxAccountsSql(STAGING);
    const binds = extractBindNames(sql).map((n) => n.toUpperCase());
    assert.deepEqual(
      binds.filter((b) => ORACLE_RESERVED_WORDS.has(b)),
      [],
    );
    for (const needed of [
      'FUNCTIONID',
      'KEYPATTERN',
      'NEWACTION',
      'UNAUTHSTAT',
      'MAKERID',
      'CLEANSTATUS',
      'PICKEDSTATUS',
      'MAXROWS',
    ]) {
      assert.ok(binds.includes(needed), needed);
    }
    // an unauthorized new account exists only in the maintenance log (Finexta, UAT1 99905904)
    assert.match(sql, /FROM STTB_RECORD_LOG r/);
    assert.doesNotMatch(sql, /STTM_CUST_ACCOUNT a/);
    assert.match(sql, /r\.CHAR_FLD_2 AS CUST_AC_NO/);
    assert.match(sql, /r\.CHAR_FLD_4 AS CUST_NO/);
    assert.match(sql, /ACTION_CODE = :newAction/, 'new accounts only');
    assert.match(
      sql,
      /SELECT MAX\(x\.MOD_NO\) FROM STTB_RECORD_LOG x/,
      'latest record of the account',
    );
    assert.match(sql, /SELECT MAX\(y\.SEQ_NO\)/, 'only the latest SEQ_NO counts');
  });

  it('limited to the configured branches, one bind each', async () => {
    assert.doesNotMatch(pendingObdxAccountsSql(STAGING), /BRANCH_CODE IN/);
    const sql = pendingObdxAccountsSql(STAGING, 2);
    assert.match(sql, /r\.BRANCH_CODE IN \(:branch0, :branch1\)/);
    const seen: SqlBinds[] = [];
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (_sql: string, binds: SqlBinds): Promise<SqlRow[]> => {
        seen.push(binds);
        return [];
      },
    };
    await new ObdxAccountSource(db, STAGING, 'FCATOP', ['001', '002']).findPending(5);
    assert.equal(seen[0].branch0, '001');
    assert.equal(seen[0].branch1, '002');
    const cfg = loadConfiguration({ OBDX_AUTH_BRANCHES: ' 001, ,002 ' }).obdxAuth;
    assert.deepEqual(cfg.branches, ['001', '002']);
    assert.ok(
      obdxAuthConfigProblems({ ...cfg, branches: ['1;DROP'] }).some((p) =>
        p.includes('OBDX_AUTH_BRANCHES'),
      ),
    );
  });

  it('source maps rows and sends the binds', async () => {
    const seen: SqlBinds[] = [];
    const db = {
      execute: async () => ({ rowsAffected: 0 }),
      query: async (_sql: string, binds: SqlBinds): Promise<SqlRow[]> => {
        seen.push(binds);
        return [
          { BRANCH_CODE: '001', CUST_AC_NO: '0010000123456 ', MOD_NO: 2, CUST_NO: '99905903' },
          { BRANCH_CODE: '004', CUST_AC_NO: '0040000000001', MOD_NO: null, CUST_NO: '99905904' },
        ];
      },
    };
    const rows = await new ObdxAccountSource(db, STAGING, 'FCATOP').findPending(5);
    assert.deepEqual(rows, [
      { branch: '001', account: '0010000123456', modNo: 2, customerNo: '99905903' },
      { branch: '004', account: '0040000000001', modNo: null, customerNo: '99905904' },
    ]);
    assert.deepEqual(seen[0], {
      functionId: 'IADCUSAC',
      keyPattern: '%STTM_CUST_ACCOUNT~%',
      newAction: 'NEW',
      unauthStat: 'U',
      makerId: 'FCATOP',
      cleanStatus: 'CLEAN',
      pickedStatus: 'P',
      maxRows: 5,
    });
  });

  it('the SQL catalog lists it only when OBDX authorization is on', async () => {
    const base = {
      stagingTable: STAGING,
      inProgressStatus: 'W',
      keypersonTypeColumn: 'KYC_KEYPERSON_TYPE',
    };
    assert.ok(!(await collectSqlCatalog(base)).some((e) => e.name === 'obdx.findPending'));
    const on = await collectSqlCatalog({ ...base, obdxAuth: { makerId: 'FCATOP' } });
    assert.ok(on.some((e) => e.name === 'obdx.findPending' && e.kind === 'query'));
  });
});

class FakeAccounts {
  rows = [{ branch: '001', account: 'ACC1', modNo: 1, customerNo: '99905903' }];
  async findPending(): Promise<typeof this.rows> {
    return this.rows;
  }
}

class FakeClient implements IFcubsIaClient {
  requests: AuthorizeAccountRequest[] = [];
  answers: (AuthorizeAccountResult | Error)[] = [];
  async authorizeAccount(r: AuthorizeAccountRequest): Promise<AuthorizeAccountResult> {
    this.requests.push(r);
    const next = this.answers.shift() ?? { status: 'SUCCESS', errors: [], warnings: [] };
    if (next instanceof Error) throw next;
    return next;
  }
}

describe('ObdxAccountAuthService', () => {
  let accounts: FakeAccounts;
  let client: FakeClient;
  let now: number;
  const options = {
    source: 'FCAT',
    userId: 'KYCCHECKER',
    batchSize: 20,
    maxAttempts: 2,
    retryDelayMs: 1000,
  };
  let registry: InMemoryObdxAccounts;
  const service = () =>
    new ObdxAccountAuthService(accounts as never, client, options, registry, null, null, () => now);

  beforeEach(() => {
    logs.clear();
    accounts = new FakeAccounts();
    client = new FakeClient();
    registry = new InMemoryObdxAccounts();
    now = 0;
  });

  it('authorizes with the checker user and logs it', async () => {
    assert.deepEqual(await service().runOnce(), { authorized: 1, failed: 0, skipped: 0 });
    assert.equal(client.requests[0].userId, 'KYCCHECKER');
    assert.equal(client.requests[0].source, 'FCAT');
    assert.equal(client.requests[0].branch, '001');
    assert.equal(client.requests[0].account, 'ACC1');
    assert.equal(client.requests[0].modNo, 1);
    assert.equal(logs.of('obdx.account.authorized').length, 1);
    assert.equal(registry.rows.get('001/ACC1')?.nadStatus, 'PENDING', 'recorded for NAD');
    assert.equal(registry.rows.get('001/ACC1')?.customerNo, '99905903');
  });

  it('a failure waits retryDelayMs, then gives up after maxAttempts', async () => {
    const s = service();
    const failure: AuthorizeAccountResult = {
      status: 'FAILURE',
      errors: [{ code: 'E1', description: 'refused' }],
      warnings: [],
    };
    client.answers = [failure, new FcubsIaTransportError('ECONNREFUSED')];
    assert.deepEqual(await s.runOnce(), { authorized: 0, failed: 1, skipped: 0 });
    assert.deepEqual(await s.runOnce(), { authorized: 0, failed: 0, skipped: 1 }, 'waits');
    now = 1000;
    assert.deepEqual(await s.runOnce(), { authorized: 0, failed: 1, skipped: 0 });
    now = 100_000;
    assert.deepEqual(await s.runOnce(), { authorized: 0, failed: 0, skipped: 1 }, 'gave up');
    assert.equal(client.requests.length, 2);
    assert.equal(logs.of('obdx.account.authorizeFailed')[0].errors?.toString(), 'E1: refused');
    assert.equal(logs.of('obdx.account.authorizeGaveUp')[0].error, 'ECONNREFUSED');
  });

  it('WARNING is not a success; a new MOD_NO or a vanished account starts over', async () => {
    const s = service();
    client.answers = [
      { status: 'WARNING', errors: [], warnings: [] },
      { status: 'FAILURE', errors: [], warnings: [] },
    ];
    await s.runOnce();
    now = 1000;
    await s.runOnce(); // second failure: given up for MOD_NO 1
    accounts.rows = [{ ...accounts.rows[0], modNo: 2 }];
    assert.deepEqual(await s.runOnce(), { authorized: 1, failed: 0, skipped: 0 }, 'new MOD_NO');
    accounts.rows = [];
    assert.deepEqual(await s.runOnce(), { authorized: 0, failed: 0, skipped: 0 });
  });
});

describe('OBDX authorization settings', () => {
  it('off by default; when on, the URL and the authorizing user are required (FCATOP allowed)', () => {
    const off = loadConfiguration({});
    assert.equal(off.obdxAuth.enabled, false);
    assert.equal(off.obdxAuth.source, 'FCAT');
    assert.equal(off.obdxAuth.makerId, 'FCATOP');
    assert.equal(
      createObdxAccountAuth(null, off.obdxAuth, STAGING, new InMemoryObdxAccounts()),
      null,
    );

    const on = loadConfiguration({
      OBDX_AUTH_ENABLED: 'true',
      OBDX_AUTH_SERVICE_URL: 'not-a-url',
    }).obdxAuth;
    const problems = obdxAuthConfigProblems(on);
    assert.equal(problems.length, 2, 'URL and user');
    assert.ok(
      problems.every((p) => !p.includes('not-a-url')),
      'names variables, never values',
    );
    assert.throws(
      () => createObdxAccountAuth(null, on, STAGING, new InMemoryObdxAccounts()),
      ObdxAuthConfigError,
    );
    const db = { execute: async () => ({ rowsAffected: 0 }), query: async () => [] };
    assert.throws(
      () => createObdxAccountAuth(db, on, STAGING, new InMemoryObdxAccounts()),
      ObdxAuthConfigError,
    );
    const good = loadConfiguration({
      OBDX_AUTH_ENABLED: 'true',
      OBDX_AUTH_SERVICE_URL: 'http://10.0.0.1:9005/FCUBSIAService/FCUBSIAService',
      OBDX_AUTH_USER_ID: 'FCATOP',
    }).obdxAuth;
    assert.deepEqual(
      obdxAuthConfigProblems(good),
      [],
      'the maker FCATOP may authorize (bank, 14/12)',
    );
    assert.ok(
      createObdxAccountAuth(db, good, STAGING, new InMemoryObdxAccounts()) instanceof
        ObdxAccountAuthService,
    );
  });
});
