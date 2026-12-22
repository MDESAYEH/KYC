import { OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'oracledb';
import {
  IFlexcubeReturningExecutor,
  isOracleIdentifier,
  SqlBinds,
  SqlRow,
} from './flexcube-staging';
import { assertValidBinds } from './sql-binds';

export interface FlexcubeDbConfig {
  readonly user: string;
  readonly password: string;
  /** Easy Connect string, e.g. host:1521/SERVICE. */
  readonly connectString: string;
  /**
   * Optional schema owning the FLEXCUBE tables (e.g. FCUBS) when the integration user has no
   * synonyms: set as CURRENT_SCHEMA on every pooled session. Validated as a plain identifier.
   */
  readonly schema?: string;
}

/** A plain Oracle identifier only (letters, digits, _ $ #), never anything else. */
export function assertSafeSchema(schema: string): string {
  if (!isOracleIdentifier(schema)) {
    throw new Error('FLEXCUBE_DB_SCHEMA is not a valid Oracle schema name');
  }
  return schema;
}

/**
 * Statements that may be handed to Oracle's parser without any risk. getStatementInfo() only
 * parses SELECT / WITH / INSERT / UPDATE (no row is read or changed), but Oracle EXECUTES DDL
 * during that call, and PL/SQL, MERGE or DELETE have no place in this integration: refused here.
 */
const PARSE_ONLY_ALLOWED = /^\s*(SELECT|WITH|INSERT|UPDATE)\b/i;

export class ParseOnlyRefusedError extends Error {
  constructor() {
    super(
      'Only SELECT, WITH, INSERT or UPDATE statements can be parsed (no DDL / PL/SQL / DELETE)',
    );
    this.name = 'ParseOnlyRefusedError';
  }
}

export interface StatementInfo {
  /** Bind names exactly as Oracle's parser sees them (upper-case). */
  bindNames: string[];
  /** oracledb.STMT_TYPE_* code. */
  statementType: number;
}

/** Guard for describe(): a single SELECT / WITH / INSERT / UPDATE statement only. */
export function assertParseOnly(sql: string): void {
  if (!PARSE_ONLY_ALLOWED.test(sql) || /;\s*\S/.test(sql)) throw new ParseOnlyRefusedError();
}

/**
 * node-oracledb (Thin mode: no Oracle Client install needed) with a small lazy pool.
 * Every statement is committed on its own (autoCommit). Credentials are never logged.
 */
export class OracleSqlExecutor implements IFlexcubeReturningExecutor, OnModuleDestroy {
  private pool: Promise<Pool> | null = null;

  constructor(private readonly config: FlexcubeDbConfig) {
    if (config.schema !== undefined) assertSafeSchema(config.schema);
  }

  private getPool(): Promise<Pool> {
    if (!this.pool) {
      this.pool = import('oracledb').then((oracledb) =>
        oracledb.default.createPool({
          user: this.config.user,
          password: this.config.password,
          connectString: this.config.connectString,
          poolMin: 0,
          poolMax: 4,
          ...(this.config.schema
            ? {
                sessionCallback: (
                  conn: import('oracledb').Connection,
                  _tag: string,
                  done: (err?: Error) => void,
                ) => {
                  conn
                    .execute(`ALTER SESSION SET CURRENT_SCHEMA = ${this.config.schema}`)
                    .then(() => done(), done);
                },
              }
            : {}),
        }),
      );
      // A failed pool creation is not cached: the next call tries again.
      this.pool.catch(() => (this.pool = null));
    }
    return this.pool;
  }

  async execute(sql: string, binds: SqlBinds): Promise<{ rowsAffected: number }> {
    assertValidBinds(sql, binds); // before Oracle: reserved-word names give ORA-01745
    const conn = await (await this.getPool()).getConnection();
    try {
      const res = await conn.execute(sql, binds, { autoCommit: true });
      return { rowsAffected: res.rowsAffected ?? 0 };
    } finally {
      await conn.close();
    }
  }

  async executeReturning(
    sql: string,
    binds: SqlBinds,
    outNames: readonly string[],
  ): Promise<{ rowsAffected: number; out: Record<string, (string | null)[]> }> {
    assertValidBinds(sql, { ...binds, ...Object.fromEntries(outNames.map((n) => [n, ''])) });
    const oracledb = (await import('oracledb')).default;
    const conn = await (await this.getPool()).getConnection();
    try {
      const all: Record<string, unknown> = { ...binds };
      for (const n of outNames)
        all[n] = { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 64 };
      const res = await conn.execute(sql, all as import('oracledb').BindParameters, {
        autoCommit: true,
      });
      const outBinds = (res.outBinds ?? {}) as Record<string, unknown>;
      const out: Record<string, (string | null)[]> = {};
      for (const n of outNames) {
        const v = outBinds[n];
        out[n] = Array.isArray(v) ? v.map((x) => (x == null ? null : String(x))) : [];
      }
      return { rowsAffected: res.rowsAffected ?? 0, out };
    } finally {
      await conn.close();
    }
  }

  async query(sql: string, binds: SqlBinds): Promise<SqlRow[]> {
    assertValidBinds(sql, binds);
    const oracledb = (await import('oracledb')).default;
    const conn = await (await this.getPool()).getConnection();
    try {
      const res = await conn.execute<SqlRow>(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        // CLOB / NCLOB columns come back as plain strings.
        fetchTypeHandler: (meta) =>
          meta.dbType === oracledb.DB_TYPE_CLOB || meta.dbType === oracledb.DB_TYPE_NCLOB
            ? { type: oracledb.STRING }
            : undefined,
      });
      return res.rows ?? [];
    } finally {
      await conn.close();
    }
  }

  /**
   * PARSE ONLY: asks Oracle to parse the statement (connection.getStatementInfo) and returns the
   * bind names its parser found, WITHOUT executing it: no row is read, inserted or updated, and
   * nothing is committed. A reserved-word bind (ORA-01745), an unknown column (ORA-00904) or a
   * missing privilege / object (ORA-00942) is raised as the Oracle error. Used by the read-only
   * `check:oracle-sql` tool on UAT1.
   */
  async describe(sql: string): Promise<StatementInfo> {
    assertParseOnly(sql);
    const conn = await (await this.getPool()).getConnection();
    try {
      const info = await conn.getStatementInfo(sql);
      return {
        bindNames: (info.bindNames ?? []).map((n) => n.toUpperCase()),
        statementType: info.statementType ?? -1,
      };
    } finally {
      await conn.close();
    }
  }

  /** Idempotent: a second call (or a pool that never opened) is a no-op. */
  async onModuleDestroy(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    if (!pool) return;
    try {
      await (await pool).close(5);
    } catch {
      // already closed, or the pool never opened (e.g. unreachable host)
    }
  }
}
