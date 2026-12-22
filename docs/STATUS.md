# Status — 16/12/2026

## Done on UAT1

- **First KYC sent to REIS UAT and CLEAN** (19/11/2026): CIF `00005818`, KYC `001ZKYC26151004Q`, SEQ_NO 1
  (= `STTM_CUSTOMER.MOD_NO`), REIS customer id 247. Staging row `S` / `CLEAN`, trigger `P`.
- Connectivity: 10.250.100.28 -> 10.250.40.1:443 open; REIS UAT certificate renewed; bank CA in
  `/etc/kyc/aiib-ca.pem` (`NODE_EXTRA_CA_CERTS`).
- Webhook `POST /customerStatus` on port 3000 with a bearer token, called by REIS UAT (20/11: PENDING -> BLOCKED).
- **Callback after the 02/12 changes** (08/12): the compliance decision for KYC001 (CIF `00005863`) arrived and was
  applied to SEQ 1 (`BLOCKED`, `APPLIED`).
- **Companies with owners** (08/12): three corporate customers with owners sent and `CLEAN`, with the owner systemId
  below.

## Done on UAT1 (14/12/2026)

- **Vneuron fixes verified**: company updates with added / changed owners and a repeated document number go through
  (00005884 SEQ 6, 00005889 SEQ 4 `CLEAN`).
- **Callback after a resubmission under a new REIS customer** (00005863: 286 `BLOCKED`, resubmitted as 302): the
  adapter now checks the callback against the REIS customer of the current revision (deployed); REIS has to resend
  the webhook for 302.
- **OBDX**: customers 00005903 / 00005904 `CLEAN` with English names and the agreed defaults; their accounts were
  **authorized automatically** by the adapter through `AuthorizeIACustAcc` (user `TEST004`; `FCATOP` refused with
  `ST-VALS-100`).
- Poller interval 1 s (`FLEXCUBE_POLL_INTERVAL_MS=1000`).

## In the code (16/12/2026)

- **Production database decided: Oracle**, the adapter's own schema (e.g. `KYC_ADAPTER`), never the FLEXCUBE user
  ([production-database.md](production-database.md)). `DB_TYPE=oracle` with `DB_ORACLE_*`; Oracle migration set and DBA
  script `deploy/oracle/kyc-adapter-schema.sql`; SQLite stays for development and UAT1. Tested on Oracle 23ai and 21c
  (local containers): `npm run test:oracle`, migrations, app health in production mode.

## In the code (14/12/2026)

- **OBDX account authorization** ([obdx-account-authorization.md](obdx-account-authorization.md)): unauthorized new
  accounts are read from `STTB_RECORD_LOG` (`IADCUSAC`, `NEW`, `U`, account `CHAR_FLD_2`, customer `CHAR_FLD_4`,
  latest `MOD_NO`), authorized when the customer's latest `SEQ_NO` is `CLEAN`. On on UAT1.
- **NAD registration** of the authorized accounts (off): national id `STTM_CUST_PERSONAL.P_NATIONAL_ID`, phone
  `STTM_KYC_RETAIL.MOBILE_TEL_NO`, IBAN and account from `STTM_CUST_ACCOUNT`. Waits for IBAN and the account number
  format (16 digits, NAD 10-15).
- **OBDX messages** (off, log channel only) and **daily report** (`npm run report:daily`), **quieter logs** for
  repeated failures ([obdx-notifications-and-report.md](obdx-notifications-and-report.md)).
- Local tables `obdx_account`, `obdx_notification` (migrations 7 and 8).

## In the code (20/11/2026)

- Automatic sending from the trigger table, always on as a systemd service: every CIF FCUBS sets to `U` is sent,
  the result is written back. Interval from `.env` (default 10 s). Failed sends are retried
  (`FLEXCUBE_SYNC_MAX_ATTEMPTS`, `FLEXCUBE_SYNC_RETRY_DELAY_MS`). See [flexcube-sync.md](flexcube-sync.md).
- Single-KYC trial tools, the legacy KYC_MASTER poller and the operations CLI were removed. An offline regression suite
  (`npm test`, no database or network) was added on 01/12/2026.
- **Revaluation (trigger `R`)** and **`SCAN_TIME`** (02/12/2026, agreed with Finexta on 01/12/2026): see below.

## In the code (08/12/2026)

- **Revaluation loop stopped** (two KYCs were sent hundreds of times on 08/12 because a trigger set `R` after every
  send): an `R` whose data builds exactly the latest request REIS answered is not sent and the trigger goes back to `P`
  (log `flexcube.trigger.revaluationUnchanged`). A minimum gap between two `R` sends of one KYC is available through
  `FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS` (code default 300000); on UAT1 it is `0`, so `R` is sent at once (bank decision
  12/12).
- **The unchanged check compares with the latest `S` row only**, never with a submission whose attempts were given up.
- **`systemName` is `FLEXCUBE`** in capitals (REIS puts `systemId` in the callback only then); the unchanged check
  ignores the case of `systemName`.
- **Owners' systemId** = `<company CIF>-<passport number>` (individual) or `<company CIF>-<TIN>` (company). Owners have
  no CIF of their own; a duplicate document inside one company is refused.
- Branches `fix/owner-systemid`, `fix/unchanged-systemname`, `fix/revalue-compare-sent`, `fix/revaluation-loop`,
  `fix/corp-cif`, `fix/seq-no-comments` and `release-readiness` are all in `main`.

## Agreed contracts

- **Trigger table** (Finexta, 19/11 and 01/12): FCUBS sets `U` (new CIF: first submission, `SEQ_NO = MOD_NO`) or `R`
  (authorized change of a field sent to REIS: new submission, highest `SEQ_NO + 1`); the API sets `P` / `E`. FCUBS never
  writes the staging table. `U` on a KYC already submitted sends nothing.
- **Timestamps in `STTM_CUSTOMER_CUSTOM`** (added by Finexta 01/12, `DATE`, nullable), both written by the API before
  each send when `FLEXCUBE_SCAN_TIME_ENABLED=true`: `SCAN_TIME` (SYSDATE) and, when still empty, `KYC_CREATION_TIME`
  (`STTM_KYC_MASTER.MAKER_DT_STAMP`, bank decision 02/12).
- **Account manager**: LOV from a table kept by the bank (01/12); first record `Test001` / `samer.elazabi@aiib.ly`.
- **OBDX** (08/12): accounts are authorized through the SOAP service `AuthorizeIACustAcc`, source `FCAT`, maker
  `FCATOP`; the authorizing user is created by the bank. The service has no restrictions (to raise before production).
  The OBDX account query is not limited to the customer; an alternative from `STTM_CUST_ACCOUNT` waits for confirmation.
- **Owners in FLEXCUBE** (Finexta, 08-09/12): owners are recorded inside the company's KYC, without a KYC or CIF of
  their own, and one person may be an owner in several companies. The owners table key is `KYC_REF_NO + KYC_ID + NAME`
  (a duplicate gives `ST-VALS-009`), so branches enter the first and last name of each owner. Owner `NAME` accepts
  English letters only (deployed on UAT1 09/12).
- **Trigger `R` in FCUBS** (Finexta, 08/12): no longer set by a trigger on the staging table; set when a KYC is amended
  and authorized. Accounts are frozen on UPDATE only, when the status is not `CLEAN` (deployed on UAT1).
- **Account authorization**: FCUBS reads the highest SEQ_NO of the KYC; only `REIS_FINAL_STATUS = CLEAN` allows it.
- **REJECT -> BLOCKED** (bank decision).
- **REIS identity**: `systemId` = CIF for customers; for owners see "In the code (08/12/2026)".
  `account_manager_email` must match the REIS user exactly (case-sensitive). UAT value: `Test001` / `samer.elazabi@aiib.ly`.

## Still to do

Go-live checklist and the IT request list: [production-readiness.md](production-readiness.md). Daily checks:
[operations.md](operations.md) and `npm run report:daily`.

1. Vneuron: resend the webhook for REIS customer 302 (CIF 00005863); explain why a resubmitted BLOCKED customer became
   a new REIS customer; test document V1.1 (KYC002-KYC009); clean up duplicates before the stock import.
2. OBDX (Sanjeev, Tarek): IBAN on OBDX accounts, NAD account number format, `RESIDENT = Y` for Libyan residents.
3. Bank: production authorizing user (e.g. `FCATAUT`), SMS gateway and final texts, compliance mail address and relay,
   compliance approval of the OBDX defaults.
4. Production environment: see the checklist; the DBA request for the adapter's Oracle schema is in
   [production-database.md](production-database.md).
