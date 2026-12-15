import { collapseCaptionWhitespace } from '../domain/cue';
import { check, isNonBlankString } from '../domain/validation';
import { normalize, type ChapterLine } from './canonical';

/** One pass keeps source entities, Markdown escapes and structural backslashes distinct. */
export function literal(text: string): string {
  return text.replace(/[&<>\u0000-\u001f\u007f-\u009f\u2028\u2029]|^ +|(?<! ) +$|[\\`*_[\]#~|]|^[-+=]|(?<=^\d{1,9})[.)]/gu,
    token => token.startsWith(' ') ? '&#32;'.repeat(token.length)
      : /[\\`*_[\]#~|+=.)-]/u.test(token) ? '\\' + token : `&#${token.charCodeAt(0)};`);
}

function decode(text: string): string {
  const value = text.replace(/\\(.)|&#(\d{1,4});/gu, (_, escaped, code) => escaped ?? String.fromCharCode(Number(code)));
  check(value === normalize(value) && literal(value) === text, 'Markdown', 'has noncanonical escaping or normalization');
  return value;
}

function timestamp(seconds: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const minutes = Math.floor(seconds / 60);
  const prefix = minutes < 60 ? minutes : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;
  return `(${prefix}:${pad(seconds % 60)})`;
}

export function cueText(text: string) {
  const value = collapseCaptionWhitespace(normalize(text));
  check(value.length > 0, 'cue', 'must not be empty');
  return value;
}

export function cueLine(startMs: number, text: string) {
  return timestamp(Math.floor(startMs / 1000)) + ' ' + literal(cueText(text));
}

export function renderBody(title: string, description: string, chapters: ChapterLine[], lines: string) {
  const sections = ['# ' + literal(title), '## Description', description.split('\n').map(literal).join('\n')];
  if (chapters.length) sections.push('## Chapters', chapters.map(chapter =>
    '- ' + timestamp(chapter.start_seconds) + ' ' + literal(chapter.title)).join('\n'));
  return [...sections, '## Transcript', lines].join('\n\n') + '\n';
}

function timedLines(lines: string[], duration: number | null, chapter: boolean) {
  let previous = -1;
  return lines.map((line, index) => {
    const field = `${chapter ? 'chapter' : 'cue'}[${index}]`;
    const hardBreak = !chapter && index < lines.length - 1;
    check(!hardBreak || line.endsWith('\\'), field, 'requires a hard break');
    check(!chapter || line.startsWith('- '), field, 'requires a list marker');
    const data = line.slice(chapter ? 2 : 0, hardBreak ? -1 : undefined);
    const match = /^\((?:(\d+):)?(\d+):(\d\d)\) (.+)$/u.exec(data);
    check(match, field, 'requires an elapsed timestamp and text');
    const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    check(Number.isSafeInteger(seconds * 1000) && data.startsWith(timestamp(seconds) + ' '), field, 'has an invalid offset');
    check(seconds >= previous && (duration === null || seconds <= duration), field, 'is out of order or beyond duration');
    previous = seconds;
    const text = decode(match[4]);
    check(isNonBlankString(text) && (chapter || cueText(text) === text), field, 'requires normalized text');
    return { seconds, text };
  });
}

export function parseBody(body: string, title: string, duration: number | null) {
  const prefix = `# ${literal(title)}\n\n## Description\n\n`;
  check(body.startsWith(prefix), 'body', 'requires the original H1 followed by Description');
  const parts = body.slice(prefix.length, -1).split('\n\n## Transcript\n\n');
  check(parts.length === 2 && parts[1], 'body', 'requires exactly one final nonempty Transcript');
  const [source, lines] = parts;
  const sections = source.split('\n\n## Chapters\n\n');
  check(sections.length <= 2, 'body', 'has duplicate Chapters');
  const description = sections[0].split('\n').map(line => {
    const text = decode(line);
    check(!text.includes('\n'), 'description', 'requires physical line breaks');
    return text;
  }).join('\n');
  const chapters = sections.length === 1 ? [] : timedLines(sections[1].split('\n'), duration, true)
    .map(({ seconds, text }) => ({ start_seconds: seconds, title: text }));
  const cues = timedLines(lines.split('\n'), duration, false);
  return { description, chapters, cues, lines };
}
