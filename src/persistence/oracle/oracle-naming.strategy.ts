import { DefaultNamingStrategy, NamingStrategyInterface } from 'typeorm';

/**
 * Oracle only: table and column names in upper case (KYC_CASE.INTERNAL_ID). TypeORM quotes every name it
 * generates, so lower-case names would become case-sensitive "kyc_case" and every unquoted name (in the
 * repositories' WHERE clauses, in a DBA's query) would miss them. Index names keep the names given in the
 * entities (quoted, lower case): nothing refers to them by name.
 */
export class OracleNamingStrategy extends DefaultNamingStrategy implements NamingStrategyInterface {
  tableName(targetName: string, userSpecifiedName: string | undefined): string {
    return super.tableName(targetName, userSpecifiedName).toUpperCase();
  }

  columnName(propertyName: string, customName: string, prefixes: string[]): string {
    return super.columnName(propertyName, customName, prefixes).toUpperCase();
  }
}
