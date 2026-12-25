import { ObdxNotificationEntity } from './entities/obdx-notification.entity';
import { ObdxNotification1790000000008 } from './migrations/1790000000008-ObdxNotification';
import { ObdxAccountEntity } from './entities/obdx-account.entity';
import { ObdxAccount1790000000007 } from './migrations/1790000000007-ObdxAccount';
import { DataSourceOptions } from 'typeorm';
import { AppConfig } from '../config/configuration';
import { KycCaseEntity } from './entities/kyc-case.entity';
import { ReferenceMappingEntity } from './entities/reference-mapping.entity';
import { WebhookEventEntity } from './entities/webhook-event.entity';
import { InitialSchema1790000000000 } from './migrations/1790000000000-InitialSchema';
import { AddReisResponseText1790000000001 } from './migrations/1790000000001-AddReisResponseText';
import { FlexcubeUpdateStateAndWebhookAudit1790000000002 } from './migrations/1790000000002-FlexcubeUpdateStateAndWebhookAudit';
import { FlexcubeUpdateAttemptTracking1790000000003 } from './migrations/1790000000003-FlexcubeUpdateAttemptTracking';
import { SubmissionSeqNo1790000000004 } from './migrations/1790000000004-SubmissionSeqNo';
import { RevisionCount1790000000005 } from './migrations/1790000000005-RevisionCount';
import { SentSeqNo1790000000006 } from './migrations/1790000000006-SentSeqNo';
import { UnsupportedDatabaseError } from './persistence.errors';
import { setColumnDialect } from './column-types';
import { OracleNamingStrategy } from './oracle/oracle-naming.strategy';
import { ORACLE_MIGRATIONS, ORACLE_MIGRATIONS_TABLE } from './oracle/oracle-migrations';

export const ENTITIES = [
  KycCaseEntity,
  ReferenceMappingEntity,
  WebhookEventEntity,
  ObdxAccountEntity,
  ObdxNotificationEntity,
];
export const MIGRATIONS = [
  InitialSchema1790000000000,
  AddReisResponseText1790000000001,
  FlexcubeUpdateStateAndWebhookAudit1790000000002,
  FlexcubeUpdateAttemptTracking1790000000003,
  SubmissionSeqNo1790000000004,
  RevisionCount1790000000005,
  SentSeqNo1790000000006,
  ObdxAccount1790000000007,
  ObdxNotification1790000000008,
];

/**
 * Builds TypeORM options from configuration. Schema synchronization is never enabled: use migrations.
 * - `oracle`: production (its own schema on the bank's Oracle, user DB_ORACLE_USER, never the FLEXCUBE user).
 * - `sqlite`: local development, tests and UAT1; refused with NODE_ENV=production.
 * Any other DB_TYPE fails loudly instead of guessing.
 */
export function buildDataSourceOptions(
  database: AppConfig['database'],
  nodeEnv: string,
): DataSourceOptions {
  if (database.type === 'oracle') return oracleOptions(database);
  if (database.type !== 'sqlite') {
    throw new UnsupportedDatabaseError(
      `DB_TYPE "${database.type}" is not supported (use oracle, or sqlite outside production).`,
    );
  }
  if (nodeEnv === 'production') {
    throw new UnsupportedDatabaseError(
      'SQLite is for local development/testing only and cannot be used with NODE_ENV=production (use DB_TYPE=oracle).',
    );
  }
  if (!database.sqlitePath) {
    throw new UnsupportedDatabaseError('DB_SQLITE_PATH is required for DB_TYPE=sqlite.');
  }
  setColumnDialect('sqlite');
  return {
    type: 'better-sqlite3',
    database: database.sqlitePath,
    entities: ENTITIES,
    migrations: MIGRATIONS,
    synchronize: false,
    migrationsRun: false,
  };
}

const DEFAULT_ORACLE_POOL_MAX = 5;

function oracleOptions(database: AppConfig['database']): DataSourceOptions {
  const missing = [
    ['DB_ORACLE_USER', database.oracleUser],
    ['DB_ORACLE_PASSWORD', database.oraclePassword],
    ['DB_ORACLE_CONNECT_STRING', database.oracleConnectString],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) {
    throw new UnsupportedDatabaseError(`DB_TYPE=oracle needs ${missing.join(', ')}.`);
  }
  const schema = database.oracleSchema;
  if (schema !== undefined && !ORACLE_IDENTIFIER.test(schema)) {
    throw new UnsupportedDatabaseError('DB_ORACLE_SCHEMA must be a plain Oracle identifier.');
  }
  setColumnDialect('oracle');
  const poolMax = Math.max(2, Math.min(database.oraclePoolMax ?? DEFAULT_ORACLE_POOL_MAX, 20));
  return {
    type: 'oracle',
    username: database.oracleUser,
    password: database.oraclePassword,
    connectString: database.oracleConnectString,
    entities: ENTITIES,
    migrations: ORACLE_MIGRATIONS,
    migrationsTableName: ORACLE_MIGRATIONS_TABLE,
    namingStrategy: new OracleNamingStrategy(),
    synchronize: false,
    migrationsRun: false,
    extra: {
      poolMin: 1,
      poolMax,
      poolIncrement: 1,
      ...(schema ? { sessionCallback: currentSchemaCallback(schema.toUpperCase()) } : {}),
    },
  };
}

/** An unquoted Oracle identifier (no quotes, no spaces): safe to put in ALTER SESSION. */
const ORACLE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_$#]{0,127}$/;

/**
 * node-oracledb pool sessionCallback: every new pooled session resolves the adapter's unqualified table names
 * (entities and raw SQL alike) in `schema`. Runs once per new session, not per checkout.
 */
export function currentSchemaCallback(
  schema: string,
): (
  connection: { execute(sql: string): Promise<unknown> },
  requestedTag: string,
  callback: (error?: Error) => void,
) => void {
  if (!ORACLE_IDENTIFIER.test(schema)) throw new UnsupportedDatabaseError('invalid schema');
  return (connection, _requestedTag, callback) => {
    connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${schema}`).then(
      () => callback(),
      (error: Error) => callback(error),
    );
  };
}
