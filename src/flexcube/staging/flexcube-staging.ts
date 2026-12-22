import {
  IMMEDIATE_FINAL_STATUS,
  ReisFinalStatus,
  ReisOnboardingStatus,
} from '../../reis/reis-status';

/**
 * FLEXCUBE staging table agreed with Finexta (Abhilash, 03/11/2026), created in UAT1:
 *
 *   STTM_KYC_REIS_PAYLOAD_CUSTOM
 *     KYC_REF_NO         FLEXCUBE KYC reference number
 *     SEQ_NO             submission: the first = STTM_CUSTOMER.MOD_NO, each revaluation (trigger R) the highest + 1
 *     MSGID              unique API message id
 *     REQUEST            JSON request sent to REIS
 *     RESPONSE           initial JSON response received from REIS
 *     PROCESS_STATUS     N new | W in progress | S success (REIS answered) | E failure
 *     REIS_FINAL_STATUS  CLEAN | PENDING | BLOCKED (FLEXCUBE authorizes accounts only for CLEAN)
 *     RETRY_COUNT        retry attempts for the same submission
 *     REQ_DATE           time of the latest claim (the claim token); kept when a claim is released (Abhilash 22/12/2026:
 *                        FLEXCUBE does not use it)
 *     RES_DATE           when the submission completed (S or E)
 */
/**
 * Words FLEXCUBE reads in REIS_FINAL_STATUS (Finexta 17/11/2026, in use on UAT1). Account authorization
 * is allowed only for CLEAN. PENDING is written when REIS answers PENDING; the callback's decision replaces it.
 */
export const StagingFinalStatus = {
  CLEAN: 'CLEAN',
  PENDING: 'PENDING',
  BLOCKED: 'BLOCKED',
} as const;

/** One of the words FLEXCUBE reads in REIS_FINAL_STATUS. */
export type StagingFinalWord = (typeof StagingFinalStatus)[keyof typeof StagingFinalStatus];

/** REIS CUSTOMER -> CLEAN, BLOCKED -> BLOCKED. Anything else is never mapped. */
export function toStagingFinalStatus(status: ReisFinalStatus): StagingFinalWord {
  switch (status) {
    case ReisFinalStatus.CUSTOMER:
      return StagingFinalStatus.CLEAN;
    case ReisFinalStatus.BLOCKED:
      return StagingFinalStatus.BLOCKED;
    default:
      throw new Error(`Unsupported REIS final status "${String(status)}"`);
  }
}

/**
 * The REIS_FINAL_STATUS word of what REIS answered: the final decision when one is known, else the onboarding answer
 * (CLEAN and REJECT are final at once, PENDING waits for the callback). Undefined while REIS has not answered.
 */
export function stagingWordFor(
  finalStatus: ReisFinalStatus | null,
  onboardingStatus: ReisOnboardingStatus | null,
): StagingFinalWord | undefined {
  if (finalStatus !== null) return toStagingFinalStatus(finalStatus);
  if (onboardingStatus === ReisOnboardingStatus.PENDING) return StagingFinalStatus.PENDING;
  const immediate =
    onboardingStatus === null ? undefined : IMMEDIATE_FINAL_STATUS[onboardingStatus];
  return immediate === undefined ? undefined : toStagingFinalStatus(immediate);
}

/** Minimal SQL port (Oracle in the application, a recorder in the SQL catalog). */
export type SqlBinds = Record<string, string | number | null>;
export type SqlRow = Record<string, unknown>;

export interface IFlexcubeSqlExecutor {
  /** Runs one statement with named binds and commits it. */
  execute(sql: string, binds: SqlBinds): Promise<{ rowsAffected: number }>;
  /** Runs a SELECT with named binds; rows are objects keyed by upper-case column name. */
  query(sql: string, binds: SqlBinds): Promise<SqlRow[]>;
}

/** The executor of the staging repository: also DML with RETURNING (the claim token). */
export interface IFlexcubeReturningExecutor extends IFlexcubeSqlExecutor {
  /**
   * Runs one DML statement with `RETURNING ... INTO :name` and commits it. `outNames` are the out binds (text); each
   * comes back as the list of values the statement returned (one per row changed).
   */
  executeReturning(
    sql: string,
    binds: SqlBinds,
    outNames: readonly string[],
  ): Promise<{ rowsAffected: number; out: Record<string, (string | null)[]> }>;
}

/** The executor supports DML with RETURNING (the staging repository's claim token). */
export const isReturningExecutor = (
  executor: IFlexcubeSqlExecutor,
): executor is IFlexcubeReturningExecutor =>
  typeof (executor as Partial<IFlexcubeReturningExecutor>).executeReturning === 'function';

/** Oracle unique-constraint violation (ORA-00001). */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /ORA-00001/.test(error.message);
}
/**
 * MSGID of a row created by this integration layer (a random UUID). Rows with any other MSGID
 * (e.g. Finexta's test row) are never touched. Used in REGEXP_LIKE(MSGID, pattern, 'i').
 */
export const OWN_MSGID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
/** Default column holding the key-person type (I / C); Finexta may name it differently on UAT. */
export const DEFAULT_KEYPERSON_TYPE_COLUMN = 'KYC_KEYPERSON_TYPE';

/** A plain Oracle identifier: a letter, then letters, digits, _ $ # (128 characters at most). */
const ORACLE_IDENTIFIER = '[A-Za-z][A-Za-z0-9_$#]{0,127}';
const PLAIN_IDENTIFIER = new RegExp(`^${ORACLE_IDENTIFIER}$`);
const QUALIFIED_IDENTIFIER = new RegExp(`^${ORACLE_IDENTIFIER}(\\.${ORACLE_IDENTIFIER})?$`);

/** A plain Oracle identifier (column, schema): the only text ever placed into SQL besides binds. */
export const isOracleIdentifier = (name: string): boolean => PLAIN_IDENTIFIER.test(name);

/** A plain Oracle identifier, optionally schema-qualified (table). */
export const isQualifiedOracleIdentifier = (name: string): boolean =>
  QUALIFIED_IDENTIFIER.test(name);

/** Only a plain Oracle column identifier may be used as the key-person type column. */
export function assertSafeColumnName(name: string): string {
  if (!isOracleIdentifier(name)) {
    throw new Error('FLEXCUBE_KEYPERSON_TYPE_COLUMN is not a valid Oracle column name');
  }
  return name;
}
export const FLEXCUBE_SQL_EXECUTOR = Symbol('IFlexcubeSqlExecutor');

/** Only plain Oracle identifiers (optionally schema-qualified) may be used as the table name. */
export function assertSafeTableName(name: string): string {
  if (!isQualifiedOracleIdentifier(name)) {
    throw new Error('FLEXCUBE_STAGING_TABLE is not a valid Oracle table name');
  }
  return name;
}
