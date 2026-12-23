import { CustomerType } from '../../src/canonical';
import { FlexcubeUpdateStatus, KycRequestStatus } from '../../src/common/kyc-status';
import { FlexcubeCustomerRequest } from '../../src/flexcube/dto/flexcube-customer.request';
import { TriggerWork } from '../../src/flexcube/source/customer-trigger.source';
import { ReferenceMappingType as T } from '../../src/mapping/reference-mapping';
import { KycCase } from '../../src/persistence/kyc-case';

/**
 * Synthetic fixtures only: no customer data, no real identifiers. The names are unusual on purpose so a
 * leak into a log line can be searched for.
 */
export const CIF = '00012345';
export const KYC_REF = 'KYC-T-0001';
export const FIRST_NAME = 'Testfirstname';
export const LAST_NAME = 'Testlastname';
export const RM_EMAIL = 'rm.user@bank.test';

export const CORPORATE_CIF = '00067890';
export const CORPORATE_KYC_REF = 'KYC-T-0002';
export const BUSINESS_NAME = 'Testco Trading';

/** FLEXCUBE value -> REIS value, per reference mapping type (all synthetic). */
export const MAPPINGS: readonly (readonly [T, string, string])[] = [
  [T.NATIONALITY, 'LY', 'LBY'],
  [T.NATIONALITY, 'TN', 'TUN'],
  [T.PROFESSION, 'ENG', 'P17'],
  [T.PROFESSION, 'DOC', 'P18'],
  [T.ACCOUNT_PURPOSE_INDIVIDUAL, 'SAVING', 'AP3'],
  [T.DISTRIBUTION_CHANNEL, 'BRANCH', 'DC1'],
  [T.PRODUCT, 'SAV1', 'PR101'],
  [T.PRODUCT, 'CUR1', 'PR102'],
  [T.SOURCE_OF_INCOME, 'SALARY', 'SI5'],
  [T.SOURCE_OF_INCOME, 'REVENUE', 'SI7'],
  [T.LEGAL_ENTITY, 'LLC', 'LE2'],
  [T.ACTIVITY, 'TRADE', 'AC9'],
  [T.ACCOUNT_PURPOSE_CORPORATE, 'OPS', 'APC4'],
];

/** An individual KYC as FlexcubeKycSource builds it (plus CUSTOMER_NO, which the poller adds). */
export function individualRequest(): FlexcubeCustomerRequest {
  return {
    KYC_REF_NO: KYC_REF,
    CUSTOMER_NO: CIF,
    CUSTOMER_TYPE: 'INDIVIDUAL',
    ACCOUNT_MANAGER_LOGIN: 'rm.user ',
    ACCOUNT_MANAGER_EMAIL: RM_EMAIL,
    PEP: 'N',
    PRODUCT_CODES: ['SAV1', 'CUR1', 'SAV1'],
    DISTRIBUTION_CHANNEL: 'BRANCH',
    individual: {
      FIRST_NAME,
      LAST_NAME,
      BIRTH_DATE: '1990-01-31',
      BIRTH_PLACE: 'Testtown',
      NID: 'P0000001',
      EXPIRY_DATE: '2031-12-31',
      RELATION_PEP: 'N',
      NATIONALITY: 'LY',
      CITIZENSHIP: 'LY',
      PROFESSION: 'ENG',
      ACC_PURPOSE: 'SAVING',
      RESIDENT: 'Y',
      FUND_SOURCE: 'SALARY',
      MONTHLY_INCOME: 1500,
    },
  };
}

/** The REIS body the workflow builds today for individualRequest() (systemId = CIF). */
export function expectedIndividualReisRequest(): Record<string, unknown> {
  return {
    systemName: 'FLEXCUBE',
    systemId: CIF,
    formId: 1,
    items: {
      entity_type: 'PP',
      customer_type: 'customer',
      first_name: FIRST_NAME,
      last_name: LAST_NAME,
      cus_birth_date: '1990-01-31',
      account_manager_login: 'rm.user',
      account_manager_email: RM_EMAIL,
      pep: false,
      relation_pep: false,
      nationality_customer: 'LBY',
      nationality: 'LBY',
      citizenship_customer: 'LBY',
      citizenship: 'LBY',
      profession: 'P17',
      account_purpose_individual: 'AP3',
      resident: '1',
      distribution_channel: 'DC1',
      product: ['PR101', 'PR102'],
      source_income_individual: 'SI5',
      m_income: 1500,
      birth_place: 'Testtown',
      tin: 'PASS',
      nid: 'P0000001',
      expiry_date: '2031-12-31',
    },
    relations: [],
  };
}

/** A corporate KYC with one individual and one company key person; FIN_INFO as FLEXCUBE groups it. */
export function corporateRequest(): FlexcubeCustomerRequest {
  return {
    KYC_REF_NO: CORPORATE_KYC_REF,
    CUSTOMER_NO: CORPORATE_CIF,
    CUSTOMER_TYPE: 'CORPORATE',
    ACCOUNT_MANAGER_LOGIN: 'rm.user',
    ACCOUNT_MANAGER_EMAIL: RM_EMAIL,
    PEP: 'N',
    PRODUCT_CODES: ['CUR1'],
    DISTRIBUTION_CHANNEL: 'BRANCH',
    corporate: {
      CRP_BUSINESS_NAME: BUSINESS_NAME,
      PARENT_CMPNY_COUNTRY: 'LY',
      OPERATION_COUNTRY: ['LY', 'TN'],
      LEGAL_ENTITY: 'LLC',
      ACTIVITY: 'TRADE',
      ACC_PURPOSE: 'OPS',
      SOURCE_OF_INCOME: 'REVENUE',
      FIN_INFO: '1,250,000.50' as unknown as number,
      TRADE_NO: 'TR-0001',
      RELATED_PARTIES: [
        {
          KYC_ID: ' 7 ',
          NAME: 'Testkeyperson',
          KYC_KEYPERSON_TYPE: 'I',
          RELATIONSHIP: 'CEO',
          DATE_OF_BIRTH: '1980-05-05',
          NATIONALITY: 'LY',
          ADDRESS_COUNTRY: 'TN',
          HAS_CUSTOM_ROW: true,
          FIRST_NAME: 'Testceo',
          LAST_NAME: 'Testperson',
          PASSPORT_NUMBER: 'P0000002',
          PASSPORT_ISSUE_DATE: '2020-01-01',
          PASSPORT_EXPIRY_DATE: '2030-01-01',
        },
        {
          KYC_ID: '8',
          NAME: 'Testholding',
          KYC_KEYPERSON_TYPE: 'C',
          RELATIONSHIP: 'OWNER',
          ADDRESS_COUNTRY: 'TN',
          HAS_CUSTOM_ROW: true,
          TIN: 'TR-0002',
        },
      ],
    },
  };
}

export function expectedCorporateReisRequest(): Record<string, unknown> {
  return {
    systemName: 'FLEXCUBE',
    systemId: CORPORATE_CIF,
    formId: 2,
    items: {
      entity_type: 'PM',
      customer_type: 'customer',
      business_name: BUSINESS_NAME,
      account_manager_login: 'rm.user',
      account_manager_email: RM_EMAIL,
      pep: false,
      incorp_country: 'LBY',
      nationality: 'LBY',
      operation_country: ['LBY', 'TUN'],
      legal_entity: 'LE2',
      activity: 'AC9',
      account_purpose_organization: 'APC4',
      source_income_organization: 'SI7',
      distribution_channel: 'DC1',
      product: ['PR102'],
      fin_info: 1250000.5,
      trade_no: 'TR-0001',
    },
    relations: [
      {
        formId: 3,
        items: {
          entity_type: 'PP',
          customer_type: 'beneficial',
          first_name: 'Testceo',
          last_name: 'Testperson',
          cus_birth_date: '1980-05-05',
          nationality: 'LBY',
          citizenship: 'TUN',
          nid: 'P0000002',
          issue_date: '2020-01-01',
          valid_until: '2030-01-01',
          tin: 'PASS',
        },
        relationshipId: 3,
        systemName: 'FLEXCUBE',
        systemId: 'P0000002',
      },
      {
        formId: 4,
        items: {
          entity_type: 'PM',
          customer_type: 'beneficial',
          business_name: 'Testholding',
          nationality: 'TUN',
          trade_no: 'TR-0002',
        },
        relationshipId: 7,
        systemName: 'FLEXCUBE',
        systemId: 'TR-0002',
      },
    ],
  };
}

/** A local case with every field set to its "nothing happened yet" value. */
export function kycCase(over: Partial<KycCase> = {}): KycCase {
  const at = new Date('2026-11-20T10:00:00.000Z');
  return {
    internalId: '11111111-1111-4111-8111-111111111111',
    kycRefNo: KYC_REF,
    customerNo: CIF,
    reisSystemId: CIF,
    reisCustomerId: null,
    riskCalculationId: null,
    reisId: null,
    customerType: CustomerType.INDIVIDUAL,
    internalRequestStatus: KycRequestStatus.RECEIVED,
    reisOnboardingStatus: null,
    finalStatus: null,
    finalStatusAt: null,
    finalStatusReceivedCount: 0,
    conflictingFinalStatus: null,
    reisInstruction: null,
    reisErrorMessage: null,
    flexcubeUpdateStatus: FlexcubeUpdateStatus.NOT_ATTEMPTED,
    flexcubeUpdateErrorCode: null,
    flexcubeUpdateErrorMessage: null,
    flexcubeUpdatedAt: null,
    flexcubeUpdateAttemptCount: 0,
    flexcubeLastAttemptAt: null,
    seqNo: 1,
    revisionCount: 1,
    retryCount: 0,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

/** One trigger-table work item as CustomerTriggerSource returns it for a new U row. */
export function work(over: Partial<TriggerWork> = {}): TriggerWork {
  return {
    customerNo: CIF,
    kycRefNo: KYC_REF,
    seqNo: 1,
    customerType: 'INDIVIDUAL',
    stagingRows: 0,
    higherRows: 0,
    retryCount: 0,
    picked: false,
    recheck: false,
    ...over,
  };
}

/** An error as node-oracledb raises it: the code is in the message. */
export const oraError = (code: string): Error => new Error(`${code}: synthetic test error`);

/** JSON text of a stored REQUEST / RESPONSE column, parsed (null stays null). */
export const parsed = (text: string | null | undefined): unknown =>
  text === null || text === undefined ? text : (JSON.parse(text) as unknown);
