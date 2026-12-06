# Status — 06/12/2026

## Done on UAT1

- **First KYC sent to REIS UAT and CLEAN** (19/11/2026): CIF `00005818`, KYC `001ZKYC26151004Q`, SEQ_NO 1
  (= `STTM_CUSTOMER.MOD_NO`), REIS customer id 247. Staging row `S` / `CLEAN`, trigger `P`.
- Connectivity: 10.250.100.28 -> 10.250.40.1:443 open; REIS UAT certificate renewed; bank CA in
  `/etc/kyc/aiib-ca.pem` (`NODE_EXTRA_CA_CERTS`).
- Webhook `POST /customerStatus` on port 3000 with a bearer token, called by REIS UAT (20/11: PENDING -> BLOCKED).

## In the code (20/11/2026)

- Automatic sending from the trigger table, always on as a systemd service: every CIF FCUBS sets to `U` is sent,
  the result is written back. Interval from `.env` (default 10 s). Failed sends are retried
  (`FLEXCUBE_SYNC_MAX_ATTEMPTS`, `FLEXCUBE_SYNC_RETRY_DELAY_MS`). See [flexcube-sync.md](flexcube-sync.md).
- Single-KYC trial tools, the legacy KYC_MASTER poller and the operations CLI were removed. An offline regression suite
  (`npm test`, no database or network) was added on 01/12/2026.
- **Revaluation (trigger `R`)** and **`SCAN_TIME`** (02/12/2026, agreed with Finexta on 01/12/2026): see below.

## Agreed contracts

- **Trigger table** (Finexta, 19/11 and 01/12): FCUBS sets `U` (new CIF: first submission, `SEQ_NO = MOD_NO`) or `R`
  (authorized change of a field sent to REIS: new submission, highest `SEQ_NO + 1`); the API sets `P` / `E`. FCUBS never
  writes the staging table. `U` on a KYC already submitted sends nothing.
- **Timestamps in `STTM_CUSTOMER_CUSTOM`** (added by Finexta 01/12, `DATE`, nullable), both written by the API before
  each send when `FLEXCUBE_SCAN_TIME_ENABLED=true`: `SCAN_TIME` (SYSDATE) and, when still empty, `KYC_CREATION_TIME`
  (`STTM_KYC_MASTER.MAKER_DT_STAMP`, bank decision 02/12).
- **Account manager**: LOV from a table kept by the bank (01/12); first record `Test001` / `samer.elazabi@aiib.ly`.
- **OBDX**: an API that authorizes OBDX accounts only was requested from Finexta (01/12); waiting for its specification.
- **Account authorization**: FCUBS reads the highest SEQ_NO of the KYC; only `REIS_FINAL_STATUS = CLEAN` allows it.
- **REJECT -> BLOCKED** (bank decision).
- **REIS identity**: `systemId` = CIF. `account_manager_email` must match the REIS user exactly (case-sensitive).
  UAT value: `Test001` / `samer.elazabi@aiib.ly`.

## Still to do

Go-live checklist: [production-readiness.md](production-readiness.md). Daily checks: [operations.md](operations.md).

1. Finexta: the `R` customization (work in progress on 01/12). Until then a KYC change can be revalued by setting
   `READY_TO_SCAN = 'R'` on its CIF (tested 02/12 on CIF `00005822`: SEQ 2 sent, `PENDING`).
2. Compliance decisions in REIS for KYC001 (CIF `00005863`) and CIF `00005822` (SEQ 2): the callback end to end after
   the 02/12 changes.
3. Test document V1.1 (Vneuron): KYC002-KYC009.
4. Account manager list (compliance) in REIS and in the FLEXCUBE LOV table.
5. Production environment: see the checklist.
