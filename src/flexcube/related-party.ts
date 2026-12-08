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
 * REIS systemId of a related party (bank decision 08/12/2026): owners are recorded inside the company's KYC and have
 * no CIF of their own, so the id is `<company CIF>-<document number>` (passport for an individual, TIN for a
 * company), both trimmed: unique per owner, stable across resends, and never equal to the company's systemId.
 */
export const companyCifDashDocument = (companyCif: string, documentNo: string): string =>
  `${companyCif.trim()}-${documentNo.trim()}`;
