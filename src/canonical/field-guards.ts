import { MissingRequiredFieldError } from './transformation.errors';

/**
 * Required text: a non-blank string, returned UNCHANGED (nothing is trimmed). The error names the field, never the
 * value. Shared by the FLEXCUBE -> canonical mapper and the canonical -> REIS transformer.
 */
export function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new MissingRequiredFieldError(field);
  return value;
}
