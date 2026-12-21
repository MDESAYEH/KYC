import { assertSafeTableName, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/**
 * Reconciliation source: OBDX accounts that are AUTHORIZED in FLEXCUBE, whoever authorized them, with what is needed
 * to judge them. Read-only.
 *
 * Final review fixes (21/12/2026):
 *  - H-1: the look-back window is computed from each branch's OWN business date (STTM_DATES.TODAY), never from
 *    SYSDATE: MAKER_DT_STAMP carries the business date (UAT1: 2026-05-31 while the clock is months ahead).
 *  - H-2: keyset pagination per branch on CUST_AC_NO (the account key inside a branch: PK01_STZM_CUST_ACCOUNT is
 *    BRANCH_CODE, CUST_AC_NO), so no account is lost or read twice at a page boundary.
 *  - H-4: the KYC of the customer is judged per KYC_REF_NO (STZM_CUSTOMER_CUSTOM's key is CUSTOMER_NO + KYC_REF_NO):
 *    the number of KYC records is returned, and CLEAN means every row of the LATEST SEQ_NO is CLEAN.
 *  - M-2: the business day of the account's creation is returned, so the go-live day itself can stay undetermined.
 *  - M-4: the restriction flags of the account (STTM_CUST_ACCOUNT DDL: CHAR(1) / VARCHAR2(1), default 'N') are returned.
 */

/** The few spots where Oracle and the SQLite fixtures of the tests differ. Production uses ORACLE_RECON_DIALECT. */
export interface ReconDialect {
  /** a bind holding YYYY-MM-DD, as a date */
  date(bind: string): string;
  /** a bind holding YYYY-MM-DDTHH:MI:SS, as a date */
  timestamp(bind: string): string;
  /** the day of a date column, as YYYY-MM-DD text */
  day(column: string): string;
  /** the first :sizeBind rows of an ordered query */
  firstRows(orderedQuery: string, sizeBind: string): string;
}

export const ORACLE_RECON_DIALECT: ReconDialect = {
  date: (b) => `TO_DATE(:${b}, 'YYYY-MM-DD')`,
  timestamp: (b) => `TO_DATE(:${b}, 'YYYY-MM-DD"T"HH24:MI:SS')`,
  day: (c) => `TO_CHAR(${c}, 'YYYY-MM-DD')`,
  firstRows: (q, n) => `SELECT * FROM (${q}) WHERE ROWNUM <= :${n}`,
};

/** Restriction flags of STTM_CUST_ACCOUNT read by the reconciliation: column -> short name in reasons. */
export const RESTRICTION_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['AC_STAT_NO_DR', 'NO_DR'],
  ['AC_STAT_NO_CR', 'NO_CR'],
  ['AC_STAT_BLOCK', 'BLOCK'],
  ['AC_STAT_STOP_PAY', 'STOP_PAY'],
  ['AC_STAT_DORMANT', 'DORMANT'],
  ['AC_STAT_FROZEN', 'FROZEN'],
  ['AC_STAT_DE_POST', 'DE_POST'],
  ['AC_STAT_CB_DORMANT', 'CB_DORMANT'],
  ['ACCOUNT_AUTO_CLOSED', 'AUTO_CLOSED'],
];

/** Business date of each branch. Read-only. Needs SELECT on STTM_DATES (requested from the bank, 21/12/2026). */
export const branchBusinessDatesSql = (
  branchCount: number,
  d: ReconDialect = ORACLE_RECON_DIALECT,
): string => `
  SELECT BRANCH_CODE, ${d.day('TODAY')} AS TODAY
    FROM STTM_DATES${
      branchCount > 0
        ? `
   WHERE BRANCH_CODE IN (${Array.from({ length: branchCount }, (_, i) => `:branch${i}`).join(', ')})`
        : ''
    }
   ORDER BY BRANCH_CODE`;

/**
 * One page of one branch: authorized accounts CREATED by the OBDX maker (STTB_RECORD_LOG, IADCUSAC, NEW, MOD_NO 1)
 * on or after :windowStart (a business date), with CUST_AC_NO after :afterAccount (null for the first page), in
 * CUST_AC_NO order, at most :pageSize rows.
 */
export const reconPageSql = (
  stagingTable: string,
  d: ReconDialect = ORACLE_RECON_DIALECT,
): string => {
  const t = assertSafeTableName(stagingTable);
  const creation = (alias: string) => `${alias}.FUNCTION_ID = :functionId
                      AND ${alias}.KEY_ID = '~STTM_CUST_ACCOUNT~' || a.BRANCH_CODE || '~' || a.CUST_AC_NO || '~'
                      AND ${alias}.ACTION_CODE = :newAction
                      AND ${alias}.MOD_NO = 1
                      AND ${alias}.MAKER_ID = :makerId`;
  const latestSeq = (alias: string) =>
    `(SELECT MAX(y.SEQ_NO) FROM ${t} y WHERE y.KYC_REF_NO = ${alias}.KYC_REF_NO)`;
  const inner = `
    SELECT a.BRANCH_CODE, a.CUST_AC_NO, a.CUST_NO, a.MOD_NO, a.RECORD_STAT, a.CHECKER_ID,
           ${RESTRICTION_FLAGS.map(([c]) => `a.${c}`).join(', ')},
           (SELECT MIN(${d.day('r2.MAKER_DT_STAMP')}) FROM STTB_RECORD_LOG r2
             WHERE ${creation('r2')}) AS CREATED_ON,
           (SELECT COUNT(*) FROM STTM_CUSTOMER_CUSTOM k WHERE k.CUSTOMER_NO = a.CUST_NO) AS KYC_COUNT,
           CASE WHEN EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM c
                              WHERE c.CUSTOMER_NO = a.CUST_NO
                                AND EXISTS (SELECT 1 FROM ${t} p
                                             WHERE p.KYC_REF_NO = c.KYC_REF_NO
                                               AND p.SEQ_NO = ${latestSeq('c')}
                                               AND p.REIS_FINAL_STATUS = :cleanStatus
                                               AND p.RES_DATE >= ${d.timestamp('sinceDate')})
                                AND NOT EXISTS (SELECT 1 FROM ${t} q
                                                 WHERE q.KYC_REF_NO = c.KYC_REF_NO
                                                   AND q.SEQ_NO = ${latestSeq('c')}
                                                   AND (q.REIS_FINAL_STATUS IS NULL
                                                        OR q.REIS_FINAL_STATUS <> :cleanStatus)))
                THEN 1 ELSE 0 END AS LATEST_CLEAN,
           CASE WHEN EXISTS (SELECT 1 FROM STTM_CUSTOMER_CUSTOM o
                              WHERE o.CUSTOMER_NO = a.CUST_NO
                                AND (o.READY_TO_SCAN IS NULL OR o.READY_TO_SCAN <> :pickedStatus))
                THEN 1 ELSE 0 END AS OPEN_REVISION
      FROM STTM_CUST_ACCOUNT a
     WHERE a.AUTH_STAT = :authorizedStat
       AND a.BRANCH_CODE = :branch
       AND (:afterAccount IS NULL OR a.CUST_AC_NO > :afterAccount)
       AND EXISTS (SELECT 1 FROM STTB_RECORD_LOG r
                    WHERE ${creation('r')}
                      AND r.MAKER_DT_STAMP >= ${d.date('windowStart')})
     ORDER BY a.CUST_AC_NO`;
  return d.firstRows(inner, 'pageSize');
};

export interface ReconCandidate {
  branch: string;
  account: string;
  /** CUST_AC_NO exactly as read: where the next page starts */
  cursor: string;
  customerNo: string;
  /** STTM_CUST_ACCOUNT.MOD_NO: 1 = never modified since its creation */
  modNo: number | null;
  recordStat: string;
  checkerId: string;
  /** business day (YYYY-MM-DD) of the account's creation row; null when it cannot be read */
  createdOn: string | null;
  /** KYC records of the customer in STTM_CUSTOMER_CUSTOM (one per KYC_REF_NO) */
  kycCount: number;
  /** one of the customer's KYCs has its LATEST SEQ_NO CLEAN on every row, decided on or after the go-live clock */
  latestClean: boolean;
  /** a KYC of the customer is not P: a revision (R) or a correction is still on its way */
  openRevision: boolean;
  /** restriction flag short name -> its value, as read ('' for null) */
  restrictions: Record<string, string>;
}

export interface ReconPageQuery {
  branch: string;
  /** business date YYYY-MM-DD: creations before it are not read */
  windowStart: string;
  /** go-live, database clock (YYYY-MM-DDTHH:MI:SS): an older CLEAN does not count */
  since: string;
  afterAccount: string | null;
  pageSize: number;
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

export class ObdxReconSource {
  private readonly pageSql: string;
  private readonly datesSql: string;

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    stagingTable: string,
    private readonly makerId: string,
    /** OBDX_AUTH_BRANCHES; empty = every branch STTM_DATES knows */
    private readonly branches: string[] = [],
    dialect: ReconDialect = ORACLE_RECON_DIALECT,
  ) {
    this.pageSql = reconPageSql(stagingTable, dialect);
    this.datesSql = branchBusinessDatesSql(branches.length, dialect);
  }

  get configuredBranches(): string[] {
    return [...this.branches];
  }

  /** branch -> its business date (YYYY-MM-DD). A configured branch missing here has no business date. */
  async businessDates(): Promise<Map<string, string>> {
    const rows = await this.db.query(
      this.datesSql,
      Object.fromEntries(this.branches.map((b, i) => [`branch${i}`, b])),
    );
    const out = new Map<string, string>();
    for (const r of rows) {
      const day = text(r.TODAY);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) out.set(text(r.BRANCH_CODE), day);
    }
    return out;
  }

  async page(q: ReconPageQuery): Promise<ReconCandidate[]> {
    const rows = await this.db.query(this.pageSql, {
      functionId: 'IADCUSAC',
      newAction: 'NEW',
      makerId: this.makerId,
      cleanStatus: 'CLEAN',
      sinceDate: q.since,
      pickedStatus: 'P',
      authorizedStat: 'A',
      branch: q.branch,
      afterAccount: q.afterAccount,
      windowStart: q.windowStart,
      pageSize: q.pageSize,
    });
    return rows.map((r) => {
      const mod = r.MOD_NO === null || r.MOD_NO === undefined ? null : Number(r.MOD_NO);
      const created = text(r.CREATED_ON);
      return {
        branch: text(r.BRANCH_CODE),
        account: text(r.CUST_AC_NO),
        // not trimmed: the next page starts strictly after this exact value
        cursor: r.CUST_AC_NO === null || r.CUST_AC_NO === undefined ? '' : String(r.CUST_AC_NO),
        customerNo: text(r.CUST_NO),
        modNo: mod !== null && Number.isFinite(mod) ? mod : null,
        recordStat: text(r.RECORD_STAT),
        checkerId: text(r.CHECKER_ID),
        createdOn: /^\d{4}-\d{2}-\d{2}$/.test(created) ? created : null,
        kycCount: Number(r.KYC_COUNT) || 0,
        latestClean: Number(r.LATEST_CLEAN) === 1,
        openRevision: Number(r.OPEN_REVISION) === 1,
        restrictions: Object.fromEntries(
          RESTRICTION_FLAGS.map(([col, name]) => [name, text(r[col])]),
        ),
      };
    });
  }
}

/** YYYY-MM-DD minus `days` (calendar days, UTC arithmetic on a date without time). */
export function minusDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
