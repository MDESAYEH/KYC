# Customer trigger table STTM_CUSTOMER_CUSTOM (replaces the webhook)

Agreed with Finexta (Abhilash V, 18/11/2026): FCUBS will not send a webhook. Instead the custom table
`STTM_CUSTOMER_CUSTOM (CUSTOMER_NO, KYC_REF_NO, READY_TO_SCAN)` is filled when a CIF is authorized
(`READY_TO_SCAN = 'U'`), set back to `'U'` after a modified CIF is authorized, and the Integration API sets it to
`'P'` once it has picked the record up. Details are read from the real FCUBS tables (mapping Excel). Finexta also
says the PENDING / timeout account restriction (no account until a confirmed CLEAN) "is already handled".

## Answers of 19/11/2026 (Abhilash) and what changed in the code

1. Values: FCUBS writes only `U`; the API writes `P` when it picks a row and `E` when processing fails.
2. Version: `STTM_CUSTOMER.MOD_NO`, joined by `CUSTOMER_NO`, and it is the staging `SEQ_NO` ("you need to pass CUSTOMER_NO
   to REIS each time"). Since 02/12/2026 only for the first submission (see below).
3. Account opening: only `REIS_FINAL_STATUS = 'CLEAN'` allows it.
4. The UAT test row `00005818` / `001ZKYC26151004Q` was inserted (U). Grants: SELECT / INSERT / UPDATE, synonym in place.

## Agreement of 01/12/2026 (meeting and e-mail to Abhilash): revaluation `R` and timestamps

1. FCUBS sets `READY_TO_SCAN = 'R'` (only in `STTM_CUSTOMER_CUSTOM`, for every CIF of the KYC) after an authorized change
   of a field sent to REIS (list in the e-mail). FCUBS never writes `STTM_KYC_REIS_PAYLOAD_CUSTOM`.
2. The API sends the latest KYC data as a new submission (highest `SEQ_NO + 1`), sets the trigger back to `P` and
   writes `REIS_FINAL_STATUS` on the new row. A BLOCKED customer is revalued too. Account opening: only when the row
   with the highest `SEQ_NO` is `CLEAN`.
3. Columns added by FCUBS (`DATE`, nullable): `KYC_CREATION_TIME` and `SCAN_TIME` (database time of each send). Bank
   decision 02/12/2026: the API also fills an empty `KYC_CREATION_TIME` from `STTM_KYC_MASTER.MAKER_DT_STAMP`.

Code (`src/flexcube/source/customer-trigger.source.ts`): `findReady` (U) returns the KYC's highest staged `SEQ_NO`, else
the CIF `MOD_NO` (first submission): `U` never starts a second submission. `findRevaluations` (R) returns highest + 1
once the previous submission is closed. `markPicked` / `markError` are conditional on the trigger letter only;
`markScanTime` writes `SCAN_TIME`. The poller is described in [flexcube-sync.md](flexcube-sync.md).
