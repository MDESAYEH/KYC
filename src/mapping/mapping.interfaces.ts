import {
  ReferenceMappingEntry,
  ReferenceMappingInput,
  ReferenceMappingType,
} from './reference-mapping';

/**
 * FLEXCUBE value -> REIS value.
 * Rule: exact, case-sensitive match on an ACTIVE mapping of the given type. No trimming,
 * no case folding, no pass-through. Throws UnmappedReferenceValueError if none exists.
 */
export interface IReferenceMappingService {
  resolve(type: ReferenceMappingType, flexcubeValue: string): Promise<string>;
}
export const REFERENCE_MAPPING_SERVICE = Symbol('IReferenceMappingService');

/** Storage for mappings; implemented inside the persistence module. */
export interface IReferenceMappingRepository {
  /** Active mapping for (type, value), or null. */
  findActive(
    type: ReferenceMappingType,
    flexcubeValue: string,
  ): Promise<ReferenceMappingEntry | null>;
  /** Mapping for (type, value) regardless of the active flag, or null. */
  find(type: ReferenceMappingType, flexcubeValue: string): Promise<ReferenceMappingEntry | null>;
  /** Inserts, or updates the existing (type, value) row. Throws InvalidReferenceMappingError. */
  upsert(input: ReferenceMappingInput): Promise<ReferenceMappingEntry>;
  /** Every mapping, active or not (optionally of one type), ordered by type and FLEXCUBE value. */
  list(type?: ReferenceMappingType): Promise<ReferenceMappingEntry[]>;
}
export const REFERENCE_MAPPING_REPOSITORY = Symbol('IReferenceMappingRepository');

/**
 * Turns the selected income sources into the single REIS value. How several sources combine is
 * TBD (open item 10): the bound SingleSelectionSourceOfIncomeStrategy accepts exactly one (FLEXCUBE
 * FUND_SOURCE is a single value) and rejects more.
 */
export interface ISourceOfIncomeStrategy {
  toReisValue(selectedSources: string[]): Promise<string>;
}
export const SOURCE_OF_INCOME_STRATEGY = Symbol('ISourceOfIncomeStrategy');
