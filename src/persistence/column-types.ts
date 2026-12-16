import { ColumnType } from 'typeorm';

/**
 * The two column types whose name differs between the engines the adapter supports.
 * SQLite (local dev / UAT1): `datetime`, `boolean`. Oracle (production): `timestamp`, and a boolean stored as
 * NUMBER(1) (TypeORM writes 1/0 and reads it back as true/false when the column type is `Boolean`).
 *
 * Entities read the type through a getter, so it is resolved when the DataSource builds its metadata, after
 * `buildDataSourceOptions` has chosen the engine, and not when the entity file is imported.
 */
export type ColumnDialect = 'sqlite' | 'oracle';

let dialect: ColumnDialect = 'sqlite';

export function setColumnDialect(value: ColumnDialect): void {
  dialect = value;
}

export function columnDialect(): ColumnDialect {
  return dialect;
}

/**
 * Column options for a date-time column: `@Column(dateTime({ name: 'x', nullable: true }))`.
 * Returns a new object whose `type` is a getter (a spread would read it too early).
 */
export function dateTime<T extends object>(options: T): T & { readonly type: ColumnType } {
  return withType(options, () => (dialect === 'oracle' ? 'timestamp' : 'datetime'));
}

/** Column options for a boolean column (NUMBER(1) on Oracle), same pattern as `dateTime`. */
export function bool<T extends object>(options: T): T & { readonly type: ColumnType } {
  return withType(options, () => (dialect === 'oracle' ? Boolean : 'boolean'));
}

function withType<T extends object>(
  options: T,
  type: () => ColumnType,
): T & { readonly type: ColumnType } {
  const result = { ...options };
  Object.defineProperty(result, 'type', { get: type, enumerable: true, configurable: true });
  return result as T & { readonly type: ColumnType };
}
