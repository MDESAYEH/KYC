import { OracleSchema1791000000000 } from './1791000000000-OracleSchema';

/**
 * Oracle migration set (production). Separate from the SQLite set: SQLite's migrations use `datetime` and
 * `datetime('now')` and stay as they are for UAT1. A later schema change gets one migration in each set.
 */
export const ORACLE_MIGRATIONS_TABLE = 'KYC_MIGRATIONS';
export const ORACLE_MIGRATIONS = [OracleSchema1791000000000];
