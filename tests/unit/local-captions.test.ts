import { describe, expect, it } from 'vitest';
import type { CaptionVideo } from '../../src/providers/caption-contract';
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
function acquire(file: LocalCaptionFile, signal = new AbortController().signal, target: CaptionVideo = video) {
  return new LocalCaptionProvider(file, () => new Date('2026-01-01T00:00:00Z')).acquire(target, {}, signal);
}
const timed = (count: number, format: 'srt' | 'vtt') => Array.from({ length: count }, (_, index) => {
  const at = (ms: number) => '00:00:' + String(Math.floor(ms / 1000)).padStart(2, '0') + (format === 'srt' ? ',' : '.')
    + String(ms % 1000).padStart(3, '0');
  return (format === 'srt' ? index + 1 + '\n' : '') + at(index) + ' --> ' + at(index + 1) + '\nCue ' + index;
}).join('\n\n');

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

  describe.each(['srt', 'vtt'] as const)('whitespace-only %s blocks', format => {
    const first = format === 'srt' ? '1\n00:00:01,000 --> 00:00:02,000\nFirst\n line.' : 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst\n line.';
    const second = format === 'srt' ? '2\n00:00:03,000 --> 00:00:04,000\nSecond.' : '00:00:03.000 --> 00:00:04.000\nSecond.';
    const layouts = [
      ['between cues', (filler: string) => first + '\n\n' + filler + '\n\n' + second],
      ['at the end', (filler: string) => first + '\n\n' + second + '\n\n' + filler],
      ['at the end before a line feed', (filler: string) => first + '\n\n' + second + '\n\n' + filler + '\n'],
    ] as const;

    it.each(layouts)('are ignored %s while multiline dialogue is kept', async (_case, layout) => {
      for (const filler of [' ', ' \t ', ' ', ' \n\t']) {
        expect(await acquire({ format, metadata, text: layout(filler) }), JSON.stringify(filler)).toMatchObject({
          status: 'success', track: { cues: [{ startMs: 1000, endMs: 2000, text: 'First line.' }, { startMs: 3000, endMs: 4000, text: 'Second.' }] },
        });
      }
    });

    it.each(layouts)('do not excuse untimed text %s', async (_case, layout) => {
      for (const filler of ['Stray', ' Stray ', ' \nStray']) {
        expect(await acquire({ format, metadata, text: layout(filler) }), JSON.stringify(filler)).toEqual({ status: 'malformed' });
      }
    });
  });

  it.each(['\n2\n', '\n'])('rejects a merged SRT cue with malformed timing after %j', async separator => {
    for (const timing of ['00:02,000 --> 00:03,000', '00.00.02,000 --> 00.00.03,000', '00:00:xx,000-->00:00:03,000',
      '00:xx,000 --> 00:03,000', 'xx:00:02,000 --> 00:00:03,000', '3:15 --> 3:20',
      '00:00:02,000 --> 00:00:03,000 X1:0 X2:40 Y1:20 Y2:50', '-00:00:02,000 --> 00:00:03,000',
      '00:00:-02,000 --> 00:00:03,000', '00:00:02,000 --> 00:+00:03,000', '3:15\u00a0-->\u00a03:20',
      '00:00:02,000 --> 00:00:03,000 X1:+10 X2:-40 Y1:20 Y2:50']) {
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

  it('reads a WebVTT cue whose identifier starts with NOTE next to a genuine comment block', async () => {
    const text = 'WEBVTT\n\nNOTE cue-1\n00:00:01.000 --> 00:00:02.000\nFirst.\n\nNOTE a comment\nwithout timing\n\n'
      + 'cue-2\n00:00:03.000 --> 00:00:04.500\nSecond.';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'First.' }, { startMs: 3000, endMs: 4500, text: 'Second.' }],
    } });
  });

  it('accepts descriptive WebVTT headers, cue settings and styling tags without changing text or timing', async () => {
    const text = 'WEBVTT\nKind: captions\nLanguage: FR\n\n00:00:01.000 --> 00:00:02.500 align:start position:0%\n'
      + '<v Alice><i>Bon</i><00:00:01.500><c.colorE5E5E5> jour</c> &amp;amp; <b>salut</b></v>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ track: {
      cues: [{ startMs: 1000, endMs: 2500, text: 'Alice: Bon jour &amp; salut' }],
    } });
  });

  it.each([
    'vertical:rl line:-1,end position:100%,line-left size:33.5% align:right',
    'vertical:lr\tline:0 position:0.5%,center region:fr\u00e9d:1 align:left',
    'line:100.000%,start position:50%,line-right size:0% align:center region:a',
    'line:12,center align:end',
    'line:00100.000% position:100.000% size:0100.000%',
  ])('keeps text and timing for the legal WebVTT cue settings %j', async settings => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000 ' + settings + ' \t\nBonjour';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Bonjour' }],
    } });
  });

  it.each([
    ['line:00:02.000-->00:03.000', 'malformed'],
    ['align:start --> 00:03.000', 'malformed'],
    ['region:a-->b', 'malformed'],
    ['align:startBonjour', 'ambiguous'],
    ['align:start align:end', 'ambiguous'],
    ['line:1 line:1', 'ambiguous'],
    ['vertical:ltr', 'ambiguous'],
    ['line:1.5', 'ambiguous'],
    ['line:+1', 'ambiguous'],
    ['line:-1%', 'ambiguous'],
    ['line:50%,left', 'ambiguous'],
    ['position:50', 'ambiguous'],
    ['position:-1%', 'ambiguous'],
    ['position:50%,start', 'ambiguous'],
    ['size:100.5%', 'ambiguous'],
    ...['size', 'line', 'position'].flatMap(name => ['100.000000000000001%', '000100.000000000000001%']
      .map((value): [string, string] => [name + ':' + value, 'ambiguous'])),
    ['size:.5%', 'ambiguous'],
    ['size:5.%', 'ambiguous'],
    ['align:middle', 'ambiguous'],
    ['region:', 'ambiguous'],
    ['region:a\fb', 'ambiguous'],
    ['ALIGN:start', 'ambiguous'],
    [':start', 'ambiguous'],
    ['__proto__:x', 'ambiguous'],
  ])('rejects the invalid WebVTT cue settings %j as %s', async (settings, status) => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000 ' + settings + '\nCafé';
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status });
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

  it.each(['narrator', 'narration fr'])('keeps a WebVTT voice span classed %j that omits its end tag', async name => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v.' + name + ' Alice><b>Bonjour</b>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it('decodes WebVTT character references without a trailing semicolon by the HTML rules', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Z&#233>caf&#233 &amp &amp;amp;</v>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Zé: café & &amp;' }],
    } });
  });

  it.each([
    ['<i>Café</i> glac&#233', 'Café glacé'],
    ['<b>a</b><i>b</i>&ampz', 'ab&z'],
  ])('decodes every WebVTT text token of %j by the same HTML rules', async (payload, decoded) => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: decoded }],
    } });
  });

  it.each(['REGION', 'STYLE'])('reads a WebVTT cue identified %s', async identifier => {
    const text = 'WEBVTT\n\n' + identifier + '\n00:00:01.250 --> 00:00:02.750\nBonjour.';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1250, endMs: 2750, text: 'Bonjour.' }],
    } });
  });

  it('ignores whitespace after a closed WebVTT voice span', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Alice>Bonjour</v> \t';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it.each(['&nbsp;', '&#32;', ' &nbsp;\t'])('ignores encoded whitespace %j after a closed WebVTT voice span', async trailing => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Alice>Bonjour</v>' + trailing;
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it.each([' ', '\t', '&nbsp;', '&#32;', '\u0085', ' &nbsp;\t&#32;'])('ignores whitespace %j before a closed WebVTT voice span', async leading => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + leading + '<v Alice>Bonjour</v>';
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it.each(['Bob <v Alice>Bonjour</v>', '&amp;nbsp;<v Alice>Bonjour</v>', ' <v Alice>Bonjour</v> <v Bob>Salut</v>'])(
    'rejects meaningful text around a WebVTT voice span in %j', async payload => {
      const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
      expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
    });

  it.each([' <v Alice>Bonjour', ' <i><v Alice>Bonjour</i></v>'])('rejects an unclosed or misnested voice span after whitespace in %j', async payload => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'malformed' });
  });

  it.each([' Bob', '&nbsp;Bob', '&amp;nbsp;'])('rejects meaningful text %j after a closed WebVTT voice span', async trailing => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Alice>Bonjour</v>' + trailing;
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
  });

  it.each([
    ['a NEL-only voice name', '<v \u0085>Paroles'],
    ['a voice name of mixed whitespace', '<v \u0085  >Paroles</v>'],
    ['a NEL-only voice body', '<v Alice>\u0085'],
    ['a NEL-only closed voice body', '<v Alice>\u0085</v>'],
  ])('rejects a WebVTT cue with %s', async (_case, payload) => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
  });

  it.each([
    ['NEL after a closed voice span', '<v Alice>Bonjour</v>\u0085'],
    ['mixed whitespace after a closed voice span', '<v Alice>Bonjour</v> \u0085&nbsp;\t'],
    ['NEL around a voice name', '<v Alice\u0085>\u0085Bonjour\u0085</v>'],
  ])('ignores %s', async (_case, payload) => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: 'Alice: Bonjour' }],
    } });
  });

  it.each([
    ['<v &amp;#32;>Bonjour', '&#32;: Bonjour'],
    ['<v Alice>&amp;#133;', 'Alice: &#133;'],
  ])('decodes the voice name and body of %j once before checking whitespace', async (payload, decoded) => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload;
    expect(await acquire({ format: 'vtt', metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 1000, endMs: 2000, text: decoded }],
    } });
  });

  it('rejects meaningful text after a closed WebVTT voice span', async () => {
    const text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Alice>Bonjour</v> Bob';
    expect(await acquire({ format: 'vtt', metadata, text })).toEqual({ status: 'ambiguous' });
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

  it.each([
    ['de', 'en', null], ['en-GB', 'en-US', null], ['en', 'en-US', 'en-US'], ['en-US', 'en', 'en-US'], ['und', 'en', 'en'],
  ])('reconciles the declared original language %s with the catalog language %s', async (originalLanguage, language, kept) => {
    expect(await acquire(fileJson({ originalLanguage }), undefined, { ...video, metadata: { language } }))
      .toMatchObject(kept ? { status: 'success', track: { originalLanguage: kept } } : { status: 'ambiguous' });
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
    ['vtt', 'WEBVTT\n\nNOTE private\nline\n00:00.100 --> 00:01.000\na', 'malformed'],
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

  describe('known video duration', () => {
    const short = { ...video, metadata: { language: 'fr', durationMs: 5250 } };
    const files: [string, LocalCaptionFile, LocalCaptionFile][] = [
      ['json', fileJson({ cues: [{ startMs: 5000, endMs: 5250, text: 'a' }] }), fileJson({ cues: [{ startMs: 5000, endMs: 5251, text: 'a' }] })],
      ['srt', { format: 'srt', metadata, text: '1\n00:00:05,000 --> 00:00:05,250\na' },
        { format: 'srt', metadata, text: '1\n00:00:05,251 --> 00:00:05,300\na' }],
      ['vtt', { format: 'vtt', metadata, text: 'WEBVTT\n\n00:05.000 --> 00:05.250\na' },
        { format: 'vtt', metadata, text: 'WEBVTT\n\n00:05.000 --> 00:05.251\na' }],
    ];

    it.each(files)('accepts %s offsets ending exactly at the duration and rejects one beyond it', async (_format, within, beyond) => {
      expect(await acquire(within, undefined, short)).toMatchObject({ status: 'success', track: { cues: [{ startMs: 5000, endMs: 5250 }] } });
      expect(await acquire(beyond, undefined, short)).toEqual({ status: 'malformed' });
    });

    it('rejects a known start beyond the duration even when the end is unknown', async () => {
      expect(await acquire(fileJson(), undefined, short)).toEqual({ status: 'malformed' });
      expect(await acquire(fileJson(), undefined, { ...video, metadata: { language: 'fr', durationMs: 3_723_456 } }))
        .toMatchObject({ status: 'success', track: { cues: [{ startMs: 3723456, endMs: null }] } });
    });

    it.each([
      ['json', fileJson({ videoId: 'SYNTH000001', cues: [{ startMs: 500, endMs: 1500, text: 'a' }] })],
      ['srt', { format: 'srt', metadata: { ...metadata, videoId: 'SYNTH000001' }, text: '1\n00:00:00,500 --> 00:00:01,500\na' }],
      ['vtt', { format: 'vtt', metadata: { ...metadata, videoId: 'SYNTH000001' }, text: 'WEBVTT\n\n00:00.500 --> 00:01.500\na' }],
    ] as const)('bounds %s offsets by the duration known when the import started', async (_format, file) => {
      const changing = { videoId: 'SYNTH000001', metadata: { language: 'fr', durationMs: 1000 } };
      const pending = acquire(file, undefined, changing);
      Object.assign(changing, { videoId: 'SYNTH000002', metadata: { language: 'fr', durationMs: 3000 } });
      expect(await pending).toEqual({ status: 'malformed' });
    });

    it('applies no bound when the duration is unknown', async () => {
      for (const target of [video, { ...video, metadata: null }, { ...video, metadata: { language: 'fr', durationMs: null } }]) {
        expect(await acquire(fileJson(), undefined, target)).toMatchObject({ status: 'success' });
      }
    });
  });

  it.each(['srt', 'vtt'] as const)('parses %s cues separated and followed by long runs of blank lines', async format => {
    const gap = '\n'.repeat(40_000);
    const text = (format === 'vtt' ? 'WEBVTT' + gap : '') + timed(2, format).replace('\n\n', gap) + gap;
    expect(await acquire({ format, metadata, text })).toMatchObject({ status: 'success', track: {
      cues: [{ startMs: 0, endMs: 1, text: 'Cue 0' }, { startMs: 1, endMs: 2, text: 'Cue 1' }],
    } });
  });

  it.each([
    ['json', { format: 'json', text: JSON.stringify({ ...metadata,
      cues: Array.from({ length: 2500 }, (_, index) => ({ startMs: index, endMs: null, text: 'Cue ' + index })) }) }],
    ['srt', { format: 'srt', metadata, text: timed(2500, 'srt') }],
    ['vtt', { format: 'vtt', metadata, text: 'WEBVTT\n\n' + timed(2500, 'vtt') }],
  ] as const)('stops a large %s import cancelled while it is processed', async (_format, file) => {
    expect(await acquire(file)).toMatchObject({ status: 'success', track: { cues: { length: 2500 } } });
    const controller = new AbortController();
    const pending = acquire(file, controller.signal);
    // A timer runs only when processing yields to the event loop, which it does between batches.
    setTimeout(() => controller.abort(), 0);
    expect(await pending).toEqual({ status: 'cancelled' });
  });

  it.each([
    ['a blank SRT file', { format: 'srt', metadata, text: '\n\n' }],
    ['a WebVTT file with only a note', { format: 'vtt', metadata, text: 'WEBVTT\n\nNOTE synthetic' }],
  ] as const)('reports %s as incomplete unless cancelled while it is parsed', async (_case, file) => {
    expect(await acquire(file)).toEqual({ status: 'incomplete' });
    const controller = new AbortController();
    const pending = acquire(file, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ status: 'cancelled' });
  });

  it('keeps the format and text the descriptor had when the import started', async () => {
    const file: LocalCaptionFile = { format: 'vtt', metadata, text: 'WEBVTT\n\n00:01.000 --> 00:02.000\nBonjour' };
    const pending = acquire(file);
    Object.assign(file, { format: 'srt', text: '1\n00:00:01,000 --> 00:00:02,000\nSalut' });
    expect(await pending).toMatchObject({ status: 'success', track: { extractor: { name: 'local-vtt' }, cues: [{ text: 'Bonjour' }] } });
  });

  it('honors cancellation before reading the file', async () => {
    expect(await acquire(fileJson(), AbortSignal.abort())).toEqual({ status: 'cancelled' });
  });
});
