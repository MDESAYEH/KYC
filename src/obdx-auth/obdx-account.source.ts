import { IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/** An account opened from OBDX and waiting for authorization. */
export interface PendingObdxAccount {
  branch: string;
  account: string;
  modNo: number | null;
  customerNo: string;
}

/**
 * Accounts OBDX opened and nobody authorized yet, of a customer whose KYC REIS cleared.
 *
 * A new unauthorized account is NOT in STTM_CUST_ACCOUNT: it exists only as its maintenance record in
 * STTB_RECORD_LOG (Finexta 14/12/2026, checked on UAT1 with 00005904 the same day):
 *   KEY_ID = '~STTM_CUST_ACCOUNT~<branch>~<account>~', FUNCTION_ID = 'IADCUSAC', ACTION_CODE = 'NEW',
 *   MAKER_ID = 'FCATOP', AUTH_STAT = 'U', BRANCH_CODE = branch, CHAR_FLD_2 = account, CHAR_FLD_4 = customer number.
 * Only the latest record of the account counts (MAX(MOD_NO) for the same KEY_ID).
 * The customer: every trigger row is P (nothing waits to be sent or failed) and the LATEST SEQ_NO of its KYC is
 * CLEAN. An older CLEAN does not count when a later submission is pending, blocked or failed.
 * Optionally limited to some branches (OBDX_AUTH_BRANCHES, one bind each): on UAT1 the authorizing user TEST004 sees
 * branch 001 only (ST-VALS-002 "Record Not Found" for a branch 004 account, 15/12/2026).
 * Read only: the authorization itself goes through FCUBSIAService.
 */
export const pendingObdxAccountsSql = (stagingTable: string, branchCount = 0): string => `
  SELECT * FROM (
    SELECT r.BRANCH_CODE, r.CHAR_FLD_2 AS CUST_AC_NO, r.MOD_NO, r.CHAR_FLD_4 AS CUST_NO
      FROM STTB_RECORD_LOG r
     WHERE r.FUNCTION_ID = :functionId
       AND r.KEY_ID LIKE :keyPattern
       AND r.ACTION_CODE = :newAction
       AND r.AUTH_STAT = :unauthStat
       AND r.MAKER_ID = :makerId${
         branchCount > 0
           ? `
       AND r.BRANCH_CODE IN (${Array.from({ length: branchCount }, (_, i) => `:branch${i}`).join(', ')})`
           : ''
       }
       AND r.MOD_NO = (SELECT MAX(x.MOD_NO) FROM STTB_RECORD_LOG x
                        WHERE x.KEY_ID = r.KEY_ID AND x.FUNCTION_ID = r.FUNCTION_ID)
       AND EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM c
                    WHERE c.CUSTOMER_NO = r.CHAR_FLD_4
                      AND EXISTS (SELECT 1 FROM ${stagingTable} p
                                   WHERE p.KYC_REF_NO = c.KYC_REF_NO
                                     AND p.REIS_FINAL_STATUS = :cleanStatus
                                     AND p.SEQ_NO = (SELECT MAX(y.SEQ_NO) FROM ${stagingTable} y
                                                      WHERE y.KYC_REF_NO = c.KYC_REF_NO)))
       AND NOT EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM o
                        WHERE o.CUSTOMER_NO = r.CHAR_FLD_4
                          AND (o.READY_TO_SCAN IS NULL OR o.READY_TO_SCAN <> :pickedStatus))
     ORDER BY r.MAKER_DT_STAMP)
   WHERE ROWNUM <= :maxRows`;

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

export class ObdxAccountSource {
  private readonly sql: string;

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    stagingTable: string,
    private readonly makerId: string,
    /** Only accounts of these branches (OBDX_AUTH_BRANCHES); empty = every branch. */
    private readonly branches: string[] = [],
  ) {
    this.sql = pendingObdxAccountsSql(stagingTable, branches.length);
  }

  async findPending(maxRows: number): Promise<PendingObdxAccount[]> {
    const rows = await this.db.query(this.sql, {
      functionId: 'IADCUSAC',
      keyPattern: '%STTM_CUST_ACCOUNT~%',
      newAction: 'NEW',
      unauthStat: 'U',
      makerId: this.makerId,
      cleanStatus: 'CLEAN',
      pickedStatus: 'P',
      maxRows,
      ...Object.fromEntries(this.branches.map((b, i) => [`branch${i}`, b])),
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
