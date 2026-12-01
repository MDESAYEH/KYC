/** `value` cut to `max` characters (the length of the column it is stored in). */
export function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
