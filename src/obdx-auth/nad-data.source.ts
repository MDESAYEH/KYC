import { assertSafeColumnName, IFlexcubeSqlExecutor } from '../flexcube/staging/flexcube-staging';

/**
 * Where the national id and the mobile number of a customer are read: a column of STTM_CUSTOMER (alias c),
 * STTM_KYC_RETAIL (k, the customer's KYC through STTM_CUSTOMER_CUSTOM) or STTM_CUST_PERSONAL (p), written
 * TABLE.COLUMN (OBDX_NAD_NATIONAL_ID_COLUMN / OBDX_NAD_PHONE_COLUMN). Checked here: nothing but these tables and a
 * plain column name ever reaches the SQL text, and only the tables a setting names are joined (the adapter's user
 * may lack SELECT on the others: UAT1 has no grant on STTM_CUST_PERSONAL).
 * UAT1 (14/12/2026): OBDX fills STTM_KYC_RETAIL.MOBILE_TEL_NO (9 digits, e.g. 9XXXXXXXX); STTM_CUSTOMER.UNIQUE_ID_*
 * is empty, so where OBDX stores the Libyan national id is still to be confirmed.
 */
const SOURCE_TABLES: Record<string, 'c' | 'k' | 'p'> = {
  STTM_CUSTOMER: 'c',
  STTM_KYC_RETAIL: 'k',
  STTM_CUST_PERSONAL: 'p',
};

export function sourceColumn(setting: string, variable: string): string {
  const m = /^([A-Z_]+)\.([A-Za-z][A-Za-z0-9_$#]*)$/.exec(setting.trim().toUpperCase());
  const alias = m ? SOURCE_TABLES[m[1]] : undefined;
  if (!m || !alias) {
    throw new Error(
      `${variable} must be STTM_CUSTOMER.<column>, STTM_KYC_RETAIL.<column> or STTM_CUST_PERSONAL.<column>`,
    );
  }
  assertSafeColumnName(m[2]);
  return `${alias}.${m[2]}`;
}

export const nadDataSql = (nationalIdColumn: string, phoneColumn: string): string => {
  const used = [nationalIdColumn, phoneColumn].map((c) => c.split('.')[0]);
  const kyc = used.includes('k')
    ? `
    LEFT JOIN STTM_CUSTOMER_CUSTOM cc ON cc.CUSTOMER_NO = a.CUST_NO
    LEFT JOIN STTM_KYC_RETAIL k ON k.KYC_REF_NO = cc.KYC_REF_NO`
    : '';
  const personal = used.includes('p')
    ? `
    LEFT JOIN STTM_CUST_PERSONAL p ON p.CUSTOMER_NO = a.CUST_NO`
    : '';
  return `
  SELECT a.CUST_AC_NO, a.IBAN_AC_NO, a.AC_DESC, a.CCY, c.NATIONALITY,
         ${nationalIdColumn} AS NATIONAL_ID, ${phoneColumn} AS PHONE_NUMBER
    FROM STTM_CUST_ACCOUNT a
    JOIN STTM_CUSTOMER c ON c.CUSTOMER_NO = a.CUST_NO${kyc}${personal}
   WHERE a.BRANCH_CODE = :branchCode AND a.CUST_AC_NO = :accountNo AND a.CUST_NO = :customerNo`;
};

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
