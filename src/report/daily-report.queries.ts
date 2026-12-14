import { assertSafeTableName } from '../flexcube/staging/flexcube-staging';

/**
 * Read-only queries of the daily report (FLEXCUBE side). Only the validated staging table name is placed in the
 * SQL text; everything else is a bind. They return identifiers, statuses, dates and the technical reason the adapter
 * wrote itself (field names / error codes), never personal data.
 */
const latest = (t: string) =>
  `p.SEQ_NO = (SELECT MAX(x.SEQ_NO) FROM ${t} x WHERE x.KYC_REF_NO = p.KYC_REF_NO)`;

/** Latest revision failed and waits for corrected data (validation) or was refused / given up. */
export const failedSubmissionsSql = (stagingTable: string): string => {
  const t = assertSafeTableName(stagingTable);
  return `
  SELECT * FROM (
    SELECT c.CUSTOMER_NO, p.KYC_REF_NO, p.SEQ_NO, p.RES_DATE,
           CASE WHEN INSTR(p.RESPONSE, :validationMarker) > 0 THEN :dataKind ELSE :otherKind END AS KIND,
           SUBSTR(NVL(REGEXP_SUBSTR(REPLACE(p.RESPONSE, '\\"', ''), '"detail":"([^"]*)', 1, 1, NULL, 1),
                      REGEXP_SUBSTR(p.RESPONSE, '"error":"([^"]*)', 1, 1, NULL, 1)), 1, 200) AS REASON
      FROM ${t} p
      JOIN STTM_CUSTOMER_CUSTOM c ON c.KYC_REF_NO = p.KYC_REF_NO
     WHERE p.PROCESS_STATUS = :errorStatus AND ${latest(t)}
     ORDER BY p.RES_DATE DESC)
   WHERE ROWNUM <= :maxRows`;
};

/** Latest revision still waits for the compliance decision after :hours hours. */
export const longPendingSql = (stagingTable: string): string => {
  const t = assertSafeTableName(stagingTable);
  return `
  SELECT * FROM (
    SELECT c.CUSTOMER_NO, p.KYC_REF_NO, p.SEQ_NO, p.RES_DATE,
           ROUND((SYSDATE - p.RES_DATE) * 24) AS HOURS_WAITING
      FROM ${t} p
      JOIN STTM_CUSTOMER_CUSTOM c ON c.KYC_REF_NO = p.KYC_REF_NO
     WHERE p.REIS_FINAL_STATUS = :pendingStatus AND ${latest(t)}
       AND p.RES_DATE < SYSDATE - (:hours / 24)
     ORDER BY p.RES_DATE)
   WHERE ROWNUM <= :maxRows`;
};
