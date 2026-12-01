/**
 * Fragments of the staging RESPONSE JSON, exactly as JSON.stringify writes them (no spaces), that the poller's SQL
 * selects rows on with INSTR. The UAT1 table already holds rows with them: whatever the poller writes into RESPONSE
 * must keep producing these fragments, or those rows are no longer found.
 */

/** A validation failure: the KYC was never sent (written by the poller, `stage` VALIDATION). */
export const VALIDATION_MARKER = '"stage":"VALIDATION"';
/** REIS refused the data (HTTP 4xx other than 401 / 403). */
export const REJECTED_MARKER = '"error":"REIS_ONBOARDING_HTTP_ERROR"';
/** An older poller version refused to resend a REIS-refused revision. */
export const REFUSED_AGAIN_MARKER = '"duplicate":"PREVIOUS_ATTEMPT_FAILED"';
/** Every marker of a row the recheck may read again. */
export const RECHECK_MARKERS = [VALIDATION_MARKER, REJECTED_MARKER, REFUSED_AGAIN_MARKER] as const;

/** REIS answered PENDING (the onboarding answer stored on the row). */
export const PENDING_ANSWER_MARKER = '"status":"PENDING"';
/** The row only says that the case waits for REIS' final status. */
export const AWAITING_FINAL_STATUS_MARKER = '"duplicate":"AWAITING_FINAL_STATUS"';
/** The row's RESPONSE is only {"duplicate":...} (no REIS answer). */
export const DUPLICATE_ONLY_MARKER = '{"duplicate":';

/** Binds of recheckMarkerCondition: one per recheck marker (frozen: shared by every recheck statement). */
export const RECHECK_MARKER_BINDS = Object.freeze({
  validationMarker: VALIDATION_MARKER,
  rejectedMarker: REJECTED_MARKER,
  refusedAgainMarker: REFUSED_AGAIN_MARKER,
});

/** SQL condition: `column` carries one of the recheck markers (binds: RECHECK_MARKER_BINDS). */
export const recheckMarkerCondition = (column: string): string =>
  `(INSTR(${column}, :validationMarker) > 0 OR INSTR(${column}, :rejectedMarker) > 0 ` +
  `OR INSTR(${column}, :refusedAgainMarker) > 0)`;
