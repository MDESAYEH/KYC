import { assertSafeTableName, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/** A REIS decision of an OBDX customer that a message follows (latest revision only). */
export interface CustomerDecision {
  customerNo: string;
  kycRefNo: string;
  seqNo: number;
  /** PENDING or BLOCKED */
  finalStatus: string;
}

/** FLEXCUBE function of the customer maintenance (STDCIF): its rows in STTB_RECORD_LOG carry each customer revision. */
export const CUSTOMER_FUNCTION_ID = 'STDCIF';

/**
 * True when the customer `customerNoExpr` (a column of the outer query) was CREATED by the OBDX maker: its first
 * revision (MOD_NO 1, KEY_ID ~STTM_CUSTOMER~<customer>~, function STDCIF) in STTB_RECORD_LOG has MAKER_ID :makerId.
 * Binds :cifFunctionId and :makerId. Later revisions (a branch user correcting the customer) do not change it.
 * Read-only; plain SQL also run on SQLite by the tests.
 */
export const createdByObdxSql = (customerNoExpr: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(customerNoExpr)) {
    throw new Error(`createdByObdxSql: invalid column reference ${customerNoExpr}`);
  }
  return `EXISTS (SELECT 1 FROM STTB_RECORD_LOG o
                    WHERE o.FUNCTION_ID = :cifFunctionId
                      AND o.KEY_ID = '~STTM_CUSTOMER~' || ${customerNoExpr} || '~'
                      AND o.MOD_NO = 1
                      AND o.MAKER_ID = :makerId)`;
};

/**
 * Decisions of OBDX customers: the LATEST revision of their KYC answered since :sinceDate (database clock, normalized
 * YYYY-MM-DDTHH:MI:SS) with REIS_FINAL_STATUS PENDING or BLOCKED. Branch customers are never listed (OBDX only, bank
 * decision 14/12/2026). CLEAN needs no row here: "account opened" follows the authorization of the account.
 *
 * An OBDX customer is one whose CREATION (STDCIF, MOD_NO 1 in STTB_RECORD_LOG) was made by the OBDX maker. Not
 * STTM_CUSTOMER.MAKER_ID: that column holds the LAST maker, so a customer modified by a branch user afterwards (UAT1:
 * 00005903 -> AIIB0040, 00005816 -> AIIB0040) would drop out of the messages. A customer whose creation row is missing
 * is not listed (no message rather than a message to a branch customer).
 */
export const obdxDecisionsSql = (stagingTable: string): string => {
  const t = assertSafeTableName(stagingTable);
  return `
  SELECT * FROM (
    SELECT c.CUSTOMER_NO, p.KYC_REF_NO, p.SEQ_NO, p.REIS_FINAL_STATUS
      FROM ${t} p
      JOIN STTM_CUSTOMER_CUSTOM c ON c.KYC_REF_NO = p.KYC_REF_NO
     WHERE ${createdByObdxSql('c.CUSTOMER_NO')}
       AND p.REIS_FINAL_STATUS IN (:pendingStatus, :blockedStatus)
       AND p.RES_DATE >= TO_DATE(:sinceDate, 'YYYY-MM-DD"T"HH24:MI:SS')
       AND p.SEQ_NO = (SELECT MAX(x.SEQ_NO) FROM ${t} x WHERE x.KYC_REF_NO = p.KYC_REF_NO)
     ORDER BY p.RES_DATE)
   WHERE ROWNUM <= :maxRows`;
};

/** The mobile number the customer entered in OBDX (its KYC: STTM_KYC_RETAIL.MOBILE_TEL_NO, filled by OBDX). */
export const customerPhoneSql = `
  SELECT k.MOBILE_TEL_NO
    FROM STTM_CUSTOMER_CUSTOM c
    JOIN STTM_KYC_RETAIL k ON k.KYC_REF_NO = c.KYC_REF_NO
   WHERE c.CUSTOMER_NO = :customerNo AND k.MOBILE_TEL_NO IS NOT NULL`;

export class NotifySource {
  private readonly decisionsSql: string;

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    stagingTable: string,
    private readonly makerId: string,
  ) {
    this.decisionsSql = obdxDecisionsSql(stagingTable);
  }

  /** `since`: normalized by normalizeSyncStartDate (YYYY-MM-DDTHH:MI:SS, database clock). */
  async findDecisions(since: string, maxRows: number): Promise<CustomerDecision[]> {
    const rows = await this.db.query(this.decisionsSql, {
      cifFunctionId: CUSTOMER_FUNCTION_ID,
      makerId: this.makerId,
      pendingStatus: 'PENDING',
      blockedStatus: 'BLOCKED',
      sinceDate: since,
      maxRows,
    });
    return rows.map((r) => ({
      customerNo: String(r.CUSTOMER_NO ?? '').trim(),
      kycRefNo: String(r.KYC_REF_NO ?? '').trim(),
      seqNo: Number(r.SEQ_NO),
      finalStatus: String(r.REIS_FINAL_STATUS ?? '').trim(),
    }));
  }

  /** The raw mobile number; null when none or several different ones. */
  async phoneOf(customerNo: string): Promise<string | null> {
    const rows = await this.db.query(customerPhoneSql, { customerNo });
    const values = [
      ...new Set(rows.map((r) => String(r.MOBILE_TEL_NO ?? '').trim()).filter(Boolean)),
    ];
    return values.length === 1 ? values[0] : null;
  }
}
