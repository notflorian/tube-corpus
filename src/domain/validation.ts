/**
 * Raised when a value crossing a trust boundary does not match its domain contract.
 * The message names the offending field and rule but never echoes the value, so it is
 * safe to surface in diagnostics even when the input carried private content.
 */
export class ValidationError extends Error {
  override readonly name = 'ValidationError';

  constructor(readonly field: string, rule: string) {
    super(`${field} ${rule}`);
  }
}

export function check(condition: unknown, field: string, rule: string): asserts condition {
  if (!condition) throw new ValidationError(field, rule);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lone UTF-16 surrogates do not round-trip through UTF-8. */
export function isWellFormedUnicode(value: string): boolean {
  return !/\p{Cs}/u.test(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Stable machine-readable token such as an error code or quality flag. */
export function isSlug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
}

/**
 * UTC timestamp in ISO 8601 extended format with up to nanosecond fractions, for example
 * `2026-12-10T14:00:00Z`. Adapters must convert numeric offsets to `Z` before storage.
 */
export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  // Date.parse rolls invalid calendar values over, so compare the components back.
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Sort key for a validated UTC timestamp, including its full fractional precision. */
export function utcTimestampSortKey(timestamp: string): string {
  return timestamp.slice(0, 19) + timestamp.slice(20, -1).padEnd(9, '0');
}

/** Calendar date in ISO 8601 format, for example `2026-09-15`. */
export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && isUtcTimestamp(`${value}T00:00:00Z`);
}

export function toUtcTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString();
}
