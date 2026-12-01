import { loadEnvFile } from './load-env-file';

/**
 * Runs a command-line tool (migrations, mappings seed, SQLite backup, Oracle SQL check): loads `.env` like the
 * application does, then `main`. A failure prints only `describe(error)` (the tools choose a safe text: a message
 * they wrote or an Oracle code, never a stack or a payload) and exits with code 1.
 */
export function runCli(
  main: () => Promise<void>,
  describe: (error: unknown) => string = (error) =>
    error instanceof Error ? error.message : String(error),
): void {
  loadEnvFile();
  main().catch((error: unknown) => {
    console.error(describe(error));
    process.exit(1);
  });
}
