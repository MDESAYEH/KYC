import { assertSafeTableName, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/** A REIS decision of an OBDX customer that a message follows (latest revision only). */
export interface CustomerDecision {
  customerNo: string;
  kycRefNo: string;
  seqNo: number;
  /** PENDING or BLOCKED */
  finalStatus: string;
}

/**
 * Decisions of OBDX customers (STTM_CUSTOMER.MAKER_ID = the OBDX maker): the LATEST revision of their KYC answered
 * since :sinceDate (database clock, normalized YYYY-MM-DDTHH:MI:SS) with REIS_FINAL_STATUS PENDING or BLOCKED. Branch customers are never listed (OBDX only, bank
 * decision 14/12/2026). CLEAN needs no row here: "account opened" follows the authorization of the account.
 */
export const obdxDecisionsSql = (stagingTable: string): string => {
  const t = assertSafeTableName(stagingTable);
  return `
  SELECT * FROM (
    SELECT c.CUSTOMER_NO, p.KYC_REF_NO, p.SEQ_NO, p.REIS_FINAL_STATUS
      FROM ${t} p
      JOIN STTM_CUSTOMER_CUSTOM c ON c.KYC_REF_NO = p.KYC_REF_NO
      JOIN STTM_CUSTOMER cu ON cu.CUSTOMER_NO = c.CUSTOMER_NO
     WHERE cu.MAKER_ID = :makerId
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
