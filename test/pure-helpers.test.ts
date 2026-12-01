import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './support/logs';
import {
  InvalidFieldValueError,
  MissingRequiredFieldError,
  SourceOfIncomeRuleNotConfiguredError,
} from '../src/canonical/transformation.errors';
import { KycRequestStatus } from '../src/common/kyc-status';
import { parseStrictNumber } from '../src/common/strict-number';
import { oraCode, oracleErrorCode } from '../src/flexcube/oracle-error';
import { readyCustomersSql } from '../src/flexcube/source/customer-trigger.source';
import { normalizeSyncStartDate } from '../src/flexcube/source/flexcube-kyc-source';
import {
  assertSafeColumnName,
  assertSafeTableName,
  isUniqueViolation,
  stagingWordFor,
  toStagingFinalStatus,
} from '../src/flexcube/staging/flexcube-staging';
import {
  assertValidBinds,
  extractBindNames,
  InvalidSqlBindsError,
} from '../src/flexcube/staging/sql-binds';
import { assertSafeStatusCode } from '../src/flexcube/staging/staging-submission.repository';
import {
  classifyPreReisFailure,
  classifyReisFailure,
  FailureClassification,
} from '../src/kyc/kyc-failure.classifier';
import {
  ReferenceMappingType,
  UnmappedReferenceValueError,
} from '../src/mapping/reference-mapping';
import { CifIdentityError } from '../src/reis/cif-identity';
import { summarizeReisHttpErrorResponse } from '../src/reis/reis-error-response';
import {
  parseAuthResponse,
  parseJsonBody,
  parseOnboardingResponse,
} from '../src/reis/reis-response.parser';
import { ReisFinalStatus, ReisOnboardingStatus } from '../src/reis/reis-status';
import {
  ReisAuthenticationError,
  ReisClientError,
  ReisHttpStatusError,
  ReisMalformedResponseError,
  ReisNetworkError,
  ReisTimeoutError,
  ReisUnsupportedStatusError,
} from '../src/reis/reis.errors';

const { FAILED_RETRYABLE, FAILED_PERMANENT, DELIVERY_UNCERTAIN, VALIDATION_FAILED } =
  KycRequestStatus;

/** A REIS client error of a category added after this classifier was written. */
class FutureReisError extends ReisClientError {
  readonly category = 'FUTURE_CATEGORY' as unknown as ReisClientError['category'];
}

describe('classifyReisFailure', () => {
  const cases: [string, ReisClientError, Omit<FailureClassification, 'message'>, string][] = [
    // authenticate: never delivered an onboarding request, always retryable
    [
      'authenticate 401',
      new ReisAuthenticationError('authenticate', 401),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_REJECTED',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS rejected authentication during authenticate (HTTP 401)',
    ],
    [
      'authenticate timeout',
      new ReisTimeoutError('authenticate', 5000),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_TIMEOUT',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS authenticate timed out after 5000 ms',
    ],
    [
      'authenticate network failure (even if it may have reached REIS)',
      new ReisNetworkError('authenticate', 'ECONNRESET', true),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_NETWORK_ERROR',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS authenticate network failure (ECONNRESET)',
    ],
    [
      'authenticate HTTP 500',
      new ReisHttpStatusError('authenticate', 500, undefined, {
        body: 'error=down',
        truncated: false,
      }),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_HTTP_ERROR',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS authenticate returned HTTP 500',
    ],
    [
      'authenticate malformed answer',
      new ReisMalformedResponseError('authenticate', 'missing or blank "token" field'),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_MALFORMED_RESPONSE',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'Malformed REIS authenticate response: missing or blank "token" field',
    ],
    [
      'authenticate, any other category',
      new ReisUnsupportedStatusError('authenticate', 'ODD'),
      {
        stage: 'REIS_AUTHENTICATE',
        code: 'REIS_AUTH_FAILED',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS authenticate returned an unsupported status',
    ],
    // onboarding
    [
      'onboarding 403 (token refused, not the customer)',
      new ReisAuthenticationError('searchOnboardCustomer', 403),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_AUTH_REJECTED',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: true,
      },
      'REIS rejected authentication during searchOnboardCustomer (HTTP 403)',
    ],
    [
      'onboarding timeout',
      new ReisTimeoutError('searchOnboardCustomer', 30000),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_TIMEOUT',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer timed out after 30000 ms',
    ],
    [
      'onboarding network failure before sending',
      new ReisNetworkError('searchOnboardCustomer', 'ECONNREFUSED', false),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_NETWORK_ERROR',
        persist: FAILED_RETRYABLE,
        requestMayHaveReachedReis: false,
      },
      'REIS searchOnboardCustomer network failure (ECONNREFUSED)',
    ],
    [
      'onboarding network failure that may have reached REIS',
      new ReisNetworkError('searchOnboardCustomer', 'ECONNRESET', true),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_NETWORK_ERROR',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer network failure (ECONNRESET)',
    ],
    [
      'onboarding HTTP 422 carries REIS reason',
      new ReisHttpStatusError('searchOnboardCustomer', 422, 'c1', {
        body: 'code=E42; message=bad data',
        truncated: false,
      }),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_HTTP_ERROR',
        persist: FAILED_PERMANENT,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer returned HTTP 422: code=E42; message=bad data',
    ],
    [
      'onboarding HTTP 400 without a reason',
      new ReisHttpStatusError('searchOnboardCustomer', 400),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_HTTP_ERROR',
        persist: FAILED_PERMANENT,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer returned HTTP 400',
    ],
    [
      'onboarding HTTP 429 is treated like a data refusal (permanent)',
      new ReisHttpStatusError('searchOnboardCustomer', 429, undefined, {
        body: '',
        truncated: false,
      }),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_HTTP_ERROR',
        persist: FAILED_PERMANENT,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer returned HTTP 429',
    ],
    [
      'onboarding HTTP 500',
      new ReisHttpStatusError('searchOnboardCustomer', 500, undefined, {
        body: 'x=1',
        truncated: false,
      }),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_HTTP_5XX',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer returned HTTP 500',
    ],
    [
      'onboarding malformed answer',
      new ReisMalformedResponseError('searchOnboardCustomer', 'body is not valid JSON'),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_MALFORMED_RESPONSE',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'Malformed REIS searchOnboardCustomer response: body is not valid JSON',
    ],
    [
      'onboarding unsupported status',
      new ReisUnsupportedStatusError('searchOnboardCustomer', 'MAYBE'),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_UNSUPPORTED_STATUS',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer returned an unsupported status',
    ],
    [
      'onboarding failure of a category this code does not know yet',
      new FutureReisError(
        'searchOnboardCustomer',
        'REIS searchOnboardCustomer failed in a new way',
      ),
      {
        stage: 'REIS_ONBOARDING',
        code: 'REIS_ONBOARDING_FAILED',
        persist: DELIVERY_UNCERTAIN,
        requestMayHaveReachedReis: true,
      },
      'REIS searchOnboardCustomer failed in a new way',
    ],
  ];

  for (const [name, error, expected, message] of cases) {
    it(name, () => {
      assert.deepEqual(classifyReisFailure(error), { ...expected, message });
    });
  }
});

describe('classifyPreReisFailure', () => {
  const validation = (code: string, message: string): FailureClassification => ({
    stage: 'VALIDATION',
    code,
    message,
    requestMayHaveReachedReis: false,
    persist: VALIDATION_FAILED,
  });

  it('names the mapping type, never the unmapped value', () => {
    const result = classifyPreReisFailure(
      new UnmappedReferenceValueError(ReferenceMappingType.PROFESSION, 'Secret Value'),
    );
    assert.deepEqual(
      result,
      validation('UNMAPPED_REFERENCE', 'No active PROFESSION mapping for a submitted value'),
    );
  });

  it('maps each transformation error kind to its code', () => {
    assert.deepEqual(
      classifyPreReisFailure(new MissingRequiredFieldError('BIRTH_DATE')),
      validation('MISSING_REQUIRED_FIELD', 'Required field "BIRTH_DATE" is missing or blank'),
    );
    assert.deepEqual(
      classifyPreReisFailure(new InvalidFieldValueError('PEP', 'expected Y or N')),
      validation('INVALID_FIELD_VALUE', 'Invalid value for "PEP": expected Y or N'),
    );
    assert.equal(
      classifyPreReisFailure(new SourceOfIncomeRuleNotConfiguredError(2))?.code,
      'RULE_NOT_CONFIGURED',
    );
    assert.deepEqual(
      classifyPreReisFailure(new CifIdentityError('MISSING_CIF')),
      validation(
        'MISSING_REQUIRED_FIELD',
        'FLEXCUBE CIF (CUSTOMER_NO) is required before REIS submission',
      ),
    );
    assert.equal(
      classifyPreReisFailure(new CifIdentityError('INVALID_CIF'))?.code,
      'INVALID_FIELD_VALUE',
    );
  });

  it('returns null for anything else (the workflow rethrows it)', () => {
    assert.equal(classifyPreReisFailure(new Error('bug')), null);
    assert.equal(classifyPreReisFailure(new TypeError('bug')), null);
    assert.equal(classifyPreReisFailure('text'), null);
    assert.equal(classifyPreReisFailure(undefined), null);
  });
});

describe('parseOnboardingResponse', () => {
  const malformed = (reason: string) => (error: unknown) => {
    assert.ok(error instanceof ReisMalformedResponseError);
    assert.equal(error.reason, reason);
    assert.equal(error.operation, 'searchOnboardCustomer');
    assert.equal(error.category, 'MALFORMED_RESPONSE');
    return true;
  };

  it('accepts each documented status and keeps only documented fields', () => {
    assert.deepEqual(parseOnboardingResponse({ status: 'CLEAN', extra: 'dropped' }), {
      status: 'CLEAN',
    });
    assert.deepEqual(
      parseOnboardingResponse({
        status: 'PENDING',
        riskCalculationId: 9001,
        reisId: '247',
        instruction: 'Check documents',
        errorMessage: null,
      }),
      {
        status: 'PENDING',
        riskCalculationId: 9001,
        reisId: '247',
        instruction: 'Check documents',
        errorMessage: null,
      },
    );
  });

  it('keeps REJECT with an errorMessage as a normal result', () => {
    assert.deepEqual(
      parseOnboardingResponse({
        status: 'REJECT',
        errorMessage: 'listed',
        riskCalculationId: null,
      }),
      { status: 'REJECT', errorMessage: 'listed', riskCalculationId: null },
    );
  });

  it('turns a numeric or structured instruction into text', () => {
    assert.equal(parseOnboardingResponse({ status: 'CLEAN', instruction: 12 }).instruction, '12');
    assert.equal(
      parseOnboardingResponse({ status: 'PENDING', instruction: { code: 1, text: 'x' } })
        .instruction,
      '{"code":1,"text":"x"}',
    );
  });

  it('rejects wrongly typed optional fields before looking at the status', () => {
    assert.throws(
      () => parseOnboardingResponse({ status: 'BOGUS', riskCalculationId: {} }),
      malformed('"riskCalculationId" must be a string, number or null'),
    );
    assert.throws(
      () => parseOnboardingResponse({ status: 'CLEAN', reisId: Number.NaN }),
      malformed('"reisId" must be a string, number or null'),
    );
    assert.throws(
      () => parseOnboardingResponse({ status: 'CLEAN', instruction: ['a'] }),
      malformed('"instruction" must be a string, number, object or null'),
    );
    assert.throws(
      () => parseOnboardingResponse({ status: 'CLEAN', instruction: Number.POSITIVE_INFINITY }),
      malformed('"instruction" must be a string, number, object or null'),
    );
    assert.throws(
      () => parseOnboardingResponse({ status: 'CLEAN', errorMessage: 5 }),
      malformed('"errorMessage" must be a string or null'),
    );
  });

  it('requires a string status', () => {
    assert.throws(() => parseOnboardingResponse({}), malformed('missing "status" field'));
    assert.throws(
      () => parseOnboardingResponse({ status: null }),
      malformed('missing "status" field'),
    );
    assert.throws(
      () => parseOnboardingResponse({ status: 1 }),
      malformed('"status" must be a string'),
    );
  });

  it('never coerces an unknown status (value kept on the error, cut to 50 characters)', () => {
    const long = 'X'.repeat(60);
    assert.throws(
      () => parseOnboardingResponse({ status: 'clean' }, 'corr-1'),
      (error: unknown) => {
        assert.ok(error instanceof ReisUnsupportedStatusError);
        assert.equal(error.receivedStatus, 'clean');
        assert.equal(error.correlationId, 'corr-1');
        assert.equal(error.message, 'REIS searchOnboardCustomer returned an unsupported status');
        return true;
      },
    );
    assert.throws(
      () => parseOnboardingResponse({ status: long }),
      (error: unknown) =>
        error instanceof ReisUnsupportedStatusError && error.receivedStatus === 'X'.repeat(50),
    );
  });

  it('requires a JSON object', () => {
    for (const body of [null, [], 'CLEAN', 5, undefined]) {
      assert.throws(() => parseOnboardingResponse(body), malformed('expected a JSON object'));
    }
  });

  it('parseJsonBody and parseAuthResponse reject empty, non-JSON and token-less bodies', () => {
    assert.deepEqual(parseJsonBody('{"a":1}', 'searchOnboardCustomer'), { a: 1 });
    assert.throws(
      () => parseJsonBody('  ', 'authenticate'),
      (e: unknown) => e instanceof ReisMalformedResponseError && e.reason === 'empty body',
    );
    assert.throws(
      () => parseJsonBody('<html>', 'searchOnboardCustomer'),
      (e: unknown) =>
        e instanceof ReisMalformedResponseError && e.reason === 'body is not valid JSON',
    );
    assert.equal(parseAuthResponse({ token: 'abc' }), 'abc');
    assert.throws(
      () => parseAuthResponse({ token: ' ' }),
      (e: unknown) =>
        e instanceof ReisMalformedResponseError && e.reason === 'missing or blank "token" field',
    );
    assert.throws(
      () => parseAuthResponse('token'),
      (e: unknown) =>
        e instanceof ReisMalformedResponseError && e.reason === 'expected a JSON object',
    );
  });
});

describe('normalizeSyncStartDate', () => {
  const valid: [string, string][] = [
    ['2026-11-01', '2026-11-01T00:00:00'],
    ['2026-11-01T08:30', '2026-11-01T08:30:00'],
    ['2026-11-01T08:30:15', '2026-11-01T08:30:15'],
    [' 2026-11-01T23:59:59 ', '2026-11-01T23:59:59'],
    ['2024-02-29', '2024-02-29T00:00:00'],
  ];
  for (const [raw, expected] of valid) {
    it(`normalizes "${raw}"`, () => assert.equal(normalizeSyncStartDate(raw), expected));
  }

  const invalid = [
    undefined,
    '',
    '   ',
    '2026-11-1',
    '26-11-01',
    '2026/11/01',
    '2026-02-30',
    '2023-02-29',
    '2026-13-01',
    '2026-11-01T24:00',
    '2026-11-01T23:60',
    '2026-11-01T23:59:60',
    '2026-11-01T08:30Z',
    '2026-11-01T08:30:00+01:00',
    '2026-11-01 08:30',
    '2026-11-01T8:30',
  ];
  for (const raw of invalid) {
    it(`rejects ${JSON.stringify(raw)}`, () =>
      assert.equal(normalizeSyncStartDate(raw), undefined));
  }
});

describe('assertValidBinds', () => {
  const problemsOf = (sql: string, binds: Record<string, unknown>): string[] => {
    try {
      assertValidBinds(sql, binds);
      return [];
    } catch (error) {
      assert.ok(error instanceof InvalidSqlBindsError);
      return error.problems;
    }
  };

  it('accepts placeholders and binds that match exactly', () => {
    assert.deepEqual(
      problemsOf('UPDATE T SET A = :targetStatus WHERE B = :kycRefNo AND C = :kycRefNo', {
        targetStatus: 'W',
        kycRefNo: 'K',
      }),
      [],
    );
  });

  it('rejects reserved-word names (ORA-01745), case-insensitively', () => {
    assert.deepEqual(problemsOf('UPDATE T SET A = :to WHERE B = :From', { to: 'W', From: 'N' }), [
      ':to is an Oracle reserved word (ORA-01745)',
      ':From is an Oracle reserved word (ORA-01745)',
    ]);
  });

  it('reports missing and unused binds by name only', () => {
    const error = (() => {
      try {
        assertValidBinds('SELECT 1 FROM T WHERE A = :a AND B = :b', {
          a: 'secret-1',
          c: 'secret-2',
        });
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    assert.ok(error instanceof InvalidSqlBindsError);
    assert.equal(error.name, 'InvalidSqlBindsError');
    assert.deepEqual(error.problems, [':b has no value', 'bind "c" is not used by the statement']);
    assert.doesNotMatch(error.message, /secret/);
  });

  it('ignores text inside literals and comments, and double colons', () => {
    assert.deepEqual(
      extractBindNames(
        "SELECT ':fake', TO_DATE(:since, 'YYYY-MM-DD\"T\"HH24:MI:SS') /* :hidden */ FROM T -- :gone\n" +
          'WHERE A = :real AND B::text = x',
      ),
      ['since', 'real'],
    );
  });

  it('passes for the real trigger SQL with and without the cut-off', () => {
    assert.doesNotThrow(() =>
      assertValidBinds(readyCustomersSql('STG', true, true), {
        readyStatus: 'U',
        since: '2026-11-01T00:00:00',
        maxRows: 20,
      }),
    );
    assert.doesNotThrow(() =>
      assertValidBinds(readyCustomersSql('STG', false, false), { readyStatus: 'U', maxRows: 20 }),
    );
  });
});

describe('parseStrictNumber', () => {
  const numbers: [unknown, number][] = [
    [1500, 1500],
    [-2.5, -2.5],
    ['1500.50', 1500.5],
    [' 42 ', 42],
    ['+5', 5],
    ['-5', -5],
    ['.5', 0.5],
    ['1,500.50', 1500.5],
    ['1,234,567', 1234567],
    ['+1,500', 1500],
    ['-12,345.678', -12345.678],
    ['0', 0],
  ];
  for (const [input, expected] of numbers) {
    it(`parses ${JSON.stringify(input)}`, () => assert.equal(parseStrictNumber(input), expected));
  }

  const rejected: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    '   ',
    'abc',
    '1e3',
    '0x10',
    '5.',
    '1,50',
    '1,5000',
    '12,345,67',
    ',500',
    '1 500',
    '1.500,50',
    null,
    undefined,
    true,
    {},
  ];
  for (const input of rejected) {
    it(`rejects ${typeof input === 'number' ? String(input) : JSON.stringify(input)}`, () =>
      assert.equal(parseStrictNumber(input), undefined));
  }
});

describe('summarizeReisHttpErrorResponse', () => {
  it('keeps allow-listed JSON diagnostics in a fixed order and drops other fields', () => {
    assert.deepEqual(
      summarizeReisHttpErrorResponse(
        JSON.stringify({
          message: 'Bad data',
          firstName: 'Testfirstname',
          code: 'E42',
          nested: { message: 'x' },
          status: 422,
          ok: false,
        }),
        'application/json; charset=utf-8',
      ),
      {
        contentType: 'application/json',
        body: 'code=E42; message=Bad data; status=422',
        truncated: false,
      },
    );
  });

  it('redacts e-mail addresses, long numbers, bearer tokens and secrets in values', () => {
    const { body } = summarizeReisHttpErrorResponse(
      JSON.stringify({
        message:
          'user rm.user@bank.test, id 1234 5678 9012, Bearer abc.def, token=xyz; short 1234567',
        detail: 'password: hunter2',
      }),
      'application/json',
    );
    assert.equal(
      body,
      'message=user [REDACTED_EMAIL], id [REDACTED_NUMBER], Bearer [REDACTED], token=[REDACTED]; short 1234567; ' +
        'detail=password=[REDACTED]',
    );
  });

  it('marks long values and long bodies as truncated', () => {
    const one = summarizeReisHttpErrorResponse(
      JSON.stringify({ message: 'a'.repeat(250) }),
      undefined,
    );
    assert.equal(one.body, `message=${'a'.repeat(200)}`);
    assert.equal(one.truncated, true);
    assert.equal(one.contentType, undefined);

    const text = summarizeReisHttpErrorResponse(`<html>${'b'.repeat(600)}</html>`, 'Text/HTML');
    assert.equal(text.body.length, 500);
    assert.equal(text.truncated, true);
    assert.equal(text.contentType, 'text/html');
  });

  it('describes JSON without diagnostics and redacts plain text', () => {
    assert.deepEqual(summarizeReisHttpErrorResponse('{"customerName":"x"}', 'application/json'), {
      contentType: 'application/json',
      body: '[JSON response without recognized diagnostics]',
      truncated: false,
    });
    assert.deepEqual(summarizeReisHttpErrorResponse('[1,2]', ';'), {
      contentType: undefined,
      body: '[1,2]',
      truncated: false,
    });
    assert.deepEqual(summarizeReisHttpErrorResponse('Gateway down for 12345678', ''), {
      contentType: undefined,
      body: 'Gateway down for [REDACTED_NUMBER]',
      truncated: false,
    });
  });
});

describe('FLEXCUBE status words, Oracle codes and identifiers', () => {
  it('translates the REIS final status to the REIS_FINAL_STATUS word', () => {
    assert.equal(toStagingFinalStatus(ReisFinalStatus.CUSTOMER), 'CLEAN');
    assert.equal(toStagingFinalStatus(ReisFinalStatus.BLOCKED), 'BLOCKED');
    assert.throws(
      () => toStagingFinalStatus('PENDING' as ReisFinalStatus),
      /Unsupported REIS final status "PENDING"/,
    );
  });

  it('gives the REIS_FINAL_STATUS word of a stored answer: the decision first, else the onboarding answer', () => {
    assert.equal(stagingWordFor(ReisFinalStatus.CUSTOMER, ReisOnboardingStatus.PENDING), 'CLEAN');
    assert.equal(stagingWordFor(ReisFinalStatus.BLOCKED, ReisOnboardingStatus.CLEAN), 'BLOCKED');
    assert.equal(stagingWordFor(null, ReisOnboardingStatus.CLEAN), 'CLEAN');
    assert.equal(stagingWordFor(null, ReisOnboardingStatus.REJECT), 'BLOCKED');
    assert.equal(stagingWordFor(null, ReisOnboardingStatus.PENDING), 'PENDING');
    assert.equal(stagingWordFor(null, null), undefined);
  });

  it('extracts Oracle / node-oracledb codes and never the message', () => {
    assert.equal(
      oracleErrorCode(new Error('ORA-00942: table or view does not exist')),
      'ORA-00942',
    );
    assert.equal(oracleErrorCode(new Error('NJS-500: connection lost')), 'NJS-500');
    assert.equal(oracleErrorCode(new Error('DPI-1080: closed')), 'DPI-1080');
    assert.equal(oracleErrorCode(new Error('no code here')), undefined);
    assert.equal(oracleErrorCode('ORA-00942'), undefined);
    assert.equal(oraCode(new TypeError('Testfirstname')), 'TypeError');
    assert.equal(oraCode('ORA-00942'), 'UNKNOWN_ERROR');
    assert.equal(isUniqueViolation(new Error('ORA-00001: unique constraint violated')), true);
    assert.equal(isUniqueViolation(new Error('ORA-00942')), false);
  });

  it('accepts only plain Oracle identifiers and a one-letter in-progress code', () => {
    assert.equal(
      assertSafeTableName('FCUBS.STTM_KYC_REIS_PAYLOAD_CUSTOM'),
      'FCUBS.STTM_KYC_REIS_PAYLOAD_CUSTOM',
    );
    for (const bad of ['', 'A B', 'T;DROP', '1TABLE', 'A.B.C', 'T--']) {
      assert.throws(
        () => assertSafeTableName(bad),
        /FLEXCUBE_STAGING_TABLE is not a valid Oracle table name/,
      );
    }
    assert.equal(assertSafeColumnName('KYC_KEYPERSON_TYPE'), 'KYC_KEYPERSON_TYPE');
    assert.throws(() => assertSafeColumnName('A.B'), /FLEXCUBE_KEYPERSON_TYPE_COLUMN/);
    assert.equal(assertSafeStatusCode('W'), 'W');
    for (const bad of ['w', 'WW', '', '1']) {
      assert.throws(() => assertSafeStatusCode(bad), /must be one uppercase letter/);
    }
  });
});
