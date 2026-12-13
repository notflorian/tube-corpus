import { decodeHTML } from 'entities';
import type { Cue } from '../domain/cue';
import { check } from '../domain/validation';
import { collapseCaptionWhitespace, type Pace } from './caption-contract';

/** The source uses formatting or metadata outside the supported lossless subset. */
export class AmbiguousCaptionFile extends Error {}

type TimedFormat = 'srt' | 'vtt';

function timestamp(value: string, format: TimedFormat): number {
  const pattern = format === 'srt'
    ? /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/
    : /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
  const match = pattern.exec(value);
  check(match, 'timestamp', 'must include a valid millisecond timestamp');
  const milliseconds = ((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]);
  check(Number.isSafeInteger(milliseconds), 'timestamp', 'must fit a safe integer');
  return milliseconds;
}

function webVttCueText(text: string, startMs: number, endMs: number): string {
  // WebVTT follows the HTML character reference rules, which also accept legacy references without a semicolon.
  // Keep the text tokens separate so removing a tag cannot join fragments into a character reference.
  // WebVTT class names exclude only tab, line feed, form feed, carriage return, space, period and tag delimiters.
  const presentationTag = /^<([ciub])(?:\.[^\t\n\f\r .<>]+)*>$/u;
  const voiceTag = /^<v(?:\.[^\t\n\f\r .<>]+)*[ \t]+([^<>\n]+)>$/u;
  const endTag = /^<\/([ciubv])>$/u;
  const inlineTimestamp = /^<((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})>$/u;
  const openTags: string[] = [];
  let previousMs = startMs;
  const tokens = text.split(/(<[^<>\n]*>)/u).filter(token => {
    const inline = inlineTimestamp.exec(token);
    if (inline) {
      // Inline timestamps must increase strictly within the cue interval.
      const ms = timestamp(inline[1], 'vtt');
      check(ms > previousMs && ms < endMs, 'timing', 'WebVTT inline timestamps must increase within the cue');
      previousMs = ms;
      return false;
    }
    const presentation = presentationTag.exec(token);
    if (presentation) {
      openTags.push(presentation[1]);
      return false;
    }
    if (voiceTag.test(token)) {
      openTags.push('v');
    }
    const end = endTag.exec(token);
    if (end) {
      check(openTags.pop() === end[1], 'cue', 'WebVTT tags must close in nesting order');
      return end[1] === 'v';
    }
    return token !== '';
  });
  // A leading voice span may follow only text that decodes to whitespace, which normalization removes.
  // Each skipped token is decoded once here and never reaches the output.
  const voiceAt = tokens.findIndex(token => voiceTag.test(token));
  const voice = voiceAt >= 0 && tokens.slice(0, voiceAt)
    .every(token => !token.includes('<') && !collapseCaptionWhitespace(decodeHTML(token))) ? voiceTag.exec(tokens[voiceAt]) : null;
  // Only a voice span covering the entire cue may omit its end tag.
  check(!openTags.length || (openTags.length === 1 && openTags[0] === 'v' && voice && text.startsWith(voice[0])),
    'cue', 'WebVTT tags must be closed');
  if (voice) tokens.splice(0, voiceAt + 1);
  // The nesting check admits a closing voice tag only for the leading voice span, and at most once.
  if (tokens.some(token => token !== '</v>' && token.includes('<'))) throw new AmbiguousCaptionFile();
  // Decode each text token exactly once, so validation and output read the same characters.
  // Pass each token alone: decodeHTML reads a second argument as its decoding mode.
  const decoded = tokens.map(token => token === '</v>' ? '' : decodeHTML(token));
  if (!voice) return decoded.join('');
  const close = tokens.indexOf('</v>');
  const body = (close < 0 ? decoded : decoded.slice(0, close)).join('');
  // Whitespace after the closing voice tag is surrounding cue whitespace, which normalization removes.
  const after = close < 0 ? '' : decoded.slice(close + 1).join('');
  // Speaker, body and trailing text use the same whitespace definition as cue normalization.
  const speaker = collapseCaptionWhitespace(decodeHTML(voice[1]));
  if (!speaker || !collapseCaptionWhitespace(body) || collapseCaptionWhitespace(after)) throw new AmbiguousCaptionFile();
  return speaker + ': ' + body;
}

/**
 * Reports whether JSON source that JSON.parse already accepted repeats a member name in one object, which
 * JSON.parse resolves silently to the last value. Each number token is passed to the visitor in source order.
 */
export function hasDuplicateMembers(source: string, visitNumber: (token: string) => void = () => {}): boolean {
  const objects: Set<string>[] = [];
  // Inspect the original tokens, including escaped key spellings.
  const tokens = /"(?:\\[\s\S]|[^"\\])*"(?:\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token] of source.matchAll(tokens)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const keys = objects[objects.length - 1];
      if (keys.has(key)) return true;
      keys.add(key);
    } else if (token[0] !== '"') {
      visitNumber(token);
    }
  }
  return false;
}

// A whole line made of two timestamp-like values around an arrow, optionally followed by SRT
// X1/X2/Y1/Y2 coordinates, is a cue boundary even when malformed, including signs inside its
// components. Such a line cannot be told apart from dialogue made only of a time range.
const timestampLike = String.raw`(?=[\w:.,+-]*\d)(?=[\w:.,+-]*[:.,])[\w:.,+-]+`;
// Any horizontal space separator, such as a no-break space, may surround the components.
const space = String.raw`[\t\p{Zs}]`;
const srtCoordinates = String.raw`(?:${space}+[XY][12]:[\w.,+-]+)*`;
const srtTimingLike = new RegExp(
  String.raw`^${space}*${timestampLike}${space}*-->${space}*${timestampLike}${srtCoordinates}${space}*$`, 'iu');

// WebVTT cue setting values follow the W3C WebVTT cue settings syntax. A percentage captures its number for the range check.
const percentage = String.raw`(\d+(?:\.\d+)?)%`;
const cueSettingValues = new Map<string, RegExp>([
  ['vertical', /^(?:rl|lr)$/u],
  ['line', new RegExp(String.raw`^(?:${percentage}|-?\d+)(?:,(?:start|center|end))?$`, 'u')],
  ['position', new RegExp(String.raw`^${percentage}(?:,(?:line-left|center|line-right))?$`, 'u')],
  ['size', new RegExp(String.raw`^${percentage}$`, 'u')],
  ['align', /^(?:start|center|end|left|right)$/u],
  // A region identifier excludes ASCII whitespace and the arrow, which the caller rejects for the whole list.
  ['region', /^[^\t\n\f\r ]+$/u],
]);

/** Validates a WebVTT cue settings list, which only positions the cue and never changes its text or timing. */
function checkCueSettings(settings: string): void {
  // An arrow after the cue timings can only come from a merged cue boundary.
  check(!settings.includes('-->'), 'timing', 'must contain a single cue timing');
  const names = new Set<string>();
  for (const setting of settings.split(/[ \t]+/u).filter(Boolean)) {
    const [, name, value] = /^([^:]*):(.*)$/u.exec(setting) ?? [];
    const match = name === undefined ? null : cueSettingValues.get(name)?.exec(value) ?? null;
    // Each setting may appear once, and a percentage must lie within 0..100. The decimal digits are compared
    // directly, since converting them to a number would round a value just above 100 down to 100.
    const [whole, fraction = ''] = match?.[1]?.split('.') ?? ['0'];
    const percent = Number(whole);
    if (!match || names.has(name) || percent > 100 || (percent === 100 && /[1-9]/u.test(fraction))) throw new AmbiguousCaptionFile();
    names.add(name);
  }
}

function cueText(lines: string[], format: TimedFormat, startMs: number, endMs: number): string {
  const text = lines.join('\n');
  // Detect timing lines at cue boundaries without treating an inline quotation as timing.
  const hasUnexpectedTiming = format === 'vtt'
    ? text.includes('-->')
    : lines.some(line => srtTimingLike.test(line));
  check(text.trim() && !hasUnexpectedTiming, 'cue', 'must have an unambiguous text block');
  if (format === 'vtt') return webVttCueText(text, startMs, endMs);
  if (/<\/?[A-Za-z]|\{\\/u.test(text)) throw new AmbiguousCaptionFile();
  return text;
}

/** Parses cue boundaries and decodes WebVTT payload tokens before text normalization. */
export async function parseTimedText(format: TimedFormat, input: string, language: string,
  pace: Pace = () => undefined): Promise<Cue[]> {
  const normalized = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // Trim trailing line feeds by scanning back once; a trailing-anchored pattern rescans every interior run.
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 10) end--;
  const text = normalized.slice(0, end);
  check(!text.includes('\u0000'), 'file', 'must contain text');
  const blocks = text.split(format === 'vtt' ? /\n{2,}/ : /\n(?:[ \t]*\n)+/);
  if (format === 'vtt') {
    const [signature, ...headers] = (blocks.shift() ?? '').split('\n');
    check(/^WEBVTT(?:[ \t][^\n]*)?$/.test(signature) && !signature.includes('-->'), 'header', 'must identify WebVTT');
    // Unknown headers can affect interpretation, such as X-TIMESTAMP-MAP shifting cue offsets.
    for (const line of headers) {
      const header = /^(Kind|Language):[ \t]*([^\s:][^:]*)$/.exec(line);
      if (!header) throw new AmbiguousCaptionFile();
      const value = header[2].trim();
      if (header[1] === 'Kind' ? !['captions', 'subtitles'].includes(value) : Intl.getCanonicalLocales(value)[0] !== language) {
        throw new AmbiguousCaptionFile();
      }
    }
  }
  const cues: Cue[] = [];
  for (const block of blocks) {
    await pace();
    // A block made only of whitespace carries neither timing nor text, wherever it appears.
    if (!collapseCaptionWhitespace(block)) continue;
    const lines = block.split('\n');
    // A comment cannot contain an arrow, so an identifier line such as `NOTE 1` followed by timing starts a cue.
    if (format === 'vtt' && /^NOTE(?:[ \t]|$)/.test(lines[0]) && !lines[1]?.includes('-->')) {
      check(!block.includes('-->'), 'note', 'must not contain cue timing');
      continue;
    }
    // As with NOTE, a STYLE or REGION line followed by timing is a cue identifier.
    if (format === 'vtt' && /^(STYLE|REGION)$/.test(lines[0]) && !lines[1]?.includes('-->')) throw new AmbiguousCaptionFile();
    if (!lines[0].includes('-->')) {
      check(format === 'vtt' || /^\d+$/.test(lines[0]), 'identifier', 'must identify a cue');
      lines.shift();
    }
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)([ \t]+\S.*)?[ \t]*$/.exec(lines.shift() ?? '');
    check(timing, 'timing', 'must contain start and end timestamps');
    // WebVTT cue settings only position the text. SRT settings and any other trailing token are unsupported.
    if (timing[3]) {
      if (format === 'srt') throw new AmbiguousCaptionFile();
      checkCueSettings(timing[3]);
    }
    const startMs = timestamp(timing[1], format);
    const endMs = timestamp(timing[2], format);
    check(format !== 'vtt' || endMs > startMs, 'timing', 'WebVTT cue end must follow its start');
    cues.push({ startMs, endMs, text: cueText(lines, format, startMs, endMs) });
  }
  return cues;
}
