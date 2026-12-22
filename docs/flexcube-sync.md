# FLEXCUBE sync (trigger-table poller)

FLEXCUBE never calls the integration layer. The poller reads FLEXCUBE, calls REIS and writes the result to the staging
table `STTM_KYC_REIS_PAYLOAD_CUSTOM`. FCUBS allows account opening only when `REIS_FINAL_STATUS = CLEAN` on the row with
the highest `SEQ_NO` of the KYC. Trigger table contract: [customer-trigger-table.md](customer-trigger-table.md).

## One pass (every `FLEXCUBE_POLL_INTERVAL_MS`, default 10 s)

`FlexcubeSyncScheduler` runs `TriggerSyncService.runOnce()`; the next pass starts `FLEXCUBE_POLL_INTERVAL_MS` after the
previous one ended, so two passes never overlap. A failing pass is logged and the next one runs normally.

1. **Stale claims**: our rows (UUID `MSGID`) left at `W` for more than 5 minutes (the process died, possibly during the
   REIS call) go back to `N` with `RETRY_COUNT + 1`.
2. **New customers**: `STTM_CUSTOMER_CUSTOM` rows at `U` with the open `STTM_KYC_MASTER` row (created since
   `FLEXCUBE_SYNC_START_DATE` when it is set). The submission is the KYC's highest staged `SEQ_NO` when one exists, else
   `STTM_CUSTOMER.MOD_NO` (first submission). So `U` sends a KYC once: `U` on a KYC already submitted sends nothing (a CIF
   change such as the mobile number is not sent to REIS) and the trigger goes back to `P`.
3. **Revaluations** (agreed with Finexta 01/12/2026): rows at `R`, set by FCUBS after an authorized change of a field sent
   to REIS (list in the e-mail of 01/12/2026). A new submission at the KYC's highest `SEQ_NO + 1`; earlier rows are kept
   unchanged. Taken only once the previous submission is closed: no row of the KYC claimed (`W`) and none waiting for
   REIS' decision (`S` with `PENDING`); until then the trigger stays `R`. A BLOCKED customer is revalued too. Not limited
   by `FLEXCUBE_SYNC_START_DATE`. Two guards (08/12/2026, after a KYC was sent 348 times on UAT1 because its trigger came
   back to `R` right after every send): an `R` whose data builds exactly the latest request sent to REIS is not sent
   (trigger back to `P`, log `flexcube.trigger.revaluationUnchanged`), and a KYC is not sent through `R` again within
   `FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS` (default 5 minutes) of its previous claim.
4. **Retries due**: our `N` rows with `RETRY_COUNT > 0`, last attempt older than `FLEXCUBE_SYNC_RETRY_DELAY_MS`, trigger
   still `P`, latest `SEQ_NO` of the KYC.
5. **Rechecks due**: our `E` rows that failed validation (`RESPONSE` stage `VALIDATION`) or whose data REIS refused
   (`REIS_ONBOARDING_HTTP_ERROR`), last checked more than `FLEXCUBE_SYNC_RECHECK_DELAY_MS` ago, trigger `E`. The KYC is read and validated again, so data corrected in FLEXCUBE is sent without a new CIF
   revision. A refused request is sent again only when the request built now differs from the refused one.
   Only the highest `SEQ_NO` of the KYC is rechecked; older rows stay `E` as history. An `N` row with such a marker and
   trigger `E` is a recheck whose process stopped before it set the trigger to `P` (step 1 handed its claim back): it
   is rechecked the same way.
6. Optional filter `FLEXCUBE_SYNC_CIF_ALLOWLIST`. Corporates only while the key-person type column is proven to exist.

For each CIF revision:

```
staging row N (new MSGID, RETRY_COUNT 0) -> claimed W -> KYC details read -> trigger U -> P
-> REIS (systemId = CIF) -> S with REQUEST / RESPONSE
   CLEAN -> REIS_FINAL_STATUS = CLEAN, REJECT -> BLOCKED at once;
   PENDING -> REIS_FINAL_STATUS = PENDING, replaced by CLEAN / BLOCKED when the /customerStatus callback arrives
```

## Claim token (Codex review 22/12/2026)

A claim (`N -> W`, or `E -> W` for a recheck) is one UPDATE that sets `REQ_DATE = SYSDATE` and returns that value
(`RETURNING ... INTO`): the claim token. It is made only when `REQ_DATE` is empty or older than `SYSDATE`, so two claims
of one row never share a token (a claim in the same second as the row's `REQ_DATE` waits for the next pass). Every
later write of the row (release, unclaim, retry, complete, fail) requires `PROCESS_STATUS = W AND REQ_DATE = <token>`;
a write without a token is refused before the database. Nothing is kept in memory. A release keeps `REQ_DATE`
(Abhilash 22/12/2026: FLEXCUBE does not use it). A retry at its attempt limit is failed (`failNew`) only while the row
is still `N` with the `RETRY_COUNT` and `REQ_DATE` the retry pass read; otherwise neither the row nor the trigger is
touched (`flexcube.trigger.claimHeldElsewhere`). A lost claim or a database error never changes the trigger.

Effect of keeping `REQ_DATE` on release (checked 22/12/2026): `REQ_DATE` is read only by `recoverStale` (W rows, not
affected) and by the revaluation gap (`FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS`): a revaluation whose claim was released after a
database error waits up to that gap before it is taken again (0 on UAT1, so no wait there). The operations query
"today in numbers" (`REQ_DATE >= TRUNC(SYSDATE)`) also counts such released rows.

## Failures and retries

| Failure | Staging row | Trigger | Next |
| --- | --- | --- | --- |
| REIS not reached / token refused / timeout / 5xx / unreadable answer / crash during the call | `N`, `RETRY_COUNT + 1`, `RESPONSE` = code | `P` | sent again after the delay |
| ... and that was attempt `FLEXCUBE_SYNC_MAX_ATTEMPTS` | `E` | `E` | a person looks at it |
| REIS refused the data (HTTP 4xx) | `E`, `RESPONSE` `detail` = REIS reason | `E` | read again every `FLEXCUBE_SYNC_RECHECK_DELAY_MS`; sent again only when the new request differs from the refused one |
| KYC cannot be built (missing details, invalid field, CIF mismatch), never sent | `E`, `RESPONSE` stage `VALIDATION` + `detail` | `E` | read again every `FLEXCUBE_SYNC_RECHECK_DELAY_MS`; sent once the data is valid |
| Database error before REIS | claim given back (`N`), not counted | unchanged | next pass |
| Process stopped after the claim, before the trigger was set to `P` | stays `W`, then `N` (`RETRY_COUNT + 1`) after 5 minutes | stays `U`: a pass that finds the row `N` or claimed by us leaves both alone | sent by the first pass after the claim is handed back |
| ... the same during a recheck | stays `W`, then `N` with its marker | stays `E` | rechecked again after `FLEXCUBE_SYNC_RECHECK_DELAY_MS` |
| REIS answered but the result could not be stored | stays `W` | `P` | recovered as stale; the local case restores REIS' answer, nothing is sent again |
| `U` again for a revision REIS already answered (`S`) | unchanged (a stored PENDING answer gets `REIS_FINAL_STATUS = PENDING`) | `P` | nothing is sent twice |
| A higher `SEQ_NO` already exists for the KYC | unchanged | `E` | a person looks at it |

A retry sends the same revision again with the same `systemId` (CIF). Retries of an uncertain delivery (timeout, 5xx)
can reach REIS twice; REIS treats a repeated `systemId` as the same customer. When the local case shows REIS already
answered (CLEAN / PENDING / REJECT / final), nothing is sent and the row is closed as `S`.

Three database failures in a row end the pass; the next pass starts again.

## Configuration

See [.env.example](../.env.example): `FLEXCUBE_POLL_ENABLED`, `FLEXCUBE_POLL_INTERVAL_MS` (default 10000, min 1000),
`FLEXCUBE_POLL_BATCH_SIZE`, `FLEXCUBE_SYNC_START_DATE` (optional cut-off), `FLEXCUBE_SYNC_MAX_ATTEMPTS` (default 5),
`FLEXCUBE_SYNC_RETRY_DELAY_MS` (default 60000), `FLEXCUBE_SYNC_RECHECK_DELAY_MS` (default 300000), `FLEXCUBE_SYNC_CIF_ALLOWLIST` (empty = all), `FLEXCUBE_SCAN_TIME_ENABLED` (true = `STTM_CUSTOMER_CUSTOM.SCAN_TIME` set to SYSDATE just before each send, and an empty `KYC_CREATION_TIME` set to `STTM_KYC_MASTER.MAKER_DT_STAMP`; a failed write is logged as `flexcube.trigger.scanTimeFailed` and the send goes on),
`FLEXCUBE_STAGING_STATUS_IN_PROGRESS` (default `W`), `FLEXCUBE_KEYPERSON_TYPE_COLUMN` (default `KYC_KEYPERSON_TYPE`).
The database user needs SELECT on the STTM tables, INSERT / UPDATE on the staging table and UPDATE on
`STTM_CUSTOMER_CUSTOM` (no DELETE).

## Logs

`flexcube.sync.started`, `flexcube.trigger.item` (`kycRefNo`, `seqNo`, `attempt`, `recheck`, `revaluation`, `outcome`), `flexcube.trigger.run`
(`found`, `sent`, `retrying`, `failed`, `skipped`), `flexcube.trigger.failed` (`kycRefNo`, `step`, error code),
`flexcube.trigger.refused` (`kycRefNo`, `reason`), `flexcube.trigger.stillOpen` (`kycRefNo`, `seqNo`: trigger `U`
whose row another claim holds), `flexcube.trigger.staleRecovered`, `flexcube.sync.failed`;
`kyc.submission.onboarded` / `failed` / `duplicate` also carry `kycRefNo` and `seqNo`. Never a name, payload, SQL or
bind value.

## SQL safety

Every statement uses bind variables; bind names are never Oracle reserved words (ORA-01745, UAT1 17/11/2026) and are
checked by `assertValidBinds` before Oracle is called. CLOB values are bound directly to the column (ORA-00932 with
COALESCE). `npm run check:oracle-sql` hands every statement (`src/tools/sql-catalog.ts`) to Oracle's parser only:
nothing is executed.

## Related parties (corporate customers only)

For a corporate KYC the source reads `STTM_KYC_CORP_KEYPERSONS` LEFT JOIN
`STTM_KYC_CORP_KEYPERSONS_CUSTOM` on `KYC_REF_NO + KYC_ID + NAME` (read-only, bind variables) and
sends the key persons in `relations` of the same REIS call:

- type `I` -> formId 3: `first_name` / `last_name` = CUSTOM `FIRST_NAME` / `LAST_NAME`,
  `cus_birth_date` = `DATE_OF_BIRTH`, `nationality` = `NATIONALITY`, `citizenship` = `ADDRESS_COUNTRY`,
  `birth_place` = `PLACE_OF_BIRTH`, `nid` = `PASSPORT_NUMBER`, `tin` = `PASS`,
  `issue_date` = `PASSPORT_ISSUE_DATE`, `valid_until` = `PASSPORT_EXPIRY_DATE`,
  `issue_place` = `PLACE_OF_ISSUE`, `national_id` = `NATIONAL_ID`.
  `nid`, `issue_date` and `valid_until` are mandatory (REIS V1.5); `national_id` is optional.
- type `C` -> formId 4: `business_name` = `NAME`, `nationality` = `ADDRESS_COUNTRY`, `trade_no` = `TIN`.
- `RELATIONSHIP` -> REIS id: AUTHORIZED 1, BENEFICIAR 2, CEO 3, CFO 4, COOWNER 5, MANAGER 6, OWNER 7,
  SHAREHOLDE 8 (`src/flexcube/related-party.ts`). Type `C` accepts only 2, 5, 7, 8.
- systemId of a related party (bank decision 08/12/2026): owners are recorded inside the company's KYC, without a CIF
  of their own, so it is `<company CIF>-<PASSPORT_NUMBER>` for an individual and `<company CIF>-<TIN>` for a company.
  A missing document number, or two owners with the same one, fails validation (E, checked again once corrected).

The whole request is rejected before REIS (staging `E`, technical code only) when: a code is unknown
or not allowed for the party type, `KYC_ID` is blank, two parties share a systemId, an individual's
CUSTOM row is missing, or a mandatory field is missing. Error messages name the field, never the value.

