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

function cueText(lines: string[], format: TimedFormat): string {
  let text = lines.join('\n');
  check(text.trim() && !text.includes('-->'), 'cue', 'must have an unambiguous text block');
  if (format === 'vtt') {
    // Class, italic, bold, underline and karaoke timestamp tags only style the enclosed text.
    text = text.replace(/<\/?[ciub](?:\.[^\s<>.]+)*>|<(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}>/gu, '');
    // Voice annotations name the speaker of the enclosed text.
    const voice = /^<v[ \t]+([^<>\n]+)>([^<>]+?)(?:<\/v>)?$/u.exec(text);
    if (voice && voice[1].trim() && voice[2].trim()) text = voice[1].trim() + ': ' + voice[2];
    else if (text.includes('<')) throw new AmbiguousCaptionFile();
  } else if (/<\/?[A-Za-z]|\{\\/u.test(text)) {
    throw new AmbiguousCaptionFile();
  }
  return text;
}

/** Parses cue boundaries and payloads. Normalization and offset validation follow at acquisition. */
export function parseTimedText(format: TimedFormat, input: string): Cue[] {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  check(!text.includes('\u0000'), 'file', 'must contain text');
  const blocks = text.split(/\n(?:[ \t]*\n)+/);
  if (format === 'vtt') {
    const [signature, ...headers] = (blocks.shift() ?? '').split('\n');
    check(/^WEBVTT(?:[ \t][^\n]*)?$/.test(signature) && !signature.includes('-->'), 'header', 'must identify WebVTT');
    // Descriptive Kind and Language headers carry no timing; others, such as X-TIMESTAMP-MAP, can shift offsets.
    if (headers.some(line => !/^(?:Kind|Language):[ \t]*[^\s:][^:]*$/.test(line))) throw new AmbiguousCaptionFile();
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
    cues.push({ startMs: timestamp(timing[1], format), endMs: timestamp(timing[2], format), text: cueText(lines, format) });
  }
  return cues;
}
