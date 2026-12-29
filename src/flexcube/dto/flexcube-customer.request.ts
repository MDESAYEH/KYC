/**
 * =====================================================================================
 * The FLEXCUBE KYC as FlexcubeKycSource reads it from the STTM tables (FLEXCUBE never calls
 * this service). Values are raw: Y/N flags stay strings, codes are untranslated, Oracle
 * dates arrive as YYYY-MM-DD strings. FlexcubeToCanonicalMapper performs every check.
 * Fields marked CONFIRMED were confirmed by the FLEXCUBE team.
 * =====================================================================================
 */

export interface FlexcubeIndividualDto {
  /** CONFIRMED: new FLEXCUBE field. */
  FIRST_NAME: string;
  /** CONFIRMED: new FLEXCUBE field. */
  LAST_NAME: string;
  /**
   * CONFIRMED source: STTM_KYC_RETAIL.BIRTH_DATE, mandatory. The wire format is NOT assumed:
   * it stays a raw string here and is normalized to REIS YYYY-MM-DD by IFlexcubeDateNormalizer.
   */
  BIRTH_DATE: string;
  BIRTH_PLACE?: string;
  /** CONFIRMED: free text, no FLEXCUBE-side validation. Must be mapped, never sent raw. */
  TIN?: string;
  NID?: string;
  /** Raw date, wire format TBD (see BIRTH_DATE). */
  EXPIRY_DATE?: string;
  RELATION_PEP: string;
  /** One value only: REIS nationality_customer and nationality are both derived from it. */
  NATIONALITY: string;
  /** One value only: REIS citizenship_customer and citizenship are both derived from it. */
  CITIZENSHIP: string;
  PROFESSION: string;
  /** Example name used by the FLEXCUBE team (ACC_PURPOSE -> account_purpose_individual). */
  ACC_PURPOSE: string;
  RESIDENT: string;
  /** Source: STTM_KYC_RETAIL_CUSTOM.FUNDS_SOURCE; one source-of-income value (mapping V2_5). */
  FUND_SOURCE: string;
  /** Numeric (REIS m_income is numeric). Plain numeric strings and standard thousands formatting are accepted; blank/null/NaN are rejected, never 0. Transport TBD. */
  MONTHLY_INCOME: number;
}

/**
 * One key person of a corporate KYC: STTM_KYC_CORP_KEYPERSONS (k) joined to
 * STTM_KYC_CORP_KEYPERSONS_CUSTOM (cu) on KYC_REF_NO + KYC_ID + NAME. Raw values as read (text
 * trimmed, dates YYYY-MM-DD); every check happens in the FLEXCUBE -> canonical mapper.
 */
export interface FlexcubeRelatedPartyDto {
  /** Free user input, unique only within the company: the systemId is built from both. */
  KYC_ID?: string;
  /** Individual: full (Arabic) name, join key only. Company: sent as business_name. */
  NAME?: string;
  /** 'I' individual (REIS formId 3) or 'C' company (formId 4). */
  KYC_KEYPERSON_TYPE: 'I' | 'C';
  /** Raw FLEXCUBE RELATIONSHIP code (AUTHORIZED, BENEFICIAR, CEO, ...). */
  RELATIONSHIP?: string;
  DATE_OF_BIRTH?: string;
  NATIONALITY?: string;
  /** Individual: citizenship. Company: nationality. */
  ADDRESS_COUNTRY?: string;
  PLACE_OF_BIRTH?: string;
  /** Company: trade_no. Individual: not used (REIS tin is the document type, PASS by default). */
  TIN?: string;
  /** false when the LEFT JOIN found no STTM_KYC_CORP_KEYPERSONS_CUSTOM row (the party type lives there). */
  HAS_CUSTOM_ROW?: boolean;
  /** English name (FLEXCUBE keeps the Arabic full name in NAME). */
  FIRST_NAME?: string;
  LAST_NAME?: string;
  PASSPORT_NUMBER?: string;
  PASSPORT_ISSUE_DATE?: string;
  PASSPORT_EXPIRY_DATE?: string;
  PLACE_OF_ISSUE?: string;
  NATIONAL_ID?: string;
  /**
   * The KYC that KYC_ID references (STTM_KYC_MASTER, KYC_REF_NO = TRIM(KYC_ID)) and its CIF (STTM_CUSTOMER), used
   * with FLEXCUBE_KEYPERSON_IDENTITY = CIF_*. Absent: no such KYC.
   */
  PERSON_KYC_TYPE?: string;
  PERSON_KYC_AUTH_STAT?: string;
  PERSON_KYC_RECORD_STAT?: string;
  /** Number of STTM_CUSTOMER rows with that KYC_REF_NO (one to one, Abhilash 27/12/2026) and the CIF. */
  PERSON_CIF_COUNT?: number;
  PERSON_CIF?: string;
  /** STTM_KYC_MASTER.MOD_NO of the referenced KYC: a change of it makes the company's revaluation differ. */
  PERSON_KYC_MOD_NO?: number;
  /** Accounts (not closed) of the referenced KYC's customer: 0 = identified only (party call). */
  PERSON_ACCOUNTS?: number;
  /** PEP (Y / N) of the referenced KYC (retail, else corporate custom). */
  PERSON_PEP?: string;
  /**
   * The referenced KYC's own data for a party call (FLEXCUBE_KEYPERSON_IDENTITY = CIF; Abhilash 28/12/2026): the KYC
   * first, else the CIF. Individual: names, birth, nationality (also citizenship), passport, national id. Company:
   * business name, country, trade licence.
   */
  PERSON_FIRST_NAME?: string;
  PERSON_LAST_NAME?: string;
  PERSON_BIRTH_DATE?: string;
  PERSON_BIRTH_PLACE?: string;
  PERSON_NATIONALITY?: string;
  PERSON_PASSPORT_NO?: string;
  PERSON_PPT_ISS_DATE?: string;
  PERSON_PPT_EXP_DATE?: string;
  PERSON_NATIONAL_ID?: string;
  PERSON_BUSINESS_NAME?: string;
  PERSON_COMPANY_COUNTRY?: string;
  PERSON_TRADE_NO?: string;
}

export interface FlexcubeCorporateDto {
  /** CONFIRMED: STTM_KYC_CORPORATE_CUSTOM.CRP_BUSINESS_NAME (maps to REIS business_name). */
  CRP_BUSINESS_NAME: string;
  /** CONFIRMED: maps to REIS incorp_country (REIS nationality is derived from it too). */
  PARENT_CMPNY_COUNTRY: string;
  /** PROVISIONAL: list of operation countries (REIS operation_country is an array). */
  OPERATION_COUNTRY: string[];
  LEGAL_ENTITY: string;
  ACTIVITY: string;
  /** Values such as 203/204 await Bank verification. */
  ACC_PURPOSE: string;
  SOURCE_OF_INCOME: string;
  /** Numeric (REIS fin_info is numeric). Plain numeric strings and standard thousands formatting are accepted; blank/null/NaN are rejected, never 0. Transport TBD. */
  FIN_INFO: number;
  TRADE_NO?: string;
  /** Key persons read from STTM_KYC_CORP_KEYPERSONS (absent / empty = no related parties). */
  RELATED_PARTIES?: FlexcubeRelatedPartyDto[];
  /**
   * Date of this KYC revision, YYYY-MM-DD (Abhilash 22/12/2026): STTM_KYC_MASTER.CHECKER_DT_STAMP (the authorized
   * change), else MAKER_DT_STAMP. FLEXCUBE business date. Sent as relationEndDate of an owner removed in this revision.
   */
  KYC_CHANGE_DATE?: string;
}

export interface FlexcubeCustomerRequest {
  /** Internal KYC reference; the historical REIS identity rule is superseded by the CIF requirement. */
  KYC_REF_NO: string;
  /**
   * The CIF from the trigger row (STTM_CUSTOMER_CUSTOM.CUSTOMER_NO), sent as REIS systemId.
   * A missing CIF is never replaced by KYC_REF_NO.
   */
  CUSTOMER_NO?: string;
  CUSTOMER_TYPE: 'INDIVIDUAL' | 'CORPORATE';
  ACCOUNT_MANAGER_LOGIN: string;
  ACCOUNT_MANAGER_EMAIL: string;
  PEP: string;
  /** Accounts (not closed) of this KYC's customer; read only with FLEXCUBE_KEYPERSON_IDENTITY = CIF. */
  ACCOUNT_COUNT?: number;
  /** Key person rows of other companies that reference this KYC (KYC_ID); read with ACCOUNT_COUNT. */
  KEYPERSON_OF?: number;
  /**
   * CONFIRMED: FLEXCUBE stores PRODUCT_CODE (ACCOUNT_CLASS is reference only). One KYC can hold
   * several products (STTM_KYC_RETAIL_PRODUCT_CUSTOM / STTM_KYC_CORP_PRODUCT_CUSTOM rows).
   */
  PRODUCT_CODES: string[];
  DISTRIBUTION_CHANNEL: string;

  individual?: FlexcubeIndividualDto;

  corporate?: FlexcubeCorporateDto;
}
