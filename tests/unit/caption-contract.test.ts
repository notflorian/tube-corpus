import { describe, expect, it } from 'vitest';
import {
  type CaptionCandidate, captionQualityFlags, normalizeCaptionCues, selectCaptionTrack,
} from '../../src/providers/caption-contract';

const candidates: CaptionCandidate[] = [
  { trackKey: 'z', language: 'fr-CA', captionType: 'manual', translated: false },
  { trackKey: 'b', language: 'fr-FR', captionType: 'asr', translated: false },
  { trackKey: 'a', language: 'fr-BE', captionType: 'manual', translated: false },
  { trackKey: 'c', language: 'de', captionType: 'unknown', translated: false },
];

describe('deterministic caption selection', () => {
  it.each([candidates, [...candidates].reverse()].map(tracks => ({ tracks })))('ranks exact and primary matches before original language', ({ tracks }) => {
    expect(selectCaptionTrack(tracks, 'de', { requestedLanguage: 'fr-FR' })).toMatchObject({
      candidate: { trackKey: 'b' }, selection: { actualLanguage: 'fr-FR', match: 'exact', fallback: false },
    });
    expect(selectCaptionTrack(tracks, 'de', { requestedLanguage: 'fr' })).toMatchObject({
      candidate: { trackKey: 'a' }, selection: { actualLanguage: 'fr-BE', match: 'primary', fallback: true },
    });
  });

  it('prefers the original language, then ordered preferences, then an original track', () => {
    expect(selectCaptionTrack(candidates, 'de', {})).toMatchObject({ candidate: { trackKey: 'c' }, selection: { reason: 'original_language' } });
    expect(selectCaptionTrack(candidates, null, {})).toMatchObject({ candidate: { trackKey: 'a' }, selection: { reason: 'preference' } });
    expect(selectCaptionTrack(candidates, 'und', { preferredLanguages: ['de', 'fr'] })).toMatchObject({ candidate: { trackKey: 'c' } });
    const translated = { ...candidates[0], translated: true };
    const unknown = { ...candidates[3], language: 'und' };
    expect(selectCaptionTrack([translated, unknown], 'und', { preferredLanguages: [] })).toMatchObject({
      candidate: unknown, selection: { reason: 'original_track', actualLanguage: 'und' },
    });
    expect(selectCaptionTrack([translated], null, { preferredLanguages: [] })).toEqual({ status: 'language_unavailable' });
  });

  it('prefers manual regional variants over automatic exact tags outside an explicit request', () => {
    const asr = { trackKey: 'a', language: 'en', captionType: 'asr', translated: false } as const;
    const manual = { trackKey: 'b', language: 'en-US', captionType: 'manual', translated: false } as const;
    const exactManual = { ...manual, trackKey: 'c', language: 'en' };
    for (const tracks of [[asr, manual], [manual, asr]]) {
      expect(selectCaptionTrack(tracks, 'en', {})).toMatchObject({
        candidate: manual, selection: { reason: 'original_language', match: 'primary', actualLanguage: 'en-US' },
      });
      expect(selectCaptionTrack(tracks, null, { preferredLanguages: ['en'] })).toMatchObject({
        candidate: manual, selection: { reason: 'preference', match: 'primary' },
      });
      expect(selectCaptionTrack(tracks, null, { requestedLanguage: 'en' })).toMatchObject({
        candidate: asr, selection: { reason: 'requested', match: 'exact' },
      });
    }
    expect(selectCaptionTrack([manual, exactManual, asr], 'en', {})).toMatchObject({
      candidate: exactManual, selection: { match: 'exact' },
    });
  });

  it('ranks untranslated tracks first and never reports a translation as the original language', () => {
    const translated = { trackKey: 'a', language: 'fr', captionType: 'manual', translated: true } as const;
    const original = { trackKey: 'b', language: 'fr', captionType: 'asr', translated: false } as const;
    for (const tracks of [[translated, original], [original, translated]]) {
      expect(selectCaptionTrack(tracks, 'fr', {})).toMatchObject({ candidate: original, selection: { reason: 'original_language' } });
      expect(selectCaptionTrack(tracks, null, { requestedLanguage: 'fr' })).toMatchObject({ candidate: original });
    }
    expect(selectCaptionTrack([translated], 'fr', {})).toMatchObject({ candidate: translated, selection: { reason: 'preference' } });
  });

  it('requires opt-in to select a different primary language after an explicit request', () => {
    expect(selectCaptionTrack(candidates, 'de', { requestedLanguage: 'sv' })).toEqual({ status: 'language_unavailable' });
    expect(selectCaptionTrack(candidates, 'de', { requestedLanguage: 'sv', allowFallback: true })).toMatchObject({
      selection: { requestedLanguage: 'sv', actualLanguage: 'de', reason: 'original_language', fallback: true },
    });
  });

  it('flags unknown metadata and explicit language fallback for persisted tracks', () => {
    const candidate: CaptionCandidate = { ...candidates[0], language: 'und', captionType: 'unknown' };
    const selected = selectCaptionTrack([candidate], null, { requestedLanguage: 'en', allowFallback: true });
    if (selected.status !== 'selected') throw new Error('Expected the original track');
    expect(captionQualityFlags(candidate, selected.selection)).toEqual([
      'unknown_language', 'unknown_caption_type', 'language_fallback',
    ]);
    const known = selectCaptionTrack(candidates, 'fr-CA', {});
    if (known.status !== 'selected') throw new Error('Expected the original language');
    expect(captionQualityFlags(known.candidate, known.selection)).toEqual([]);
  });

  it('detects absent captions, duplicate identities and invalid language inputs', () => {
    expect(selectCaptionTrack([], null, {})).toEqual({ status: 'no_captions' });
    expect(selectCaptionTrack([candidates[0], candidates[0]], null, {})).toEqual({ status: 'identity_mismatch' });
    expect(selectCaptionTrack(candidates, null, { requestedLanguage: 'French' })).toEqual({ status: 'malformed' });
  });
});

describe('acquired cue normalization', () => {
  const cue = { startMs: 3723456, endMs: null, text: ' Alice:\n Cafe\u0301\u0085 &amp;amp; &#49;,&nbsp; &eacute;! ' };

  it('decodes an encoded source once before NFC, whitespace folding and trimming', () => {
    expect(normalizeCaptionCues([cue], 'html')).toEqual([{ ...cue, text: 'Alice: Café &amp; 1, é!' }]);
    expect(normalizeCaptionCues([cue], 'plain')).toEqual([{ ...cue, text: 'Alice: Café &amp;amp; &#49;,&nbsp; &eacute;!' }]);
  });

  it('retains precision, overlap, equal timestamps and repeated cues', () => {
    const first = { text: 'echo', startMs: 123, endMs: 1500 };
    const raw = [first, first, { ...first, startMs: 456, endMs: null }];
    expect(normalizeCaptionCues(raw, 'plain')).toEqual(raw);
  });

  it.each([
    [], [ { ...cue, text: '&nbsp;' } ], [ { ...cue, startMs: -1 } ],
    [ { ...cue, endMs: 100 } ], [ { ...cue, startMs: 1.5 } ], [ { ...cue, startMs: Infinity } ],
    [ { ...cue, startMs: Number.MAX_SAFE_INTEGER + 1 } ], [cue, { ...cue, startMs: 0 }],
  ].map(cues => ({ cues })))('rejects invalid raw or normalized cues', ({ cues }) => {
    expect(() => normalizeCaptionCues(cues, 'html')).toThrow();
  });
});
