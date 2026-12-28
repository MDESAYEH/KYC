import { CustomerType } from './customer-type';

/**
 * Related parties of an ORGANIZATION customer (DFS V1.8: relationships do not apply to
 * individual customers). They are captured inside the corporate KYC (STTM_KYC_CORP_KEYPERSONS)
 * and sent with their full data in `relations` (bank decision 03/11/2026).
 * `relationshipId` is already a REIS id (1-8); FLEXCUBE code -> id translation happens upstream.
 */
interface CanonicalRelationBase {
  /** KYC_REF_NO of the parent (corporate) customer; must match the customer being sent. */
  parentKycRefNo: string;
  /**
   * The related party's own identifier, sent as the relation's systemId: NATIONAL_ID, else PASSPORT_NUMBER; TIN for
   * a company (relatedPartySystemId, flexcube/related-party.ts; Abhilash 22/12/2026).
   */
  systemId: string;
  relationshipId: number;
  /**
   * STTM_KYC_MASTER.MOD_NO of the key person's own KYC (FLEXCUBE_KEYPERSON_IDENTITY = CIF_*): kept in the stored plan,
   * never sent, so a key person's change makes the company's next revaluation differ and be sent.
   */
  personKycModNo?: number;
}

/** Related party that is an individual (REIS formId 3). */
export interface CanonicalIndividualRelation extends CanonicalRelationBase {
  readonly relatedPartyType: CustomerType.INDIVIDUAL;
  firstName: string;
  lastName: string;
  /** YYYY-MM-DD */
  birthDate: string;
  birthPlace?: string;
  documentTypeRaw?: string;
  /** Mandatory (REIS V1.5): ID document number. */
  nid: string;
  /** Mandatory (REIS V1.5), YYYY-MM-DD. */
  issueDate: string;
  /** Mandatory (REIS V1.5), YYYY-MM-DD. */
  validUntil: string;
  /** Optional (REIS V1.5): national ID number. */
  nationalId?: string;
  issuePlace?: string;
  /** Raw FLEXCUBE value. */
  nationality: string;
  /** Raw FLEXCUBE value. */
  citizenship: string;
}

/** Related party that is an organization (REIS formId 4). */
export interface CanonicalCorporateRelation extends CanonicalRelationBase {
  readonly relatedPartyType: CustomerType.CORPORATE;
  businessName: string;
  tradeNo?: string;
  /** Raw FLEXCUBE value. */
  nationality: string;
}

/**
 * Related party that is an existing REIS customer with their own FLEXCUBE KYC and CIF (FLEXCUBE_KEYPERSON_IDENTITY =
 * CIF_REFERENCE, V1.6 SC-016): referenced only, never sent as a party. systemId is their CIF.
 */
export interface CanonicalExistingCustomerRelation extends CanonicalRelationBase {
  readonly relatedPartyType: CustomerType;
  readonly existingCustomer: true;
  /** KYC_REF_NO of the key person's own KYC: the company waits until REIS has answered it. */
  kycRefNo: string;
}

export type CanonicalRelatedPerson =
  CanonicalIndividualRelation | CanonicalCorporateRelation | CanonicalExistingCustomerRelation;

export const isExistingCustomerRelation = (
  r: CanonicalRelatedPerson,
): r is CanonicalExistingCustomerRelation => 'existingCustomer' in r && r.existingCustomer === true;
