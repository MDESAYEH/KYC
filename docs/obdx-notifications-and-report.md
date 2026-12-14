# OBDX messages, daily report, quieter logs (14/12/2026)

## Messages of the OBDX flow

Bank decision (Mohammed / Tarek, 14/12/2026), **OBDX customers only** (`STTM_CUSTOMER.MAKER_ID = OBDX_AUTH_MAKER_ID`):

| Event | Message |
|---|---|
| latest revision PENDING | SMS "under review" + mail to compliance (new customer waiting for their decision) |
| latest revision BLOCKED (at once or after PENDING) | SMS "missing documents, visit a branch" |
| account authorized by the adapter (CLEAN) | SMS "account opened", whatever NAD does |

- Phone: the number the customer entered in OBDX, `STTM_KYC_RETAIL.MOBILE_TEL_NO` (9XXXXXXXX, sent as 09XXXXXXXX).
  None or two different numbers: the message fails (`NO_VALID_PHONE`) and is retried.
- **Once:** each message has a row in `obdx_notification` (migration 1790000000008), written **before** it is sent.
  A message is never sent twice, even after a crash (a `SENDING` row stays for an operator). Failures are retried
  after `OBDX_NOTIFY_RETRY_DELAY_MS` up to `OBDX_NOTIFY_MAX_ATTEMPTS`, then `GAVE_UP`.
- `OBDX_NOTIFY_SINCE` (required): decisions and authorizations before it are never announced, so turning the feature
  on does not message every old test customer.
- **Channel:** only `log` exists. Nothing leaves the adapter: `obdx.sms.logged` (kind, number of digits, text length)
  and `obdx.complianceMail.logged` (customer, KYC, SEQ). The SMS gateway and the mail server are plugged in behind
  `ISmsSender` / `IComplianceMailer` (`src/obdx-notify/senders.ts`) once the bank gives them.
- Texts: drafts in `DEFAULT_SMS_TEXTS`, replaced by `OBDX_SMS_TEXT_*` when the final wording is given.
- Logs: `obdx.notify.sent`, `obdx.notify.failed`, `obdx.notify.gaveUp`, `obdx.notify.readFailed`. Never the phone number
  nor the text.

## Daily report

`npm run report:daily [-- --pending-hours 24 --window-hours 24]`, read only, markdown on stdout:

1. latest revisions in E: `DATA` (correct in FLEXCUBE and authorize) or `OTHER` (REIS refusal / gave up), with the
   reason the adapter wrote;
2. PENDING older than `--pending-hours`;
3. webhooks not applied in `--window-hours` (local database);
4. OBDX accounts of CLEAN customers still unauthorized (when `OBDX_AUTH_ENABLED=true`);
5. NAD registrations failing or given up.

A section that cannot be read shows its Oracle code; the others still run. To mail it every morning, e.g. a cron line
on the server: `30 7 * * * cd /opt/KYC && node dist/tools/daily-report.js | mail -s "KYC daily report" <address>`.

## Quieter logs

A revision rechecked every minute with the same bad data used to log `kyc.submission.failed`,
`flexcube.trigger.item` and `flexcube.trigger.run` each minute. The first occurrence stays at warn / log; identical
repeats go to debug until the failure changes or the revision is sent.
