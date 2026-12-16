import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { renderOracleSchemaScript } from '../persistence/oracle/oracle-schema-script';

/** CLI: `npm run schema:oracle` writes deploy/oracle/kyc-adapter-schema.sql from the Oracle migration. */
const target = process.argv[2] ?? 'deploy/oracle/kyc-adapter-schema.sql';
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, renderOracleSchemaScript());
console.log(`Written: ${target}`);
