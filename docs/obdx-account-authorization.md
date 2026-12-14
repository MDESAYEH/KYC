# Authorization of accounts opened from OBDX

Status: implemented, **off by default** (`OBDX_AUTH_ENABLED`). Turn it on once:

- the FLEXCUBE user of the adapter has `SELECT` on `STTM_CUST_ACCOUNT` (Tarek);
- a FLEXCUBE checker user exists for the adapter, different from the maker `FCATOP` (Issa);
- Finexta confirms that an unauthorized OBDX account is in `STTM_CUST_ACCOUNT` with `AUTH_STAT = 'U'`.

## Flow

Every `OBDX_AUTH_INTERVAL_MS` the adapter lists the accounts to authorize (`src/obdx-auth/obdx-account.source.ts`):

| Condition | Why |
|---|---|
| `AUTH_STAT = 'U'`, `RECORD_STAT = 'O'`, `ONCE_AUTH = 'N'` | a new open account, never authorized (a modification of an old account is never authorized here) |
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
