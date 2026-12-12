import { describe, expect, it } from 'vitest';
import { LocalCaptionProvider, type LocalCaptionFile } from '../../src/providers/local-captions';
import { parseTranscriptTrack } from '../../src/domain/records';

const video = { videoId: 'abc123DEF45' };
const metadata = {
  ...video, trackKey: 'local.demo', language: 'fr', captionType: 'manual', translated: false, complete: true,
} as const;
const cues = [{ startMs: 3723456, endMs: null, text: 'Alice : Cafe\u0301\n  &amp; salut !' }];
const fileJson = (overrides: Record<string, unknown> = {}): LocalCaptionFile => ({
  format: 'json', text: JSON.stringify({ ...metadata, cues, ...overrides }),
});
function acquire(file: LocalCaptionFile, signal = new AbortController().signal) {
  return new LocalCaptionProvider(file, () => new Date('2026-01-01T00:00:00Z')).acquire(video, {}, signal);
}

describe('authorized local imports', () => {
  it('preserves JSON millisecond offsets, unknown ends, and plain text by default', async () => {
    const result = await acquire(fileJson({ captionType: 'unknown', language: 'und' }));
    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('Expected successful import');
    expect(parseTranscriptTrack(result.track)).toEqual(result.track);
    expect(result).toMatchObject({ evidence: 'authorized_import', track: {
      videoId: video.videoId, language: 'und', captionType: 'unknown', trackKey: 'local.demo',
      cues: [{ startMs: 3723456, endMs: null, text: 'Alice : Café &amp; salut !' }],
    } });
  });

  it('decodes explicitly encoded JSON exactly once', async () => {
    expect(await acquire(fileJson({ textEncoding: 'html', cues: [{ ...cues[0], text: '&amp;amp;' }] })))
      .toMatchObject({ track: { cues: [{ text: '&amp;' }] } });
  });

  it('keeps multiline SRT, overlaps, repetitions and starts in a single rendered second', async () => {
    const cue = '01:02:03,456 --> 01:02:05,000\r\nAlice : Cafe\u0301\r\n\t2 & 3 !';
    const result = await acquire({ format: 'srt', metadata, text: '\uFEFF1\r\n' + cue + '\r\n\r\n2\r\n' + cue + '\r\n\r\n3\r\n' + cue.replace(',456', ',789') });
    const first = { startMs: 3723456, endMs: 3725000, text: 'Alice : Café 2 & 3 !' };
    expect(result).toMatchObject({ track: { cues: [first, first, { ...first, startMs: 3723789 }] } });
  });

  it('keeps a literal arrow in plain SRT dialogue', async () => {
    const text = '1\n00:00:01,000 --> 00:00:02,000\nFollow A --> B.\n3:15 --> Break\nLa note « 01:02:03 --> 01:02:04 » est affichée.';
    expect(await acquire({ format: 'srt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Follow A --> B. 3:15 --> Break La note « 01:02:03 --> 01:02:04 » est affichée.' }],
    } });
  });

  it.each(['\n2\n', '\n'])('rejects a merged SRT cue with malformed timing after %j', async separator => {
    for (const timing of ['00:02,000 --> 00:03,000', '00.00.02,000 --> 00.00.03,000', '00:00:xx,000-->00:00:03,000',
      '00:xx,000 --> 00:03,000', 'xx:00:02,000 --> 00:00:03,000', '3:15 --> 3:20',
      '00:00:02,000 --> 00:00:03,000 X1:0 X2:40 Y1:20 Y2:50']) {
      const text = '1\n00:00:01,000 --> 00:00:02,000\nHello' + separator + timing + '\nWorld';
      expect(await acquire({ format: 'srt', metadata, text }), timing).toEqual({ status: 'malformed' });
    }
  });

  it.each([
    ['Chapitre\n2\nLa note « 00:00:02,000 --> 00:00:03,000 » est affichée.',
      'Chapitre 2 La note « 00:00:02,000 --> 00:00:03,000 » est affichée.'],
    ['La note «\n00:00:02,000 --> 00:00:03,000 » est affichée.', 'La note « 00:00:02,000 --> 00:00:03,000 » est affichée.'],
  ])('keeps a quoted SRT time range in %j', async (dialogue, normalized) => {
    const text = '1\n00:00:01,000 --> 00:00:02,000\n' + dialogue;
    expect(await acquire({ format: 'srt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ text: normalized }],
    } });
  });

  it.each(['00:00:02,000', '00:00:xx,000'])('rejects a merged SRT cue with unspaced timing starting at %s', async start => {
    const text = '1\n00:00:01,000 --> 00:00:02,000\nFirst.\n2\n' + start + '-->00:00:03,000\nSecond.';
    expect(await acquire({ format: 'srt', metadata, text })).toEqual({ status: 'malformed' });
  });

  it.each([
    ['outside the cue', '<00:00:03.000>'], ['decreasing', '<00:00:01.800>B <00:00:01.500>'],
  ])('rejects WebVTT inline timestamps %s', async (_case, inline) => {
    const text = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA ' + inline + 'C';
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'malformed' });
  });

  it('rejects a lone surrogate but keeps a valid surrogate pair', async () => {
    expect(await acquire({ format: 'json', text: JSON.stringify({ ...metadata, cues: [{ ...cues[0], text: 'A' }] })
      .replace('"A"', '"A\\uD800B"') })).toEqual({ status: 'malformed' });
    expect(await acquire(fileJson({ cues: [{ ...cues[0], text: 'A\u{1F600}B' }] })))
      .toMatchObject({ track: { cues: [{ text: 'A\u{1F600}B' }] } });
  });

  it('recognizes WebVTT annotations, structural notes, identifiers and encoded text', async () => {
    const text = '\uFEFFWEBVTT\r\n\r\nNOTE annotation\r\nsecond line\r\n\r\ncue one\r\n01:02:03.456 --> 01:02:04.007\r\n<v Alice>Cafe\u0301\r\n&amp;amp; salut</v>\r\n';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ track: {
      cues: [{ startMs: 3723456, endMs: 3724007, text: 'Alice: Café &amp; salut' }],
    } });
  });

  it('accepts descriptive WebVTT headers, cue settings and styling tags without changing text or timing', async () => {
    const text = 'WEBVTT\nKind: captions\nLanguage: FR\n\n00:00:01.000 --> 00:00:02.500 align:start position:0%\n'
      + '<v Alice><i>Bon</i><00:00:01.500><c.colorE5E5E5> jour</c> &amp;amp; <b>salut</b></v>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ track: {
      cues: [{ startMs: 1000, endMs: 2500, text: 'Alice: Bon jour &amp; salut' }],
    } });
  });

  it('keeps spoken WebVTT text after a whitespace-only line', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\nFirst line.\n \t\nNOTE this is spoken dialogue.';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'First line. NOTE this is spoken dialogue.' }],
    } });
  });

  it('decodes WebVTT entities without combining text across tags or decoding twice', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v A&amp;B>&<b>amp;</b> &lt;b&gt; &amp;amp;</v>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'A&B: &amp; <b> &amp;' }],
    } });
  });

  it('keeps a classed WebVTT voice span that omits its end tag', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v.narrator Alice><b>Bonjour</b>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it('rejects a WebVTT language header that conflicts with the import declaration', async () => {
    const text = 'WEBVTT\nLanguage: en\n\n00:01.000 --> 00:02.000\nHello.';
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
  });

  it('rejects a declared WebVTT chapter track', async () => {
    const text = 'WEBVTT\nKind: chapters\nLanguage: fr\n\n00:01.000 --> 00:02.000\nIntroduction';
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
  });

  it.each(['<i><v Alice>Bonjour</i></v>', '<v Alice><i>Bonjour'])('rejects malformed WebVTT span nesting in %s', async payload => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'malformed' });
  });

  it('decodes entity-encoded SRT once and refuses plain-declared WebVTT', async () => {
    const srt = { format: 'srt', text: '1\n00:00:01,000 --> 00:00:02,000\nA &amp;amp; B', metadata } as const;
    expect(await acquire({ ...srt, metadata: { ...metadata, textEncoding: 'html' } }))
      .toMatchObject({ track: { cues: [{ text: 'A &amp; B' }] } });
    expect(await acquire(srt)).toMatchObject({ track: { cues: [{ text: 'A &amp;amp; B' }] } });
    expect(await acquire({ format: 'vtt', text: 'WEBVTT\n\n00:01.000 --> 00:02.000\na', metadata: { ...metadata, textEncoding: 'plain' } }))
      .toEqual({ status: 'ambiguous' });
  });

  it.each([
    [{ videoId: 'abc123DEF46' }, 'identity_mismatch'],
    [{ trackKey: 'youtube:other' }, 'malformed'],
    [{ complete: false }, 'incomplete'],
    [{ complete: undefined }, 'ambiguous'],
    [{ cues: [] }, 'incomplete'],
    [{ language: '' }, 'malformed'],
    [{ captionType: undefined }, 'malformed'],
    [{ translated: null }, 'malformed'],
    [{ translation: 'invented' }, 'ambiguous'],
    [{ cues: [{ ...cues[0], stopMs: 50 }] }, 'ambiguous'],
    [{ cues: [{ ...cues[0], endMs: 100 }] }, 'malformed'],
    [{ cues: [{ ...cues[0], startMs: -1 }] }, 'malformed'],
    [{ cues: [{ ...cues[0], startMs: 0.1 }] }, 'malformed'],
    [{ cues: [{ ...cues[0], startMs: Number.MAX_SAFE_INTEGER + 1 }] }, 'malformed'],
    [{ cues: [cues[0], { ...cues[0], startMs: 0 }] }, 'malformed'],
  ] as const)('rejects invalid import %o', async (overrides, status) => {
    expect(await acquire(fileJson(overrides))).toEqual({ status });
  });

  it('rejects conflicting original language declarations', async () => {
    const file = fileJson({ originalLanguage: 'de' });
    expect(await new LocalCaptionProvider(file).acquire({ ...video, metadata: { language: 'en' } }, {}, AbortSignal.timeout(1000)))
      .toEqual({ status: 'ambiguous' });
  });

  it('checks independent track identity and never echoes conflicting data', async () => {
    expect(await acquire({ ...fileJson(), expectedTrackKey: 'private value' })).toEqual({ status: 'identity_mismatch' });
  });

  it('rejects duplicate JSON members including escaped spellings', async () => {
    const file = fileJson();
    expect(await acquire({ ...file, text: file.text.replace('"text":', '"t\\u0065xt":"private","text":') })).toEqual({ status: 'ambiguous' });
  });

  it.each([
    ['vtt', 'WEBVTT\n\n00:00.001 --> 00:01.000\n<v  >speech', 'ambiguous'],
    ['srt', '1\n00:00:00,001 --> 00:00:01,000\n<i', 'ambiguous'],
    ['vtt', 'WEBVTT\n\nSTYLE\n::cue {color:red}', 'ambiguous'],
    ['vtt', 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:90', 'ambiguous'],
    ['vtt', 'WEBVTT\n\nREGION\nid:a', 'ambiguous'],
    ['vtt', 'WEBVTT\n\n00:00.100 --> 00:01.000 align:center unknown\na', 'ambiguous'],
    ['vtt', 'WEBVTT\n\n00:00.100 --> 00:01.000 colour:red\na', 'ambiguous'],
    ['vtt', 'WEBVTT\n\n00:00.100 --> 00:01.000\n<lang en>a</lang>', 'ambiguous'],
    ['vtt', 'WEBVTT\nKind: captions\nNote: private\n\n00:00.100 --> 00:01.000\na', 'ambiguous'],
    ['srt', '1\n00:00:00,100 --> 00:00:01,000 align:center\na', 'ambiguous'],
    ['vtt', 'WEBVTT\n\nNOTE private\n00:00.100 --> 00:01.000\na', 'malformed'],
    ['vtt', 'WEBVTT\n\n00:60.000 --> 01:00.000\na', 'malformed'],
    ['vtt', 'WEBVTT\n\n00:01.000 --> 00:01.000\na', 'malformed'],
    ['vtt', 'WEBVTT\n\n00:00.001 --> 00:01.000\na\n00:01.123 --> 00:02.000\nb', 'malformed'],
    ['srt', '1\n00:00:00,01 --> 00:00:01,000\na', 'malformed'],
    ['srt', '1\n00:00:01,000 --> 00:00:02,000\na\n2\n00:00:02,000 --> 00:00:03,000\nb', 'malformed'],
    ['srt', '1\n00:00:03,100 --> 00:00:01,000\na', 'malformed'],
    ['srt', '1\n00:00:01,100 --> 00:00:02,000\n<i>formatted</i>', 'ambiguous'],
  ] as const)('rejects unsupported or malformed %s %s', async (format, text, status) => {
    expect(await acquire({ metadata, format, text })).toEqual({ status });
  });

  it('honors cancellation before reading the file', async () => {
    expect(await acquire(fileJson(), AbortSignal.abort())).toEqual({ status: 'cancelled' });
  });
});
