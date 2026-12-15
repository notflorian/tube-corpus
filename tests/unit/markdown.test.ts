import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ValidationError } from '../../src/domain/validation';
import { canonicalJson, documentIdentity } from '../../src/export/canonical';
import { renderMarkdown, validateMarkdown } from '../../src/export/markdown';
import { example, path } from '../fixtures/markdown';

const golden = readFileSync('tests/fixtures/canonical.md');
const original = golden.toString('utf8');
const encode = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');

describe('canonical Markdown', () => {
  it('matches the complete French example byte for byte and independently verifies every digest', async () => {
    const { source, selected } = example();
    const result = await renderMarkdown(source, selected);
    expect(result.path).toBe(path);
    expect(result.documentId).toBe('youtube:EXAMPLE0001');
    expect(Buffer.from(result.bytes).equals(golden)).toBe(true);
    expect(original).toMatch(/^---\n[^\r]*\.\n$/);
    expect(readFileSync('docs/transcript-markdown-format.md', 'utf8')).toContain(original);
    const { ingestion, ...front_matter } = parse(original.split('---\n')[1]);
    const lines = [
      "(0:00) L'assurance-vie est le placement préféré\\",
      '(0:01) des Français. Et pourtant, beaucoup ne\\',
      '(0:03) comprennent pas comment elle marche.',
    ].join('\n');
    expect(original.split('## Transcript\n\n')[1]).toBe(lines + '\n');
    const description = "Une introduction au fonctionnement de l'assurance-vie.";
    const metadata_hash = sha(JSON.stringify({ chapters: [], description, front_matter }, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value));
    const transcript_hash = sha(lines);
    const content_hash = sha(JSON.stringify({ metadata_hash, transcript_hash }));
    expect(ingestion).toEqual({ extracted_at: selected.extractedAt, updated_at: selected.updatedAt,
      extractor: 'tube-corpus', extractor_version: '1.0.0', content_hash, transcript_hash, metadata_hash });
    expect(result.hashes).toEqual({ metadata: metadata_hash, transcript: transcript_hash, content: content_hash });
    const omitted = await renderMarkdown(source, selected, { includeMetadataHash: false });
    expect(omitted.hashes).toEqual(result.hashes);
    expect(new TextDecoder().decode(omitted.bytes)).not.toContain('metadata_hash');
  });

  it('sorts nested keys independently of property enumeration while preserving array order and paragraphs', () => {
    expect(canonicalJson({ z: [{ 2: 2, 10: 10 }, true, null], a: 'e\u0301\r\n\r\nx' }))
      .toBe('{"a":"é\\n\\nx","z":[{"10":10,"2":2},true,null]}');
  });

  it('retains equal seconds and mixed elapsed timestamps without links, ranges or milliseconds', async () => {
    const { source, selected } = example();
    source.metadata!.durationMs = 43_389_999;
    selected.cues = [0, 999, 3_599_999, 3_600_000, 43_389_000].map(startMs => ({ startMs, endMs: null, text: 'Again' }));
    const result = await renderMarkdown(source, selected);
    const body = new TextDecoder().decode(result.bytes);
    expect(body).toContain('format: "H:MM:SS"');
    expect(body.split('## Transcript\n\n')[1]).toBe(
      '(0:00) Again\\\n(0:00) Again\\\n(59:59) Again\\\n(1:00:00) Again\\\n(12:03:09) Again\n');
    source.metadata!.durationMs = 43_389_000;
    selected.cues[4].endMs = 43_389_001;
    await expect(renderMarkdown(source, selected)).rejects.toThrow(/duration/);
  });

  it('round-trips optional fields, untrusted literal data and trailing backslashes without decoding entities twice', async () => {
    const { source, selected } = example();
    const description = '  ---\r\n## Transcript\r\n\r\n<script>alert("x")</script>\n&copy; &#10; \n\nFirst\nSecond\n1. item\n+ list\n===\n\n';
    const title = 'false: "x"\n## Chapters # **bold** <img> Cafe\u0301 \u{1f600} \u007f\u0080\u0085\u009f\ufffe\uffff';
    source.channel.handle = '@test';
    Object.assign(source.metadata!, {
      title, description: { status: 'available', text: description },
      authors: [{ name: 'true' }], speakers: [{ id: '0001', name: 'null' }],
      chapters: [{ startMs: 999, title: '---' }, { startMs: 2100, title: 'A\n## Transcript' }],
    });
    const texts = ['[link](url) &lt; \u{1f600} \\', 'Cafe\u0301 <img> \\\\', '# Title * --- \\'];
    selected.cues = texts.map((text, startMs) => ({ text, startMs, endMs: null }));
    const { bytes } = await renderMarkdown(source, selected, { includeWordCount: true });
    const parsed = await validateMarkdown(bytes, path);
    expect(parsed.description).toBe(description.replaceAll('\r\n', '\n'));
    expect(parsed.frontMatter).toMatchObject({
      title: title.normalize(), authors: source.metadata!.authors, speakers: source.metadata!.speakers,
      channel: { handle: '@test' }, transcript: { word_count: 12 },
    });
    expect(parsed.chapters).toEqual([{ start_seconds: 0, title: '---' }, { start_seconds: 2, title: 'A\n## Transcript' }]);
    expect(parsed.cues.map(cue => cue.text)).toEqual(texts.map(text => text.normalize()));
    const document = new TextDecoder().decode(bytes);
    expect(document).not.toContain('<');
    expect(document).toContain('\\u007f\\u0080\\u0085\\u009f\\ufffe\\uffff');
    const tampered = document.replace('First\nSecond', 'First&#10;Second');
    await expect(validateMarkdown(encode(tampered), path)).rejects.toBeInstanceOf(ValidationError);
    const body = document.split('\n---\n\n')[1];
    expect(body).toContain('## Chapters\n\n- (0:00) \\---\n- (0:02) A&#10;\\#\\# Transcript');
    expect(body).not.toMatch(/<|^---$|\[link\]/mu);
    expect(body.match(/^## Transcript$/gm)).toHaveLength(1);
    expect(body.trimEnd().split('\n').slice(-3).map(line => line.match(/\\+$/)?.[0].length)).toEqual([3, 5, 2]);
  });

  it('does not truncate large transcripts or collapse repeated lines across the hour', async () => {
    const { source, selected } = example();
    source.metadata!.durationMs = null;
    selected.cues = Array.from({ length: 10_000 }, (_, i) =>
      ({ startMs: 1000 * i, endMs: null, text: 'Repeated text.' }));
    const { bytes } = await renderMarkdown(source, selected);
    const parsed = await validateMarkdown(bytes, path);
    expect(parsed.cues).toHaveLength(10_000);
    expect(parsed.cues.at(-1)).toEqual({ seconds: 9999, text: 'Repeated text.' });
  });

  it('supports empty sections, explicit unknowns, equal titles and distinct case-sensitive track keys', async () => {
    const { source, selected } = example();
    Object.assign(source.metadata!, { publishedAt: null, durationMs: null, description: { status: 'unavailable' }, language: 'und' });
    selected.language = 'und';
    selected.originalLanguage = null;
    selected.extractor.version = null;
    const main = await renderMarkdown(source, selected);
    expect(main.path).toBe(path.replace('2026-09-15', 'unknown'));
    const parsed = await validateMarkdown(main.bytes, main.path);
    expect(parsed).toMatchObject({ description: '', chapters: [], frontMatter: {
      duration_seconds: null, published_at: null, language: 'und', transcript: { language: 'und', original_language: null },
    } });
    expect(parsed.frontMatter.ingestion).not.toHaveProperty('extractor_version');
    const variants = await Promise.all(['local.A:b', 'local.a:b', 'local.a.b', 'a'.repeat(128)].map(trackKey =>
      renderMarkdown(source, { ...selected, trackKey }, { additionalTrack: true })));
    const other = await renderMarkdown({ ...source, videoId: 'EXAMPLE0002', url: source.url.replace('0001', '0002') },
      { ...selected, videoId: 'EXAMPLE0002' });
    const documents = [main, ...variants, other];
    expect(new Set(documents.map(doc => doc.path)).size).toBe(documents.length);
    expect(new Set(documents.map(doc => doc.documentId)).size).toBe(documents.length);
    expect(variants[0].path).toBe(main.path.replace('.md', '-' + sha('local.A:b').slice(7) + '.md'));
    await expect(validateMarkdown(variants[0].bytes, variants[0].path, 'local.a:b')).rejects.toThrow(/identity/);
    await expect(validateMarkdown(main.bytes, '../' + main.path)).rejects.toThrow(/identity/);
  });

  it.each(['../escape', '/absolute', 'x\\\\y', 'a/b', '', '..', 'a%2fb'])('rejects unsafe components %j', async key => {
    const { source } = example();
    await expect(documentIdentity(source.channel.channelId, source.videoId, null, key)).rejects.toThrow(/trackKey/);
    await expect(documentIdentity(key, source.videoId, null)).rejects.toThrow(/identity/);
    await expect(documentIdentity(source.channel.channelId, key, null)).rejects.toThrow(/identity/);
  });

  it('rejects malformed UTF-8, incomplete tracks and identity mismatches before export', async () => {
    await expect(validateMarkdown(Uint8Array.of(0xc0, 0x80), path)).rejects.toThrow(/UTF-8/);
    const { source, selected } = example();
    await expect(renderMarkdown(source, { ...selected, complete: false })).rejects.toThrow(/complete/);
    await expect(renderMarkdown(source, { ...selected, videoId: 'EXAMPLE0002' })).rejects.toThrow(/match/);
    await expect(renderMarkdown(source, { ...selected, cues: [] })).rejects.toThrow(/empty/);
  });

  it.each([
    ['BOM', '\ufeff' + original], ['CRLF', original.replaceAll('\n', '\r\n')],
    ['missing LF', original.trimEnd()], ['extra LF', original + '\n'],
    ['broken YAML', original.replace('channel:', 'channel: [')],
    ['alias', original.replace('title: ', 'title: &name ').replace('name: "Finance Exemple"', 'name: *name')],
    ['duplicate key', original.replace('channel:', 'channel:\n  name: "duplicate"')],
    ['unknown key', original.replace('channel:', 'rights: true\nchannel:')],
    ['schema version', original.replace('1.0.0', '1.0.1')],
    ['missing nullable field', original.replace('duration_seconds: 5\n', '')],
    ['unquoted string', original.replace('"fr"', 'fr')],
    ['string count', original.replace('count: 3', 'count: "3"')],
    ['bad boolean', original.replace('translated: false', 'translated: 0')],
    ['incomplete', original.replace('complete: true', 'complete: false')],
    ['invalid publication date', original.replace('2026-09-15', '2026-02-31')],
    ['invalid extraction', original.replace('14:00:00Z', '24:00:00Z')],
    ['document ID', original.replace('youtube:EXAMPLE0001', 'youtube:EXAMPLE0002')],
    ['watch URL', original.replace('watch?v=EXAMPLE0001', 'watch?v=EXAMPLE0002')],
    ['channel URL', original.replace('channel/UC_', 'channel/UCA')],
    ['incorrect H1', original.replace('# Comprendre', '# Changed')],
    ['unexpected section', original.replace('Une introduction', '## Extra\n\nUne introduction')],
    ['second transcript', original + '\n## Transcript\n\n(0:04) Extra\n'],
    ['blank cue', original.replace('(0:01)', '\n(0:01)')],
    ['missing hard break', original.replace('\\\n', '\n')],
    ['extra hard break', original.trimEnd() + '\\\n'],
    ['malformed timestamp', original.replace('(0:00)', '(00:00)')],
    ['incorrect format', original.replace('M:SS', 'H:MM:SS')],
    ['offset regression', original.replace('(0:03)', '(0:00)')],
    ['offset overflow', original.replace('(0:03)', '(0:06)')],
    ['incorrect count', original.replace('segment_count: 3', 'segment_count: 4')],
    ['empty transcript', original.split('(0:00)')[0] + '\n'],
    ['changed metadata', original.replace('Une introduction', 'Introduction')],
    ['changed cue', original.replace('Français', 'gens')],
    ...['metadata', 'transcript', 'content'].map(key =>
      [key + ' digest', original.replace(new RegExp(key + '_hash: "sha256:.{64}'), key + '_hash: "sha256:' + '0'.repeat(64))]),
  ])('rejects %s', async (_, document) => {
    expect(document).not.toEqual(original);
    await expect(validateMarkdown(encode(document), path)).rejects.toBeInstanceOf(ValidationError);
  });
});
