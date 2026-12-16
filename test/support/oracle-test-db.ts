import { DataSource } from 'typeorm';
import { buildDataSourceOptions } from '../../src/persistence/database.config';
import { ORACLE_SCHEMA_TABLES } from '../../src/persistence/oracle/1791000000000-OracleSchema';

/**
 * Optional Oracle runs of the persistence tests (`npm run test:oracle`: one test file at a time, since the files
 * share the tables). Skipped unless these are set (a throw-away schema, never a bank
 * database: every table of the adapter is emptied before each test):
 *   KYC_TEST_ORACLE_USER, KYC_TEST_ORACLE_PASSWORD, KYC_TEST_ORACLE_CONNECT_STRING (e.g. localhost:1521/FREEPDB1)
 * A local database: `docker run -d -p 1521:1521 -e ORACLE_PASSWORD=... -e APP_USER=KYC_TEST
 *   -e APP_USER_PASSWORD=... gvenzl/oracle-free:23-slim-faststart`.
 */
export const oracleTestSettings = (() => {
  const user = process.env.KYC_TEST_ORACLE_USER;
  const password = process.env.KYC_TEST_ORACLE_PASSWORD;
  const connectString = process.env.KYC_TEST_ORACLE_CONNECT_STRING;
  return user && password && connectString ? { user, password, connectString } : null;
})();

export const ORACLE_SKIP = oracleTestSettings
  ? false
  : 'set KYC_TEST_ORACLE_USER / _PASSWORD / _CONNECT_STRING to run against Oracle';

/** Migrated (once) and emptied Oracle data source. */
export async function openOracleTestDataSource(): Promise<DataSource> {
  if (!oracleTestSettings) throw new Error(String(ORACLE_SKIP));
  const ds = new DataSource({
    ...buildDataSourceOptions(
      {
        type: 'oracle',
        sqlitePath: undefined,
        oracleUser: oracleTestSettings.user,
        oraclePassword: oracleTestSettings.password,
        oracleConnectString: oracleTestSettings.connectString,
        oraclePoolMax: 2,
      },
      'test',
    ),
    logging: false,
  });
  await ds.initialize();
  try {
    await ds.runMigrations({ transaction: 'all' });
    for (const table of ORACLE_SCHEMA_TABLES) await ds.query(`TRUNCATE TABLE "${table}"`);
    return ds;
  } catch (error) {
    await ds.destroy(); // never leave a pool open: it would keep the test process alive
    throw error;
  }
}
