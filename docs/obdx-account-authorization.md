# Authorization of accounts opened from OBDX

Status: implemented, **off by default** (`OBDX_AUTH_ENABLED`). Turn it on once:

- the FLEXCUBE user of the adapter has `SELECT` on `STTB_RECORD_LOG` and `STTM_CUST_ACCOUNT` (Tarek, granted 14/12);
- `OBDX_AUTH_USER_ID` is a user dedicated to the adapter, never the OBDX maker FCATOP. The bank first chose FCATOP
  (Tarek, 14/12/2026), but FLEXCUBE refuses a maker authorizing its own record (ST-VALS-100 "Maker Cannot Authorize
  the Record", UAT1 14/12/2026). UAT1 uses TEST004 (shared with people); production gets a dedicated user, e.g.
  FCATAUT (Abhilash, 14/12/2026), that nobody signs in with;

## Flow

Every `OBDX_AUTH_INTERVAL_MS` the adapter lists the accounts to authorize (`src/obdx-auth/obdx-account.source.ts`):

| Condition | Why |
|---|---|
| `STTB_RECORD_LOG`: `FUNCTION_ID = 'IADCUSAC'`, `ACTION_CODE = 'NEW'`, `AUTH_STAT = 'U'`, latest `MOD_NO` of the `KEY_ID` | a new account never authorized (a modification of an old account is never authorized here) |
| `MAKER_ID = OBDX_AUTH_MAKER_ID` (FCATOP) | opened by OBDX, not by a branch |
| the customer's **latest** `SEQ_NO` in the staging table has `REIS_FINAL_STATUS = 'CLEAN'` | an older CLEAN does not count when a later submission is pending, blocked or failed |
| every `STTM_CUSTOMER_CUSTOM` row of the customer is `P` | nothing waits to be sent (U / R) and nothing failed (E) |

Each account is authorized with FCUBSIAService `AuthorizeIACustAcc` (IO form): header `SOURCE` (FCAT), `UBSCOMP`
FCUBS, `USERID` (the checker), `BRANCH`; body `BRN`, `ACC`, `MODNO`. `MSGSTAT = SUCCESS` is a success; `WARNING`,
`FAILURE`, a SOAP fault or no answer is a failure (Finexta: anything but SUCCESS is a failure; an account already
authorized is a failure).

A failure is retried after `OBDX_AUTH_RETRY_DELAY_MS`, up to `OBDX_AUTH_MAX_ATTEMPTS` per account revision
(branch + account + MOD_NO), then logged once as `obdx.account.authorizeGaveUp` and left to a branch user. A new
MOD_NO starts over. The memory of failures is in process: a restart tries again (harmless: FLEXCUBE refuses an
account that is no longer unauthorized).

Nothing is written to FLEXCUBE tables by the adapter: the authorization goes through the FLEXCUBE service only.

## Logs

`obdx.auth.started`, `obdx.account.authorized`, `obdx.account.authorizeFailed`, `obdx.account.authorizeGaveUp`,
`obdx.auth.failed` (a pass failed, e.g. ORA-00942 without the grant). Account and customer numbers are logged;
FLEXCUBE error codes and descriptions are logged (truncated).

## Check before turning it on

```bash
npm run check:oracle-sql   # with OBDX_AUTH_ENABLED=true the account query is parsed too (needs the grant)
```

## Settings

See `.env.example` (`OBDX_AUTH_*`). Contract read from the UAT1 WSDL / XSD on 14/12/2026:
`http://10.250.31.1:9005/FCUBSIAService/FCUBSIAService?wsdl`.

## Open before turning it on (14/12/2026)

- **Source of unauthorized accounts: done (14/12).** An account OBDX opened and nobody authorized is not in
  `STTM_CUST_ACCOUNT`; it exists only in `STTB_RECORD_LOG` (Finexta, checked on UAT1 with 00005904):
  `KEY_ID = '~STTM_CUST_ACCOUNT~<branch>~<account>~'`, `FUNCTION_ID = 'IADCUSAC'`, `ACTION_CODE = 'NEW'`,
  `MAKER_ID = 'FCATOP'`, `AUTH_STAT = 'U'`, account in `CHAR_FLD_2`, customer in `CHAR_FLD_4`. The source reads it,
  latest record per account (`MAX(MOD_NO)` per `KEY_ID`). After authorization the account is in `STTM_CUST_ACCOUNT`
  (the NAD step reads it there).
- **Authorizing user:** not FCATOP (ST-VALS-100). UAT1: TEST004. Production: a dedicated user such as FCATAUT, to
  be created by the bank.

# NAD registration of the authorized accounts

Off by default (`OBDX_NAD_ENABLED`, needs `OBDX_AUTH_ENABLED`). Every account the adapter authorizes is recorded in
the local table `obdx_account` (migration 1790000000007; identifiers and technical outcomes only, never the national
id, phone or IBAN). Each pass then registers the `PENDING` ones in NAD (`src/obdx-auth/obdx-nad.service.ts`).

## Contract (read from the UAT gateway, 14/12/2026)

`POST {NAD_BASE_URL}/api/v1/individuals/enroll`, header `X-API-Key`, JSON:

| Field | Required | Rule (from the gateway's 422 VAL-101 answers) | FLEXCUBE source |
|---|---|---|---|
| `nationalId` | yes | 12 digits, starts with 1 or 2 | `OBDX_NAD_NATIONAL_ID_COLUMN` (to confirm: `STTM_CUSTOMER.UNIQUE_ID_VALUE` is empty for OBDX customers on UAT1) |
| `phoneNumber` | yes | 10 digits, 091 / 092 / 093 / 094 | `OBDX_NAD_PHONE_COLUMN` (default `STTM_KYC_RETAIL.MOBILE_TEL_NO`, filled by OBDX as 9XXXXXXXX on UAT1); 218 / +218 / 00218 / 9.. are converted |
| `passportNumber` | no | - | not sent |
| `account.number` | yes | 10 to 15 digits | `STTM_CUST_ACCOUNT.CUST_AC_NO` (16 digits on UAT1: `OBDX_NAD_ACCOUNT_NUMBER_FORMAT=without-branch` drops the branch code, to confirm with CBL) |
| `account.name` | yes | text | `STTM_CUST_ACCOUNT.AC_DESC` (to confirm) |
| `account.iban` | yes | starts with LY | `STTM_CUST_ACCOUNT.IBAN_AC_NO` (IBAN Required on OBDX accounts) |
| `account.currency` | no | - | `STTM_CUST_ACCOUNT.CCY` |

## Outcomes

| Answer | `nad_status` | Next |
|---|---|---|
| 2xx | `ENROLLED` | done (SMS step later) |
| 409 (NAD-001), then a lookup of the IBAN shows this account (same IBAN, number and institution `NAD_INSTITUTION_CODE`, default 028) | `ALREADY_ENROLLED` (error `NAD-001:VERIFIED`) | done |
| 409, lookup: IBAN unknown to NAD | `NAD_CONFLICT` (`NAD_409_NOT_REGISTERED`) | no retry: check with NAD |
| 409, lookup: registered with another IBAN, number or bank | `NAD_CONFLICT` (`NAD_409_MISMATCH:<fields>`) | no retry: check with NAD |
| 409, lookup not possible (network, timeout, gateway error) | `VERIFY_PENDING` (`NAD_409_UNVERIFIED:<code>`) | only the lookup is retried, never the enrollment; `GAVE_UP` after the attempts |
| customer not Libyan (`STTM_CUSTOMER.NATIONALITY`) with `OBDX_NAD_LIBYANS_ONLY=true` | `NOT_ELIGIBLE` | nothing sent |
| a value breaks the rules above | `PENDING`, error `INVALID_DATA:<fields>` | read again after the delay (a correction is picked up) |
| 422 / 400 (NAD refused data that passed the checks above) | `REJECTED`, error `VAL-101:<fields>` | no retry: fix the data in FLEXCUBE, then set `nad_status` back to `PENDING` (below) |
| 401 / 403, 5xx, network | `PENDING`, error = code | retried after `OBDX_NAD_RETRY_DELAY_MS` |
| attempts exhausted | `GAVE_UP` | operator |

Logs: `obdx.nad.enrolled`, `obdx.nad.alreadyEnrolled`, `obdx.nad.notEligible`, `obdx.nad.rejected`, `obdx.nad.failed`,
`obdx.nad.gaveUp` (branch, account, customer number, error code; never the national id, phone or IBAN).
`obdx.nad.rejected` also carries NAD's messages, runs of 4+ digits masked. A 409 adds `obdx.nad.alreadyRegistered`,
then `obdx.nad.alreadyEnrolledVerified`, `obdx.nad.conflict` or `obdx.nad.verifyPending`.

Limits of the 409 check: the lookup answer has the alias, the account name, IBAN, number and institution, but no
national id and no phone number. It proves that THIS ACCOUNT is registered, not that it is registered for the same
person, and the name is never used as proof. To confirm with CBL / NAD: what exactly NAD-001 covers (person, account
or phone), whether a lookup by national id exists, and whether the 409 body can say what is already registered.

NAD checks in two steps: the formats first (table above), then rules the adapter cannot see. One seen on UAT
(15/12/2026): `phoneNumber: This phone number is belongs for another individual.` (a phone number belongs to one person
only). Those answers are `REJECTED`.

To send a `REJECTED` (or `GAVE_UP`) account again after the correction, from `/opt/KYC`:

```bash
node -e 'require("dotenv").config(); const db=require("better-sqlite3")(process.env.DB_SQLITE_PATH||"./var/kyc-local.sqlite");
console.log(db.prepare("UPDATE obdx_account SET nad_status=\x27PENDING\x27, nad_attempts=0, nad_next_at=NULL WHERE account_key=?").run("001/<account>"))'
```

## Lookup (manual checks)

`GET {NAD_BASE_URL}/api/v1/individuals/lookup?schema=iban&id=LY...` (header `X-API-Key`). `iban` is the only accepted
`schema`. Unknown IBAN: 422 `The selected id does not exists in the system.`; registered: 200 with `alias`, account name,
IBAN and institution (028). First registration through the adapter on UAT1: 15/12/2026, customer 00000014.

## Reconciliation (OBDX_RECON_*)

Finds OBDX accounts that are authorized in FLEXCUBE but that the adapter never recorded: the SOAP answer was lost
(timeout after FLEXCUBE committed), the record failed, or someone authorized the account in the branch. It runs
inside the authorization pass, after the authorizations and before NAD, so it never races the normal path. It reads
only and **never completes anything itself** (final review 21/12/2026, H-3): FLEXCUBE cannot prove that the adapter
made the authorization (CHECKER_ID is a user name; TEST004 is shared on UAT1), so every account it finds goes to a
person.

Reading (H-1, H-2):
- Business date of each branch from `STTM_DATES.TODAY` (`obdx.recon.businessDates`; needs SELECT on STTM_DATES,
  requested from the bank). Never `SYSDATE`. A branch without a business date is not read; no business dates at all
  = nothing read. Both make the run INCOMPLETE.
- Window per branch: creations (STTB_RECORD_LOG, IADCUSAC, NEW, MOD_NO 1, OBDX maker) from
  `max(OBDX_RECON_BUSINESS_SINCE, branch business date - OBDX_RECON_LOOKBACK_DAYS)`.
- Pages of `OBDX_RECON_MAX_ROWS` (default 200) per branch, keyset on `CUST_AC_NO` (`obdx.recon.page`), at most
  `OBDX_RECON_MAX_PAGES` (default 50). Reaching the limit, a read failure, or a cursor that does not move makes the
  run INCOMPLETE: `complete=false` in the pass result, `obdx.recon.incomplete` (error) in the log, and a row in the
  daily report section "Reconciliation scan".

| Found (account the adapter never recorded) | Status | NAD | "Account opened" SMS |
|---|---|---|---|
| Created on the go-live business day (`OBDX_RECON_BUSINESS_SINCE`) or creation day unreadable (M-2) | not written, `UNDETERMINED` in the log and the report | no | — |
| No KYC, several KYC records (MULTIPLE_KYC), an open revision, or the latest SEQ_NO not CLEAN on every row / CLEAN older than `OBDX_RECON_SINCE` (H-4) | `REVIEW_NOT_CLEAN` (log `obdx.recon.authorizedWithoutClean`, error) | no | held |
| Anything else, adapter user included | `REVIEW_MANUAL` (log `obdx.recon.found`) | no | held |

The reason in `nad_error` lists everything found, e.g. `RECON:NO_VALID_CLEAN;RESTRICTED:FROZEN=Y;CHECKER:AIIB0040`:
`RESTRICTED:<flag>=Y|?` for any of AC_STAT_NO_DR, NO_CR, BLOCK, STOP_PAY, DORMANT, FROZEN, DE_POST, CB_DORMANT,
ACCOUNT_AUTO_CLOSED that is not `N` (`?` = null), `RECORD_STAT:x`, `MOD_NO:n`, `ADAPTER_USER_UNPROVEN:<user>` (the
adapter's own user: most likely a lost answer, still not proven) or `CHECKER:<user>`.

The SMS is held by a `HELD` row in `obdx_notification` written **before** the account row, so the message
scheduler cannot send it in between. A held or reviewed account is never announced; a person decides. After a
review: set `nad_status` to `PENDING` for NAD; delete nothing; the message stays HELD until the bank's late-message
policy exists.

`OBDX_RECON_ADAPTER_CHECKERS` (default `OBDX_AUTH_USER_ID`) only refines the reason; it may not hold
`OBDX_AUTH_MAKER_ID` (FCATOP). The authorizing user is never FCATOP (ST-VALS-100): UAT1 TEST004, production a
dedicated user (e.g. FCATAUT) nobody signs in with.

Automatic completion of a lost answer needs evidence the adapter keeps itself (an authorization attempt row with
the MSGID, the account, its MOD_NO and the KYC_REF_NO / SEQ_NO of the CLEAN it relied on), checked against
FLEXCUBE. That needs a new table and is waiting for approval.

No new table or column: the new values (`REVIEW_MANUAL`, `REVIEW_NOT_CLEAN`, `HELD`) go in the existing status
columns. Turn it on with `OBDX_RECON_DRY_RUN=true` first and read `obdx.recon.dryRun` in the log.

## Deploy

The table needs the migration: `npm run migration:run` (after `npm run build`), then restart.
