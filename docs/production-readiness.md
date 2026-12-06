# Production readiness (06/12/2026)

What has to be true before the adapter runs against production FLEXCUBE and production REIS. Owner in brackets.

## 1. Proven on UAT1 before go-live

| # | Check | Status |
|---|---|---|
| 1.1 | Individual sent, REIS `CLEAN`, `REIS_FINAL_STATUS = CLEAN` | done (19-20/11) |
| 1.2 | Corporate with a related company (formId 4), `CLEAN` | done (25/11) |
| 1.3 | `PENDING`, then the callback sets `BLOCKED` on the right row | done (20/11, before the 02/12 changes) |
| 1.4 | `PENDING`, then the callback sets `CLEAN` after the compliance decision (KYC001, CIF `00005863`) | waiting for compliance |
| 1.5 | Revaluation `R`: new `SEQ_NO`, old row unchanged, `SCAN_TIME` written | done (02/12, CIF `00005822`) |
| 1.6 | Callback of a revaluation `PENDING` applied to the new row (CIF `00005822`, SEQ 2) | waiting for compliance |
| 1.7 | Test document V1.1 (Vneuron): KYC002-KYC009, actual results filled | to do (bank + compliance) |
| 1.8 | Finexta `R` customization: FCUBS sets `R` on an authorized change of a listed field | Finexta, in progress |
| 1.9 | Account opening refused unless the highest `SEQ_NO` is `CLEAN` | Finexta, to demonstrate |

## 2. Production environment (bank IT)

- A dedicated server (UAT1 also hosts the CEO dashboard). Node.js LTS, `/opt/KYC`, `deploy/kyc.service`.
- Outbound: server -> production REIS on 443; the bank CA in `/etc/kyc/aiib-ca.pem` (`NODE_EXTRA_CA_CERTS`).
- Inbound: production REIS -> webhook, through HTTPS (reverse proxy or load balancer in front of port 3000). Only REIS'
  address allowed.
- Oracle: a dedicated FLEXCUBE user with SELECT on the STTM tables read, INSERT / UPDATE on
  `STTM_KYC_REIS_PAYLOAD_CUSTOM`, UPDATE on `STTM_CUSTOMER_CUSTOM` (`READY_TO_SCAN`, `SCAN_TIME`, `KYC_CREATION_TIME`).
  No DELETE (staging rows are history).
- `.env` (mode 600, root only): production REIS URL / tenant / user / password, a NEW `WEBHOOK_BEARER_TOKEN` (never the
  UAT one), `NODE_ENV=production`, `DB_SQLITE_PATH` on a backed-up disk.
- Backups: the SQLite case database (`npm run backup:sqlite`) daily, kept with the server backups.

## 3. Data and reference values (bank + Vneuron)

- Account managers: the compliance list loaded in REIS and in the FLEXCUBE LOV table, same login and e-mail
  (case-sensitive, no spaces).
- Reference codes (countries, professions, products, legal entity, activity, source of income, relationships): the
  production REIS lists identical to the codes FLEXCUBE stores (`npm run mappings:seed` loads identity mappings).
- Mandatory fields enforced in FLEXCUBE (Finexta): source of income (individuals and companies), annual turnover
  (companies), Latin names, account manager.
- Existing customers: decide with Finexta whether old KYCs are sent (`FLEXCUBE_SYNC_START_DATE` cut-off, or none).

## 4. Go-live steps

1. Deploy as in [deployment-uat1.md](deployment-uat1.md) with `FLEXCUBE_POLL_ENABLED=false`.
2. `npm run migration:run`, `npm run check:oracle-sql` (every statement `OK` on the production database).
3. `curl http://127.0.0.1:3000/health/ready` -> 200.
4. Webhook test from REIS production with the new token: `customerStatus.processed` (or `UNKNOWN_CASE` 404 for a test id).
5. First customers with `FLEXCUBE_SYNC_CIF_ALLOWLIST=<one CIF>`, `FLEXCUBE_POLL_ENABLED=true`; check the staging row.
6. Empty the allow-list (every CIF), restart, watch [operations.md](operations.md) for a day.

## 5. Open, not blocking a first go-live

- OBDX account authorization API (Finexta): needed only if online onboarding is in scope.
- Callback per-submission identifier (question to REIS, [callback-revision-binding.md](callback-revision-binding.md)).
- `npm audit`: glob / minimatch (moderate) under typeorm 0.3; removed only by typeorm 1.x.
- Alerts: nothing pages anyone; [operations.md](operations.md) lists the daily checks.
