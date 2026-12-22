# Production readiness (14/12/2026, database decision 16/12/2026)

What has to be true before the adapter runs against production FLEXCUBE and production REIS. Owner in brackets.

## 1. Proven on UAT1

| # | Check | Status |
|---|---|---|
| 1.1 | Individual sent, REIS `CLEAN`, `REIS_FINAL_STATUS = CLEAN` | done (19-20/11) |
| 1.2 | Corporate with owners, `CLEAN`; owner systemId `<company CIF>-<document>` | done (08/12) |
| 1.3 | `PENDING`, then the callback sets `BLOCKED` on the right row | done (20/11, 08/12) |
| 1.4 | `PENDING`, then the callback sets `CLEAN` (CIF `00005863`, REIS customer 302) | fix deployed 14/12, waiting for REIS to resend the webhook |
| 1.5 | Revaluation `R`: new `SEQ_NO`, old row unchanged, `SCAN_TIME` written, sent at once | done (02/12, 12/12) |
| 1.6 | Callback of a revaluation (CIF `00005822`, SEQ 2) | done (14/12, `BLOCKED` applied) |
| 1.7 | Company update with added / changed owners, repeated document number | done (14/12 after the Vneuron fix: 00005884 SEQ 6, 00005889 SEQ 4 `CLEAN`) |
| 1.8 | Finexta `R` on an authorized KYC change; freeze / unfreeze trigger on `REIS_FINAL_STATUS` | done (Finexta, 08-14/12) |
| 1.9 | Account opening refused unless the highest `SEQ_NO` is `CLEAN` | confirmed by Finexta (14/12) |
| 1.10 | OBDX customer: English names, defaults (channel 02, INVS, PEP N, SALR), `CLEAN` | done (12-14/12, 00005903 / 00005904) |
| 1.11 | OBDX account authorized by the adapter (AuthorizeIACustAcc) after `CLEAN` | done (14/12, user TEST004) |
| 1.12 | Test document V1.1 (Vneuron): KYC002-KYC009, actual results filled | to do (bank + compliance) |
| 1.13 | NAD registration of an authorized OBDX account | blocked: IBAN not generated, account number 16 digits (NAD: 10-15) |
| 1.14 | OBDX messages in log mode (`OBDX_NOTIFY_ENABLED=true`, channel `log`) | to run on UAT1 |

## 2. What to ask bank IT (one list)

1. **Server**: dedicated (UAT1 also hosts the CEO dashboard), Linux, Node.js 22 LTS, `/opt/KYC`, systemd
   (`deploy/kyc.service`), a backed-up disk for `/opt/KYC/var` and `/var/backups/kyc`.
2. **Outbound from the server** (443 unless stated):
   - production REIS;
   - production FLEXCUBE Oracle (1521);
   - production FCUBSIAService gateway (HTTP port of the gateway) for OBDX account authorization;
   - production NAD gateway;
   - later: SMS gateway, mail relay.
3. **Inbound**: production REIS -> webhook through HTTPS (reverse proxy / load balancer in front of port 3000),
   REIS' address only.
4. **Bank CA** in `/etc/kyc/aiib-ca.pem` (`NODE_EXTRA_CA_CERTS`, already in `deploy/kyc.service`).
5. **Oracle user** (no DELETE, staging rows are history):
   - SELECT: `STTM_CUSTOMER`, `STTM_CUSTOMER_CUSTOM`, `STTM_KYC_*` read by the adapter, `STTM_CUST_ACCOUNT`,
     `STTB_RECORD_LOG`, `STTM_CUST_PERSONAL`, `ALL_TAB_COLUMNS` metadata;
   - INSERT / UPDATE: `STTM_KYC_REIS_PAYLOAD_CUSTOM`;
   - UPDATE: `STTM_CUSTOMER_CUSTOM` (`READY_TO_SCAN`, `SCAN_TIME`, `KYC_CREATION_TIME`).
6. **FLEXCUBE authorizing user** for OBDX accounts (e.g. `FCATAUT`, Finexta 14/12): rights to authorize `IADCUSAC`
   through the gateway with source `FCAT`. Never `FCATOP` (ST-VALS-100 "Maker Cannot Authorize the Record").
7. **Secrets, all new** (the UAT values were shown in a chat on 14/12): REIS password, Oracle password, webhook token
   (given to Vneuron by a secure channel), NAD API key.
8. **Production database of the adapter**: decided 16/12/2026, **Oracle** in its own schema (e.g. `KYC_ADAPTER`),
   not the FLEXCUBE user. The DBA request (schema, rights, connection, backup, time zone) is in
   [production-database.md](production-database.md).

`.env` template: `deploy/env.production.example`. Backup and daily report: `deploy/kyc-maintenance.cron`.

## 3. Data and reference values (bank + Vneuron)

- Account managers: the compliance list loaded in REIS and in the FLEXCUBE LOV table, same login and e-mail
  (case-sensitive). `Test001` / Samer's e-mail is a UAT value only.
- Reference codes identical in production REIS and FLEXCUBE (`npm run mappings:seed`).
- Mandatory fields enforced in FLEXCUBE (Finexta 14/12): retail `BIRTH_DATE`, `NATIONALITY`, `LOCAL_ADDR_COUNTRY`,
  `RESIDENT`, `PEP`, English first / last name; corporate `CRP_BUSINESS_NAME`, `PARENT_CMPNY_COUNTRY`, `ACC_PURPOSE`;
  corporate key persons `TIN`, English `NAME`.
- OBDX defaults approved by compliance (occupation, source of income, income, product `SALR`, channel `02`): they
  drive the REIS risk score of every OBDX customer. `RESIDENT` for a Libyan resident must be `Y` (OBDX set `N`, 14/12).
- Existing customers: decide with Finexta whether old KYCs are sent (`FLEXCUBE_SYNC_START_DATE`, or none).
- Vneuron: clean up the duplicate UAT requests before the customer stock is imported.

## 4. Go-live steps

1. Deploy as in [deployment-uat1.md](deployment-uat1.md) with the production `.env` (`FLEXCUBE_POLL_ENABLED=false`,
   OBDX / NAD / messages off).
2. `npm run migration:run` on the adapter's Oracle schema (or the DBA runs `deploy/oracle/kyc-adapter-schema.sql`),
   then `npm run check:oracle-sql`: every statement `OK` on the production FLEXCUBE database.
3. `curl http://127.0.0.1:3000/health/ready` -> 200.
4. Webhook test from REIS production with the new token: `customerStatus.processed`.
5. One customer: `FLEXCUBE_SYNC_CIF_ALLOWLIST=<CIF>`, `FLEXCUBE_POLL_ENABLED=true`; check the staging row.
6. Empty the allow-list, restart, read `npm run report:daily` for a few days.
7. OBDX: `OBDX_AUTH_ENABLED=true` with the production authorizing user, `check:oracle-sql`, one OBDX customer.
8. NAD and messages once their open items are closed (1.13, SMS gateway, mail relay, final texts).
9. Install `deploy/kyc-maintenance.cron` without the SQLite backup line (report 07:30; the Oracle schema is in the
   bank's backups).

## 5. Accepted, not blocking

- `npm audit`: 4 moderate (glob / minimatch). Build tooling (`@nestjs/cli`) and TypeORM's directory loader, which the
  adapter never uses (entities and migrations are passed as classes, no glob pattern, no external input). Removed only
  by TypeORM 1.x (breaking): revisit after go-live.
- Callback per-submission identifier (question to REIS, [callback-revision-binding.md](callback-revision-binding.md)).
- REIS created a new customer (302) when a BLOCKED customer (286) was resubmitted: compliance question to Vneuron;
  the adapter follows the REIS customer of the current revision (fix 14/12).
