import { decodeHTMLStrict } from 'entities';
import type { Cue } from '../domain/cue';
import { check } from '../domain/validation';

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
  // Keep the text tokens separate so removing a tag cannot join fragments into a character reference.
  const presentationTag = /^<\/?[ciub](?:\.[^\s<>.]+)*>$/u;
  const inlineTimestamp = /^<((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})>$/u;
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
    return token !== '' && !presentationTag.test(token);
  });
  const voice = /^<v[ \t]+([^<>\n]+)>$/u.exec(tokens[0] ?? '');
  if (voice) {
    tokens.shift();
    if (tokens.at(-1) === '</v>') tokens.pop();
  }
  if (tokens.some(token => token.includes('<'))) throw new AmbiguousCaptionFile();
  const body = tokens.map(decodeHTMLStrict).join('');
  if (!voice) return body;
  const speaker = decodeHTMLStrict(voice[1]).trim();
  if (!speaker || !body.trim()) throw new AmbiguousCaptionFile();
  return speaker + ': ' + body;
}

function cueText(lines: string[], format: TimedFormat, startMs: number, endMs: number): string {
  const text = lines.join('\n');
  // A timestamp-shaped arrow line signals a merged cue whatever its spacing; dialogue arrows stay accepted.
  const hasUnexpectedTiming = format === 'vtt'
    ? text.includes('-->')
    : lines.some(line => /^[ \t]*\d+:[^\s:]+:\S+[ \t]+-->/.test(line)
      || /\d+:\d+:\d+(?:[,.]\d+)?[ \t]*-->[ \t]*\d+:\d+:\d+/.test(line));
  check(text.trim() && !hasUnexpectedTiming, 'cue', 'must have an unambiguous text block');
  if (format === 'vtt') return webVttCueText(text, startMs, endMs);
  if (/<\/?[A-Za-z]|\{\\/u.test(text)) throw new AmbiguousCaptionFile();
  return text;
}

/** Parses cue boundaries and decodes WebVTT payload tokens before text normalization. */
export function parseTimedText(format: TimedFormat, input: string, language: string): Cue[] {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  check(!text.includes('\u0000'), 'file', 'must contain text');
  const blocks = text.split(format === 'vtt' ? /\n{2,}/ : /\n(?:[ \t]*\n)+/);
  if (format === 'vtt') {
    const [signature, ...headers] = (blocks.shift() ?? '').split('\n');
    check(/^WEBVTT(?:[ \t][^\n]*)?$/.test(signature) && !signature.includes('-->'), 'header', 'must identify WebVTT');
    // Unknown headers can affect interpretation, such as X-TIMESTAMP-MAP shifting cue offsets.
    for (const line of headers) {
      const header = /^(Kind|Language):[ \t]*([^\s:][^:]*)$/.exec(line);
      if (!header || (header[1] === 'Language' && Intl.getCanonicalLocales(header[2].trim())[0] !== language)) {
        throw new AmbiguousCaptionFile();
      }
    }
  }
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    if (format === 'vtt' && /^NOTE(?:[ \t]|$)/.test(lines[0])) {
      check(!block.includes('-->'), 'note', 'must not contain cue timing');
      continue;
    }
    if (format === 'vtt' && /^(STYLE|REGION)$/.test(lines[0])) throw new AmbiguousCaptionFile();
    if (!lines[0].includes('-->')) {
      check(format === 'vtt' || /^\d+$/.test(lines[0]), 'identifier', 'must identify a cue');
      lines.shift();
    }
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)([ \t]+\S.*)?[ \t]*$/.exec(lines.shift() ?? '');
    check(timing, 'timing', 'must contain start and end timestamps');
    // Cue settings only position the text. Any other trailing token is unsupported.
    if (timing[3] && (format === 'srt' || !/^(?:[ \t]+(?:vertical|line|position|size|align|region):\S+)+[ \t]*$/.test(timing[3]))) {
      throw new AmbiguousCaptionFile();
    }
    const startMs = timestamp(timing[1], format);
    const endMs = timestamp(timing[2], format);
    check(format !== 'vtt' || endMs > startMs, 'timing', 'WebVTT cue end must follow its start');
    cues.push({ startMs, endMs, text: cueText(lines, format, startMs, endMs) });
  }
  return cues;
}
