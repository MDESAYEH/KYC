# One instance, and rollback of the phases 1–4 (final review, 21/12/2026)

## One adapter instance (M-8)

The adapter must run as **one** process: the systemd unit `kyc.service` on UAT1 (and in production). Do not start
`npm run start:prod` / `node dist/main` by hand while the service runs. The CLI tools (`report:daily`,
`check:oracle-sql`, `backup:sqlite`) read only and may run beside it.

What protects against a second instance today, and what does not:

| Step | Protection | Holds across instances? |
|---|---|---|
| A message (SMS / compliance mail) | `obdx_notification` primary key `<kind>:<ref>`, written before the send (`claimNew`, `hold`) | yes (same database) |
| Recording an account (`recordAuthorized`, `recordForReview`) | `obdx_account` primary key, `orIgnore` | yes |
| An interrupted send (`SENDING` -> `UNKNOWN`) | `OBDX_NOTIFY_STUCK_MS` at least twice every channel timeout (L-6): a send still running cannot be that old | yes |
| NAD enrollment | none: `findNadDue` does not claim the row | **no**: two instances may enroll the same account; the second gets 409, is looked up and verified (no false success, one extra call) |
| Authorization (SOAP) | none in the adapter; FLEXCUBE refuses a second authorization of the same record | partly: one failed call logged |
| Reconciliation | primary key on the review row; it never completes anything | yes |
| Pass pacing (scheduler, reconciliation interval, authorization retry counters) | in memory | no, and not meant to: pacing only, never a duplicate guard |

The local database is SQLite (one file, one host). It cannot be shared between hosts. The production database is
not decided yet; a second instance would need at least a claim on NAD rows (e.g. `UPDATE ... SET nad_status =
'ENROLLING' WHERE nad_status IN (...)` with a lease), which is a design decision to take with that database. No lock,
dependency or infrastructure was added.

## Rollback (M-9)

No migration was added by the phases: rolling back is a code rollback only. The rows written with the new values
stay, and the old code (main `30e7159`) must not turn them into actions it can no longer judge.

**Before the rollback**

1. Count the new values (SQLite, read only):

   ```sql
   SELECT nad_status, COUNT(*) FROM obdx_account GROUP BY nad_status;
   SELECT status, COUNT(*) FROM obdx_notification GROUP BY status;
   ```

2. Set `OBDX_NAD_ENABLED=false` in `/opt/KYC/.env` (separate approval at the time). Reason: main treats any 409 as
   a success (`ALREADY_ENROLLED` without a lookup). With NAD off, the old code cannot fall back to that behaviour.
   NAD stays off until the code with the 409 check (phase 2) is back.
3. Keep a copy of the SQLite file (`npm run backup:sqlite`).

**What each new value does under main 30e7159** (checked by `test/final-review.test.ts`, "rollback to main")

| Value | Where | Under main | Action |
|---|---|---|---|
| `VERIFY_PENDING` | obdx_account | not NAD-due (main reads `PENDING` only): left alone | **never** set it to `PENDING` by hand: main would enroll again and take the 409 as a success. Leave it until phase 2 is back |
| `NAD_CONFLICT` | obdx_account | left alone | none; a person checks with NAD/CBL |
| `REVIEW_MANUAL` / `REVIEW_NOT_CLEAN` | obdx_account | not NAD-due; not announced because the `HELD` row exists | none; do not set `PENDING` while NAD is off |
| `HELD` | obdx_notification | never retried (main retries `FAILED` only), never claimed again (primary key) | none |
| `UNKNOWN` | obdx_notification | never retried, never claimed again | a person checks the gateway; no change |
| `SENDING` written after the rollback and left by a crash | obdx_notification | stays `SENDING` (main has no stuck check) | listed by hand: `SELECT * FROM obdx_notification WHERE status = 'SENDING'` |
| `AUTHORIZING` | — | not implemented (H-3 design waits for approval) | — |

**After the rollback**

- Daily report of main: it does not show the new values. Use the queries above until the phases are back.
- Rolling forward again needs nothing: the new code reads every value the old one left.
- Restoring the SQLite copy is only for damaged data: it loses every row written after the copy (messages sent
  after it would be sent again).
