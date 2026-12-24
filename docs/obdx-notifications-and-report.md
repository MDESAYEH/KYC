# OBDX messages, daily report, quieter logs (14/12/2026)

## Messages of the OBDX flow

Bank decision (Mohammed / Tarek, 14/12/2026), **OBDX customers only** (`STTM_CUSTOMER.MAKER_ID = OBDX_AUTH_MAKER_ID`):

| Event                                              | Message                                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| latest revision PENDING                            | SMS "under review" + mail to compliance (new customer waiting for their decision)                                                                 |
| latest revision BLOCKED (at once or after PENDING) | SMS "missing documents, visit a branch"                                                                                                           |
| account authorized by the adapter (CLEAN)          | SMS "account opened"; with NAD on, once NAD has answered (at most `OBDX_NOTIFY_NAD_WAIT_MS`, default 30 min), its text saying the outcome (below) |

- Phone: the number the customer entered in OBDX, `STTM_KYC_RETAIL.MOBILE_TEL_NO` (9XXXXXXXX, sent as 09XXXXXXXX).
  None or two different numbers: the message fails (`NO_VALID_PHONE`) and is retried.
- **Once:** each message has a row in `obdx_notification` (migration 1790000000008), written **before** it is sent.
  A message is never sent twice, even after a crash. See "Outcome of a send" below.
- `OBDX_NOTIFY_SINCE` (required): decisions and authorizations before it are never announced, so turning the feature
  on does not message every old test customer.
- **Channel** (`OBDX_NOTIFY_CHANNEL`):
  - `log` (default): nothing leaves the adapter: `obdx.sms.logged` (kind, number of digits, text length) and
    `obdx.complianceMail.logged` (customer, KYC, SEQ).
  - `masafa` (24/12/2026, `src/obdx-notify/masafa-sms.sender.ts`, Masafa SMS API Technical Specification 2026):
    `POST /api/Token` (`MASAFA_USERNAME`, `MASAFA_PASSWORD`, kept in memory, a new one once after a 401), then
    `POST /api/sms/send` with the number as `2189XXXXXXXX`, the text, `clientRequestId` = `aiib-<notification key>`
    (also the `Idempotency-Key` header; the gateway answers a repeat from its cache for 24 hours, 409
    `DUPLICATE_REQUEST` counts as sent) and `MASAFA_SENDER_ID` when set. `MASAFA_BASE_URL` (default
    `https://rasaelV2.almasafa.ly`), `MASAFA_TIMEOUT_MS` (default 15000). Logs `obdx.sms.accepted` with the
    clientRequestId and the gateway's transactionID; never the number, the text, the token or the password.
    Outcomes: 400, 401, 402, 403, 429, 502 and a connection never opened are `NOT_SENT` (retried with the same
    clientRequestId); a timeout, a reset connection, another status or an unreadable answer is `UNKNOWN`. The
    gateway may refuse an address it does not know (403 `IP_NOT_ALLOWED`): the server's outbound IP is registered with
    Masafa.
  - The compliance mail stays on the log channel until a mail server is given.
- "Account opened" with NAD on (Tarek, 24/12/2026), one message, text by NAD outcome (drafts in
  `DEFAULT_NAD_SMS_TEXTS`, replaced by `OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_OK` / `_NAD_PHONE` / `_NAD_FAILED`):
  - `ENROLLED`, `ALREADY_ENROLLED`: account opened and mobile payment active (`NAD_OK`);
  - `REJECTED` on the phone number: not activated because the number belongs to another person, visit a branch
    (`NAD_PHONE`);
  - any other `REJECTED`, `NAD_CONFLICT`, `GAVE_UP`: not activated, visit a branch (`NAD_FAILED`);
  - `NOT_ELIGIBLE` (not Libyan), or no answer within the wait: the plain `ACCOUNT_OPENED` text.

  While NAD may still answer the message is not claimed, so it is never sent twice; a retry of a claimed message
  never waits. NAD off: at once, plain text, as before.

- Texts: drafts in `DEFAULT_SMS_TEXTS`, replaced by `OBDX_SMS_TEXT_*` when the final wording is given.
- Logs: `obdx.notify.sent`, `obdx.notify.failed`, `obdx.notify.gaveUp`, `obdx.notify.unknown` (error),
  `obdx.notify.readFailed`, `obdx.notify.writeFailed`. Never the phone number nor the text.

### Outcome of a send (21/12/2026)

| What happened                                                                                                                                 | Status                                                               | Automatic resend                        |
| --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| Delivered                                                                                                                                     | `SENT`                                                               | —                                       |
| Surely not delivered: no valid phone, the phone could not be read, the sender threw `SendError(code, 'NOT_SENT')` (refused before acceptance) | `FAILED`, then `GAVE_UP` after `OBDX_NOTIFY_MAX_ATTEMPTS`            | yes, after `OBDX_NOTIFY_RETRY_DELAY_MS` |
| Maybe delivered: timeout, connection lost, `SendError(code, 'UNKNOWN')`, or **any other error** from the sender                               | `UNKNOWN` (log `obdx.notify.unknown`, reason `SEND_OUTCOME_UNKNOWN`) | **never**                               |
| Left `SENDING` longer than `OBDX_NOTIFY_STUCK_MS` (crash between claim and result, or the result could not be written)                        | `UNKNOWN`, `last_error = STUCK_SENDING` (reason `STUCK_SENDING`)     | **never**                               |

The gateway's sender decides `NOT_SENT` only when it is sure (for example an HTTP refusal that the gateway documents
as "not accepted"). The stuck check runs at the start of each pass, before anything is claimed, and compares
`updated_at` (set by the adapter's clock at each claim) with `OBDX_NOTIFY_STUCK_MS`. The service refuses to start
when a channel other than `log` does not declare its timeout (`timeoutMs` of the sender) or when
`OBDX_NOTIFY_STUCK_MS` is less than twice that timeout (L-6). One adapter instance only (see
[operations-single-instance-and-rollback.md](operations-single-instance-and-rollback.md)).

Resolving `UNKNOWN` (listed in the daily report): check the gateway's delivery report, then set `status = 'SENT'`
(delivered) or `status = 'FAILED', next_at = NULL` (not delivered: sent again on the next pass). Audit trail:
`attempts`, `last_error`, `updated_at` on the row and the `obdx.notify.*` log lines. No policy for a late message
(an SMS for a decision that is old by the time it can be sent) until the bank decides one.

## Daily report

`npm run report:daily [-- --pending-hours 24 --window-hours 24]`, read only, markdown on stdout:

1. latest revisions in E: `DATA` (correct in FLEXCUBE and authorize) or `OTHER` (REIS refusal / gave up), with the
   reason the adapter wrote;
2. PENDING older than `--pending-hours`;
3. webhooks not applied in `--window-hours` (local database);
4. OBDX accounts of CLEAN customers still unauthorized (when `OBDX_AUTH_ENABLED=true`);
5. NAD registrations failing or given up;
6. messages with an unknown outcome or given up;
7. messages HELD (never sent automatically) with the reason and the review state of the account;
8. when `OBDX_AUTH_ENABLED=true` and `OBDX_RECON_SINCE` / `OBDX_RECON_BUSINESS_SINCE` are set (even with the
   reconciliation off): the reconciliation scan, read only: authorized OBDX accounts the adapter never recorded, and
   an `INCOMPLETE` row for every branch the scan could not finish.

A section that cannot be read shows its Oracle code; the others still run. To mail it every morning, e.g. a cron line
on the server: `30 7 * * * cd /opt/KYC && node dist/tools/daily-report.js | mail -s "KYC daily report" <address>`.

## Quieter logs

A revision rechecked every minute with the same bad data used to log `kyc.submission.failed`,
`flexcube.trigger.item` and `flexcube.trigger.run` each minute. The first occurrence stays at warn / log; identical
repeats go to debug until the failure changes or the revision is sent.
