# Daily operations

Read-only checks for the person who watches the integration (DBeaver on the FLEXCUBE database, schema `OBPPRD`; run one
statement at a time, without a trailing `;`). Nothing pages anyone yet: these replace an alert.

## 1. Is the service alive and sending?

```bash
systemctl is-active kyc.service
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/health/ready        # 200
journalctl -u kyc.service --since today --no-pager | grep -c "outcome: 'sent'"
journalctl -u kyc.service --since today --no-pager | grep -E "flexcube.sync.failed|scanTimeFailed|securityRejected" | tail
```

## 2. Customers stopped in E (the trigger) and why

```sql
SELECT t.CUSTOMER_NO, s.KYC_REF_NO, s.SEQ_NO, s.RETRY_COUNT, s.RES_DATE,
       DBMS_LOB.SUBSTR(s.RESPONSE, 300, 1) AS REASON
  FROM OBPPRD.STTM_CUSTOMER_CUSTOM t
  JOIN OBPPRD.STTM_KYC_REIS_PAYLOAD_CUSTOM s ON s.KYC_REF_NO = t.KYC_REF_NO
 WHERE t.READY_TO_SCAN = 'E'
   AND s.SEQ_NO = (SELECT MAX(h.SEQ_NO) FROM OBPPRD.STTM_KYC_REIS_PAYLOAD_CUSTOM h WHERE h.KYC_REF_NO = s.KYC_REF_NO)
 ORDER BY s.RES_DATE DESC
```

- `"stage":"VALIDATION"`: data missing or invalid in FLEXCUBE. Correct it: the adapter checks again every
  `FLEXCUBE_SYNC_RECHECK_DELAY_MS` and sends it.
- `REIS_ONBOARDING_HTTP_ERROR`: REIS refused the data (the `detail` gives REIS' reason). Correct it in FLEXCUBE.
- `attempts`: REIS could not be reached after every attempt. Once REIS is back, set `READY_TO_SCAN = 'R'` on the CIF.

## 3. Waiting for the compliance decision (PENDING) for more than 2 days

```sql
SELECT t.CUSTOMER_NO, s.KYC_REF_NO, s.SEQ_NO, s.RES_DATE
  FROM OBPPRD.STTM_KYC_REIS_PAYLOAD_CUSTOM s
  JOIN OBPPRD.STTM_CUSTOMER_CUSTOM t ON t.KYC_REF_NO = s.KYC_REF_NO
 WHERE s.PROCESS_STATUS = 'S' AND s.REIS_FINAL_STATUS = 'PENDING'
   AND s.RES_DATE < SYSDATE - 2
 ORDER BY s.RES_DATE
```

If compliance has decided in REIS and the row is still `PENDING`, the callback did not arrive: check the webhook log
(`journalctl -u kyc.service | grep customerStatus`) and REIS' call log.

## 4. Revaluations waiting (R not taken)

```sql
SELECT t.CUSTOMER_NO, t.KYC_REF_NO, t.SCAN_TIME
  FROM OBPPRD.STTM_CUSTOMER_CUSTOM t
 WHERE t.READY_TO_SCAN = 'R'
```

An `R` stays while the previous submission waits for REIS' decision (query 3): normal. An `R` whose KYC has nothing
pending should be taken within seconds.

## 5. Today in numbers

```sql
SELECT s.PROCESS_STATUS, s.REIS_FINAL_STATUS, COUNT(*) AS N
  FROM OBPPRD.STTM_KYC_REIS_PAYLOAD_CUSTOM s
 WHERE s.REQ_DATE >= TRUNC(SYSDATE)
 GROUP BY s.PROCESS_STATUS, s.REIS_FINAL_STATUS
 ORDER BY 1, 2
```

Never repair by hand: no DELETE of staging rows, no manual `REIS_FINAL_STATUS` (CLAUDE.md). The only manual action is
setting the trigger back to `U` (never sent) or `R` (send again).
