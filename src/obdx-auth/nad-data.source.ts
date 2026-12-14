import { assertSafeColumnName, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/**
 * Where the national id and the mobile number of a customer are read: a column of STTM_CUSTOMER or
 * STTM_CUST_PERSONAL, written TABLE.COLUMN (OBDX_NAD_NATIONAL_ID_COLUMN / OBDX_NAD_PHONE_COLUMN). Which columns OBDX
 * fills is not confirmed yet, so they are settings, checked here: nothing but these two tables and a plain column
 * name ever reaches the SQL text.
 */
const SOURCE_TABLES: Record<string, string> = { STTM_CUSTOMER: 'c', STTM_CUST_PERSONAL: 'p' };

export function sourceColumn(setting: string, variable: string): string {
  const m = /^([A-Z_]+)\.([A-Za-z][A-Za-z0-9_$#]*)$/.exec(setting.trim().toUpperCase());
  const alias = m ? SOURCE_TABLES[m[1]] : undefined;
  if (!m || !alias) {
    throw new Error(`${variable} must be STTM_CUSTOMER.<column> or STTM_CUST_PERSONAL.<column>`);
  }
  assertSafeColumnName(m[2]);
  return `${alias}.${m[2]}`;
}

export const nadDataSql = (nationalIdColumn: string, phoneColumn: string): string => `
  SELECT a.CUST_AC_NO, a.IBAN_AC_NO, a.AC_DESC, a.CCY, c.NATIONALITY,
         ${nationalIdColumn} AS NATIONAL_ID, ${phoneColumn} AS PHONE_NUMBER
    FROM STTM_CUST_ACCOUNT a
    JOIN STTM_CUSTOMER c ON c.CUSTOMER_NO = a.CUST_NO
    LEFT JOIN STTM_CUST_PERSONAL p ON p.CUSTOMER_NO = a.CUST_NO
   WHERE a.BRANCH_CODE = :branchCode AND a.CUST_AC_NO = :accountNo AND a.CUST_NO = :customerNo`;

/** What FLEXCUBE holds for one authorized account (raw values: checked by the NAD rules before use). */
export interface NadSourceData {
  account: string;
  iban: string | null;
  accountName: string | null;
  currency: string | null;
  nationality: string | null;
  nationalId: string | null;
  phoneNumber: string | null;
}

const text = (v: unknown): string | null => {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s === '' ? null : s;
};

export class NadDataSource {
  private readonly sql: string;

  constructor(
    private readonly db: IFlexcubeSqlExecutor,
    nationalIdColumn: string,
    phoneColumn: string,
  ) {
    this.sql = nadDataSql(
      sourceColumn(nationalIdColumn, 'OBDX_NAD_NATIONAL_ID_COLUMN'),
      sourceColumn(phoneColumn, 'OBDX_NAD_PHONE_COLUMN'),
    );
  }

  /** null when the account is not (or no longer) in STTM_CUST_ACCOUNT for that customer. */
  async load(branch: string, account: string, customerNo: string): Promise<NadSourceData | null> {
    const rows = await this.db.query(this.sql, {
      branchCode: branch,
      accountNo: account,
      customerNo,
    });
    if (rows.length !== 1) return null;
    const r = rows[0];
    return {
      account: text(r.CUST_AC_NO) ?? account,
      iban: text(r.IBAN_AC_NO),
      accountName: text(r.AC_DESC),
      currency: text(r.CCY),
      nationality: text(r.NATIONALITY),
      nationalId: text(r.NATIONAL_ID),
      phoneNumber: text(r.PHONE_NUMBER),
    };
  }
}
