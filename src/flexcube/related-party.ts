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
