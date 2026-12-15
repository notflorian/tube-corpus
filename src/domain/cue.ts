import { check, isNonBlankString, isNonNegativeSafeInteger, isRecord, ValidationError } from './validation';

/** One transcript cue with full millisecond precision; `endMs` is null when the source omits it. */
export interface Cue {
  text: string;
  startMs: number;
  endMs: number | null;
}

/**
 * Validates an untrusted cue list and returns a copy containing only cue fields.
 *
 * Cues must be nonempty, keep nondecreasing start offsets in their original order, and carry
 * nonblank text. Text is copied verbatim and offsets are never rounded or synthesized.
 */
export function parseCues(value: unknown, field = 'cues'): Cue[] {
  check(Array.isArray(value), field, 'must be an array');
  check(value.length > 0, field, 'must not be empty');

  let previousStart = 0;
  return Array.from(value, (cue: unknown, index) => {
    const path = `${field}[${index}]`;
    check(isRecord(cue), path, 'must be an object');
    const { text, startMs, endMs } = cue;
    check(isNonBlankString(text), `${path}.text`, 'must be nonblank text');
    check(isNonNegativeSafeInteger(startMs), `${path}.startMs`, 'must be a nonnegative safe integer');
    check(startMs >= previousStart, `${path}.startMs`, 'must not precede the previous cue');
    check(
      endMs === null || (isNonNegativeSafeInteger(endMs) && endMs >= startMs),
      `${path}.endMs`,
      'must be null or a safe integer not before startMs',
    );
    previousStart = startMs;
    return { text, startMs, endMs };
  });
}

export function areValidCues(value: unknown): value is Cue[] {
  try {
    parseCues(value);
    return true;
  } catch (error) {
    if (error instanceof ValidationError) return false;
    throw error;
  }
}

/**
 * Collapses caption whitespace to single spaces and trims it. Caption whitespace is the ECMAScript white space and
 * line terminator set plus NEL (U+0085), which the \s class omits.
 */
export function collapseCaptionWhitespace(text: string): string {
  return text.replace(/[\s\u0085]+/gu, ' ').trim();
}
