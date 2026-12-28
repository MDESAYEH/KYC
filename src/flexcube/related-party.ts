import { ReisRelationshipId } from '../reis/dto';

/**
 * Corporate key persons (STTM_KYC_CORP_KEYPERSONS + STTM_KYC_CORP_KEYPERSONS_CUSTOM) -> REIS
 * related parties: the FLEXCUBE RELATIONSHIP code table and the related-party systemId rule.
 */

/** STTM_KYC_CORP_KEYPERSONS.KYC_KEYPERSON_TYPE: I = individual (formId 3), C = company (formId 4). */
export const KEYPERSON_TYPES = ['I', 'C'] as const;

/**
 * FLEXCUBE RELATIONSHIP code -> REIS relationshipId (agreed 11/2026). Codes are the FLEXCUBE
 * values as stored (truncated: BENEFICIAR, SHAREHOLDE). Anything else is rejected, never guessed.
 */
export const RELATIONSHIP_CODE_TO_REIS_ID: Readonly<Record<string, ReisRelationshipId>> = {
  AUTHORIZED: ReisRelationshipId.AUTHORIZED,
  BENEFICIAR: ReisRelationshipId.BENEFICIAR,
  CEO: ReisRelationshipId.CEO,
  CFO: ReisRelationshipId.CFO,
  COOWNER: ReisRelationshipId.COOWNER,
  MANAGER: ReisRelationshipId.MANAGER,
  OWNER: ReisRelationshipId.OWNER,
  SHAREHOLDE: ReisRelationshipId.SHAREHOLDE,
};

/**
 * REIS systemId of a related party (Abhilash 22/12/2026, Vneuron V1.6 recommendation): the person's own identifier,
 * so one person who owns several companies is ONE record in REIS, screened once.
 *  - individual: NATIONAL_ID, else PASSPORT_NUMBER;
 *  - company: TIN.
 * Trimmed, no company CIF prefix (the rule of 08/12/2026, `<company CIF>-<document>`, is superseded).
 * Returns undefined when the identifier the rule needs is missing: the caller rejects, nothing is guessed.
 */
export const relatedPartySystemId = (party: {
  KYC_KEYPERSON_TYPE: string;
  NATIONAL_ID?: string;
  PASSPORT_NUMBER?: string;
  TIN?: string;
}): { systemId: string; field: 'NATIONAL_ID' | 'PASSPORT_NUMBER' | 'TIN' } | undefined => {
  const clean = (v?: string) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  if (party.KYC_KEYPERSON_TYPE === 'C') {
    const tin = clean(party.TIN);
    return tin === undefined ? undefined : { systemId: tin, field: 'TIN' };
  }
  const nationalId = clean(party.NATIONAL_ID);
  if (nationalId !== undefined) return { systemId: nationalId, field: 'NATIONAL_ID' };
  const passport = clean(party.PASSPORT_NUMBER);
  return passport === undefined ? undefined : { systemId: passport, field: 'PASSPORT_NUMBER' };
};

/**
 * How a key person is identified in REIS (FLEXCUBE_KEYPERSON_IDENTITY; meeting of 24/12/2026, Finexta 27/12/2026):
 *  - DOCUMENT (default): NATIONAL_ID, else PASSPORT_NUMBER; TIN for a company (relatedPartySystemId). Data from the key
 *    person row.
 *  - CIF_PARTY: the key person has their own KYC, referenced by STTM_KYC_CORP_KEYPERSONS.KYC_ID (its KYC_REF_NO,
 *    typed by the user); systemId = that KYC's CIF. Still one party call (formId 3 / 4) with the key person row data.
 *  - CIF_REFERENCE: same identity, but the key person is an existing REIS customer (sent from their own KYC): the
 *    company only references them (systemId, relationshipId, items {}), no party call (V1.6 SC-016). The company
 *    waits until each such key person has been answered by REIS.
 *  - CIF (Vneuron 28/12/2026, the rule to use): identity as CIF_*, and per key person: one with an account is an
 *    existing REIS customer (CIF_REFERENCE behaviour); one without an account gets a party call (CIF_PARTY
 *    behaviour). A CIF without any account is never sent as a customer (AwaitingAccountError). The company PEP is
 *    true when it or any key person is PEP. A change of a key person's KYC sets R on the linked companies.
 */
export const KEYPERSON_IDENTITIES = ['DOCUMENT', 'CIF_PARTY', 'CIF_REFERENCE', 'CIF'] as const;

export type KeypersonIdentity = (typeof KEYPERSON_IDENTITIES)[number];
export const KEYPERSON_IDENTITY = Symbol('KEYPERSON_IDENTITY');

/** STTM_KYC_MASTER.KYC_CUST_TYPE of the referenced KYC -> key person type: R (retail) = I, C = C. */
export const keypersonTypeOfKyc = (kycCustType: string | undefined): 'I' | 'C' | undefined =>
  kycCustType === 'R' ? 'I' : kycCustType === 'C' ? 'C' : undefined;
