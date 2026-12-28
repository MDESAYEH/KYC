import { TransformationError } from '../canonical/transformation.errors';
import { KycRequestStatus } from '../common/kyc-status';
import { UnmappedReferenceValueError } from '../mapping/reference-mapping';
import {
  ReisClientError,
  ReisErrorCategory,
  ReisHttpStatusError,
  ReisNetworkError,
} from '../reis/reis.errors';
import { FailureStage } from './kyc-submission.result';

/**
 * How a failure is recorded. This is a PROVISIONAL DIAGNOSTIC classification made by the
 * integration: REIS has not yet provided its retry/timeout/error-code policy, so FAILED_PERMANENT
 * and FAILED_RETRYABLE are NOT confirmed REIS business rules. This module only classifies; the
 * trigger poller decides from `persist` whether the revision is sent again.
 */
export interface FailureClassification {
  stage: FailureStage;
  /** Stable code stored as last_error_code. */
  code: string;
  /** Safe description (no customer data, no secrets) stored as last_error_message. */
  message: string;
  /** Diagnostic: the onboarding request may have been received by REIS. */
  requestMayHaveReachedReis: boolean;
  persist:
    | KycRequestStatus.VALIDATION_FAILED
    | KycRequestStatus.FAILED_PERMANENT
    | KycRequestStatus.FAILED_RETRYABLE
    | KycRequestStatus.DELIVERY_UNCERTAIN;
}

const VALIDATION_CODES: Record<TransformationError['kind'], string> = {
  MISSING_FIELD: 'MISSING_REQUIRED_FIELD',
  INVALID_VALUE: 'INVALID_FIELD_VALUE',
  RULE_NOT_CONFIGURED: 'RULE_NOT_CONFIGURED',
  AWAITING_ACCOUNT: 'NO_ACCOUNT_YET',
};

/**
 * Failures raised by the mapper/transformer, i.e. BEFORE REIS is contacted. Returns null for any
 * other error (a bug), which the workflow rethrows.
 */
export function classifyPreReisFailure(error: unknown): FailureClassification | null {
  if (error instanceof UnmappedReferenceValueError) {
    return {
      stage: 'VALIDATION',
      code: 'UNMAPPED_REFERENCE',
      // The submitted value is deliberately left out: it may be free text (e.g. document type).
      message: `No active ${error.mappingType} mapping for a submitted value`,
      requestMayHaveReachedReis: false,
      persist: KycRequestStatus.VALIDATION_FAILED,
    };
  }
  if (error instanceof TransformationError) {
    return {
      stage: 'VALIDATION',
      code: VALIDATION_CODES[error.kind],
      message: error.message, // names fields/rules only, never customer data
      requestMayHaveReachedReis: false,
      persist: KycRequestStatus.VALIDATION_FAILED,
    };
  }
  return null;
}

type Persist = FailureClassification['persist'];

/** authenticate failures never delivered an onboarding request and never depend on the customer's data. */
const AUTHENTICATE_CODES: Partial<Record<ReisErrorCategory, string>> = {
  AUTHENTICATION: 'REIS_AUTH_REJECTED',
  TIMEOUT: 'REIS_AUTH_TIMEOUT',
  NETWORK: 'REIS_AUTH_NETWORK_ERROR',
  HTTP_STATUS: 'REIS_AUTH_HTTP_ERROR',
  MALFORMED_RESPONSE: 'REIS_AUTH_MALFORMED_RESPONSE',
};

/**
 * searchOnboardCustomer failures after the request may have reached REIS. The two exceptions are handled before this
 * table: a network failure before anything was sent, and an HTTP 4xx (REIS refused the data).
 */
const ONBOARDING_FAILURES: Partial<Record<ReisErrorCategory, { code: string; persist: Persist }>> =
  {
    // REIS answered 401/403: it refused the token, not the customer
    AUTHENTICATION: {
      code: 'REIS_ONBOARDING_AUTH_REJECTED',
      persist: KycRequestStatus.FAILED_RETRYABLE,
    },
    TIMEOUT: { code: 'REIS_ONBOARDING_TIMEOUT', persist: KycRequestStatus.DELIVERY_UNCERTAIN },
    NETWORK: {
      code: 'REIS_ONBOARDING_NETWORK_ERROR',
      persist: KycRequestStatus.DELIVERY_UNCERTAIN,
    },
    HTTP_STATUS: { code: 'REIS_ONBOARDING_HTTP_5XX', persist: KycRequestStatus.DELIVERY_UNCERTAIN },
    MALFORMED_RESPONSE: {
      code: 'REIS_ONBOARDING_MALFORMED_RESPONSE',
      persist: KycRequestStatus.DELIVERY_UNCERTAIN,
    },
    UNSUPPORTED_STATUS: {
      code: 'REIS_ONBOARDING_UNSUPPORTED_STATUS',
      persist: KycRequestStatus.DELIVERY_UNCERTAIN,
    },
  };

/** The HTTP status text plus REIS' own reason (bounded, redacted: reis-error-response.ts). */
function withReisReason(error: ReisHttpStatusError): string {
  const reason = error.responseDetails?.body;
  return reason ? `${error.message}: ${reason}` : error.message;
}

/**
 * REIS client failures. The poller sends FAILED_RETRYABLE and DELIVERY_UNCERTAIN again (attempt limit and
 * delay from .env); FAILED_PERMANENT is final for the revision.
 *  - authenticate failures never delivered an onboarding request and do not depend on the customer's data
 *    (credentials, network, REIS down): retryable;
 *  - onboarding timeout / reset / 5xx / unreadable answer: the outcome is unknown (DELIVERY_UNCERTAIN);
 *  - onboarding 401 / 403: the token was refused, not the customer: retryable;
 *  - onboarding 4xx: REIS refused the data: permanent.
 * Messages are built from our own text; they carry no secrets or customer data.
 */
export function classifyReisFailure(error: ReisClientError): FailureClassification {
  const c = classifyOnboardingCall(error);
  const step = STEPS[error.operation];
  if (!step || c.stage !== 'REIS_ONBOARDING') return c;
  // V1.6: a related party's call, or the disable call, before the customer call: same rules, its own stage and code
  return { ...c, stage: step.stage, code: c.code.replace(/^REIS_ONBOARDING/, step.prefix) };
}

/** V1.6 calls made before the customer call. Their failures follow the customer call's rules (Vneuron 22/12/2026:
 * a relation sent again is updated, never duplicated, so an uncertain one is sent again like the customer). */
const STEPS: Partial<
  Record<ReisClientError['operation'], { stage: FailureStage; prefix: string }>
> = {
  searchOnboardRelation: { stage: 'REIS_RELATION', prefix: 'REIS_RELATION' },
  disableRelations: { stage: 'REIS_DISABLE_RELATION', prefix: 'REIS_DISABLE_RELATION' },
};

function classifyOnboardingCall(error: ReisClientError): FailureClassification {
  const message = error.message;
  if (error.operation === 'authenticate') {
    return {
      stage: 'REIS_AUTHENTICATE',
      code: AUTHENTICATE_CODES[error.category] ?? 'REIS_AUTH_FAILED',
      message,
      requestMayHaveReachedReis: false,
      persist: KycRequestStatus.FAILED_RETRYABLE,
    };
  }
  if (error instanceof ReisNetworkError && !error.requestMayHaveReachedReis) {
    return {
      stage: 'REIS_ONBOARDING',
      code: 'REIS_ONBOARDING_NETWORK_ERROR',
      message,
      requestMayHaveReachedReis: false,
      persist: KycRequestStatus.FAILED_RETRYABLE,
    };
  }
  if (error instanceof ReisHttpStatusError && error.httpStatus < 500) {
    return {
      stage: 'REIS_ONBOARDING',
      code: 'REIS_ONBOARDING_HTTP_ERROR',
      message: withReisReason(error),
      requestMayHaveReachedReis: true,
      persist: KycRequestStatus.FAILED_PERMANENT,
    };
  }
  const known = ONBOARDING_FAILURES[error.category];
  return {
    stage: 'REIS_ONBOARDING',
    code: known?.code ?? 'REIS_ONBOARDING_FAILED',
    message,
    requestMayHaveReachedReis: true,
    persist: known?.persist ?? KycRequestStatus.DELIVERY_UNCERTAIN,
  };
}
