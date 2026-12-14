import { IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/** An account opened from OBDX and waiting for authorization. */
export interface PendingObdxAccount {
  branch: string;
  account: string;
  modNo: number | null;
  customerNo: string;
}

/**
 * Accounts OBDX opened (MAKER_ID = the OBDX maker, FCATOP) that were never authorized, of a customer whose KYC
 * REIS cleared:
 *  - the account: AUTH_STAT U, RECORD_STAT O, ONCE_AUTH N (a new account, never a modification of an old one);
 *  - the customer: every trigger row is P (nothing waits to be sent or failed) and the LATEST SEQ_NO of its KYC is
 *    CLEAN. An older CLEAN does not count when a later submission is pending, blocked or failed.
 * Read only: the authorization itself goes through FCUBSIAService.
 */
export const pendingObdxAccountsSql = (stagingTable: string): string => `
  SELECT * FROM (
    SELECT a.BRANCH_CODE, a.CUST_AC_NO, a.MOD_NO, a.CUST_NO
      FROM STTM_CUST_ACCOUNT a
     WHERE a.AUTH_STAT = :unauthStat
       AND a.RECORD_STAT = :openStat
       AND a.ONCE_AUTH = :neverAuth
       AND a.MAKER_ID = :makerId
       AND EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM c
                    WHERE c.CUSTOMER_NO = a.CUST_NO
                      AND EXISTS (SELECT 1 FROM ${stagingTable} p
                                   WHERE p.KYC_REF_NO = c.KYC_REF_NO
                                     AND p.REIS_FINAL_STATUS = :cleanStatus
                                     AND p.SEQ_NO = (SELECT MAX(x.SEQ_NO) FROM ${stagingTable} x
                                                      WHERE x.KYC_REF_NO = c.KYC_REF_NO)))
       AND NOT EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM o
                        WHERE o.CUSTOMER_NO = a.CUST_NO
                          AND (o.READY_TO_SCAN IS NULL OR o.READY_TO_SCAN <> :pickedStatus))
     ORDER BY a.MAKER_DT_STAMP)
   WHERE ROWNUM <= :maxRows`;

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

export class ObdxAccountSource {
  private readonly sql: string;

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    stagingTable: string,
    private readonly makerId: string,
  ) {
    this.sql = pendingObdxAccountsSql(stagingTable);
  }

  async findPending(maxRows: number): Promise<PendingObdxAccount[]> {
    const rows = await this.db.query(this.sql, {
      unauthStat: 'U',
      openStat: 'O',
      neverAuth: 'N',
      makerId: this.makerId,
      cleanStatus: 'CLEAN',
      pickedStatus: 'P',
      maxRows,
    });
    return rows.map((r) => {
      const mod = r.MOD_NO === null || r.MOD_NO === undefined ? null : Number(r.MOD_NO);
      return {
        branch: text(r.BRANCH_CODE),
        account: text(r.CUST_AC_NO),
        modNo: mod !== null && Number.isFinite(mod) ? mod : null,
        customerNo: text(r.CUST_NO),
      };
    });
  }
}
