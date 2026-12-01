# State-machine fixes of 01/12/2026: UAT1 data to check once

Two defects found by the offline regression suite are fixed in the code. Data written before the fix is not repaired by
the code in the two cases below: check UAT1 once after deploying. The queries only read; every change is the bank's
decision and stays inside the CLAUDE.md boundaries (`REIS_FINAL_STATUS` is never written by hand; the trigger `U` is
FCUBS' word).

## 1. Validation failure at `MOD_NO > 1`

Fixed: a case created by a validation failure keeps the submission's `SEQ_NO` and CIF, so corrected data of the same
revision is a retry of that case, not an amendment.

Not repaired: a case stored earlier has `seq_no` 1 and `customer_no` NULL. When its revision is higher, the corrected
send is an amendment (`revision_count` 2) and the callback of a `PENDING` answer is quarantined
(`RECONCILIATION_REQUIRED`, HTTP 409, `REIS_FINAL_STATUS` stays `PENDING`). CLEAN and REJECT answers are not affected.

In the case database (`DB_SQLITE_PATH`):

- Not sent yet:
  `SELECT kyc_ref_no FROM kyc_case WHERE internal_request_status = 'VALIDATION_FAILED' AND seq_no = 1 AND customer_no IS NULL;`
  When the staging table holds no `SEQ_NO` 1 for that `KYC_REF_NO` but a higher one (`E`, stage `VALIDATION`), setting
  `kyc_case.seq_no` to that `SEQ_NO` before the data is corrected makes the corrected send a retry.
- Already sent and quarantined:
  `SELECT kyc_ref_no, seq_no FROM kyc_case WHERE internal_request_status = 'REIS_PENDING' AND revision_count > 1;`
  When only one `SEQ_NO` of the KYC ever reached REIS (one staging row with a `REQUEST`), setting `revision_count` to 1
  lets the next delivery of the callback apply. If REIS no longer retries it, REIS has to send it again.

## 2. Process stopped between the claim and the pick

Fixed: a pass leaves a revision alone while one of our claims holds its row (the trigger stays `U`) and sends it once
the claim is handed back; a recheck interrupted the same way is rechecked again.

Not repaired: a revision the earlier code refused while it was claimed. Our staging row is `N` (or still `W`), the
trigger `E`, and the `RESPONSE` carries no recheck marker: no pass selects it.

```sql
SELECT s.KYC_REF_NO, s.SEQ_NO, s.PROCESS_STATUS, s.RETRY_COUNT, t.CUSTOMER_NO
  FROM STTM_KYC_REIS_PAYLOAD_CUSTOM s
  JOIN STTM_CUSTOMER_CUSTOM t ON t.KYC_REF_NO = s.KYC_REF_NO
  JOIN STTM_CUSTOMER c ON c.CUSTOMER_NO = t.CUSTOMER_NO AND c.MOD_NO = s.SEQ_NO
 WHERE s.PROCESS_STATUS IN ('N', 'W') AND t.READY_TO_SCAN = 'E'
   AND REGEXP_LIKE(s.MSGID, '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 'i')
   AND NVL(INSTR(s.RESPONSE, '"stage":"VALIDATION"'), 0) = 0
   AND NVL(INSTR(s.RESPONSE, '"error":"REIS_ONBOARDING_HTTP_ERROR"'), 0) = 0
   AND NVL(INSTR(s.RESPONSE, '"duplicate":"PREVIOUS_ATTEMPT_FAILED"'), 0) = 0;
```

Repair: FCUBS (Finexta) sets the trigger of that CIF back to `U`; the next pass sends the revision. A row that carries a
recheck marker needs nothing: the recheck pass takes it.
