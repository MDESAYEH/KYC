# Production database of the adapter (decision 16/12/2026)

**Oracle, in its own schema** (e.g. `KYC_ADAPTER`) on the bank's Oracle. Not SQLite (one file on the application
server, refused with `NODE_ENV=production`), not a new engine such as Postgres.

|                                             | Oracle (chosen)                                | Postgres                   | SQLite (UAT1 today)          |
| ------------------------------------------- | ---------------------------------------------- | -------------------------- | ---------------------------- |
| Already run, backed up, watched by the bank | yes (FLEXCUBE)                                 | no: new server, new skills | no: a file on the app server |
| Driver in the adapter                       | yes (`oracledb`, Thin mode, no client install) | to add                     | yes                          |
| High availability, point-in-time recovery   | the bank's existing setup                      | to build                   | none                         |
| Allowed by the adapter in production        | yes                                            | no                         | no                           |

The schema is separate from FLEXCUBE's: the adapter's tables are its own history (cases, callback audit, OBDX
accounts, messages), and the FLEXCUBE integration user (`REIS_KYC`) keeps only the FLEXCUBE grants of
[production-readiness.md](production-readiness.md) section 2.5. Details of the code: [persistence.md](persistence.md).

## Request to the bank's DBA (to forward)

1. **A schema / user for the adapter**, e.g. `KYC_ADAPTER`, on the production Oracle (the FLEXCUBE instance or
   another, your choice; Oracle 12.2 or later, 19c is fine). Default tablespace with a quota (1 GB is ample to start).
   A new password, sent by a secure channel; tell us the password expiry rule of the profile so the service does not
   stop on an expired password.
2. **Rights**: `CREATE SESSION`, plus `CREATE TABLE` and `CREATE SEQUENCE` for the one-time creation of 5 tables
   (`npm run migration:run`). If you prefer, run `deploy/oracle/kyc-adapter-schema.sql` yourself as that user, and the
   adapter needs `CREATE SESSION` only. No right on any other schema.
3. **Connection**: host, port and service name (Easy Connect `host:1521/SERVICE`), and the network opened from the
   adapter's server to that port.
4. **Backup**: include the schema in the regular Oracle backups.
5. **Time zone**: confirm the database server's time zone (the application server will use the same, Africa/Tripoli).
6. Optional: a read-only account on the adapter's tables for monitoring (DBeaver).

Unchanged and still needed on the FLEXCUBE side: the integration user's grants (section 2.5 of
production-readiness.md), including `SELECT` on `STTM_CUST_ACCOUNT` and `STTB_RECORD_LOG`.

## Tables owned by another schema (DB_ORACLE_SCHEMA)

When the DBA creates the tables under one user (e.g. `KYC_OWNER`, by running `deploy/oracle/kyc-adapter-schema.sql`
as that user) and the adapter connects as another (e.g. `REIS_KYC` or `KYC_APP`):

- grants to the connecting user: `SELECT`, `INSERT`, `UPDATE` on the 6 tables (`KYC_CASE`, `REFERENCE_MAPPING`,
  `WEBHOOK_EVENT`, `OBDX_ACCOUNT`, `OBDX_NOTIFICATION`, `KYC_MIGRATIONS`); no `DELETE`, no `CREATE`;
- `.env`: `DB_ORACLE_USER=<connecting user>` and `DB_ORACLE_SCHEMA=<owner>`. Each new pooled session runs
  `ALTER SESSION SET CURRENT_SCHEMA = <owner>`, so every table name (entities and raw SQL) resolves in the owner's
  schema;
- `npm run migration:run` is refused with `DB_ORACLE_SCHEMA` set (TypeORM looks for its migrations table among the
  connecting user's own tables): later schema changes are run by the owner, from the DBA script.

Checked on Oracle Free 23 (25/12/2026): tables created by the script as `KYC_OWNER`, `KYC_APP` with
`CREATE SESSION` and the grants only; without `DB_ORACLE_SCHEMA` the adapter gets ORA-00942, with it the
repositories work (insert, the raw-SQL announce query, read).

## Steps on the server (once the DBA has answered)

1. `.env` from `deploy/env.production.example`: `NODE_ENV=production`, `DB_TYPE=oracle`, `DB_ORACLE_*`.
2. `npm run migration:run` (or the DBA's script): `Applied: OracleSchema1791000000000`, then `No pending migrations.`
3. `npm run mappings:seed` if the reference mappings are used, then the go-live steps of production-readiness.md.
4. Production starts with empty tables: UAT1's SQLite data (test customers) is not copied.
5. In `/etc/cron.d/kyc-maintenance` keep only the daily report: the SQLite backup line is for UAT1.

## Checked before delivery (16/12/2026)

On Oracle Database 23ai Free and 21c XE (local containers, throw-away data): the whole test suite with the Oracle runs
enabled (`npm run test:oracle`), the migration up / down / up, the DBA script on a fresh user followed by
`migration:run` ("No pending migrations"), TypeORM's schema comparison (no difference), and the application started
with `NODE_ENV=production`, `DB_TYPE=oracle`: `/health/ready` 200, database `up`. To repeat on the bank's
pre-production Oracle before go-live.
