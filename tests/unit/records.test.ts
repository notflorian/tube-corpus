import { describe, expect, it } from 'vitest';
import { parseCues } from '../../src/domain/cue';
import {
  canTransitionJob,
  canTransitionJobItem,
  jobItemTransitions,
  parseJobOptions,
  parseOperationalError,
  sanitizeErrorDetail,
  type JobItemStatus,
} from '../../src/domain/jobs';
import { isLanguageTag } from '../../src/domain/language';
import { parseTranscriptTrack, parseVideo } from '../../src/domain/records';
import { ValidationError } from '../../src/domain/validation';
import { track, video } from '../fixtures/records';

const videoId = 'EXAMPLE0001';

describe('cue validation', () => {
  it('keeps millisecond offsets, null ends, order, repetitions and text verbatim', () => {
    const cues = track(videoId).cues;
    expect(parseCues(cues)).toEqual(cues);
  });

  it('accepts equal start offsets but drops fields outside the contract', () => {
    const parsed = parseCues([
      { text: 'a', startMs: 10, endMs: null, signedUrl: 'https://example.invalid/?sig=1' },
      { text: 'b', startMs: 10, endMs: 10 },
    ]);
    expect(parsed).toEqual([{ text: 'a', startMs: 10, endMs: null }, { text: 'b', startMs: 10, endMs: 10 }]);
  });

  it.each([
    [[], 'cues must not be empty'],
    [[{ text: 'a', startMs: -1, endMs: null }], 'cues[0].startMs'],
    [[{ text: 'a', startMs: 1.5, endMs: null }], 'cues[0].startMs'],
    [[{ text: 'a', startMs: Number.MAX_SAFE_INTEGER + 1, endMs: null }], 'cues[0].startMs'],
    [[{ text: 'a', startMs: '5', endMs: null }], 'cues[0].startMs'],
    [[{ text: 'a', startMs: 5, endMs: 4 }], 'cues[0].endMs'],
    [[{ text: 'a', startMs: 5, endMs: NaN }], 'cues[0].endMs'],
    [[{ text: 'a', startMs: 5 }], 'cues[0].endMs'],
    [[{ text: ' ', startMs: 5, endMs: null }], 'cues[0].text'],
    [[{ text: 'a', startMs: 5, endMs: null }, { text: 'b', startMs: 4, endMs: null }], 'cues[1].startMs'],
  ])('rejects malformed cues %#', (cues, field) => {
    expect(() => parseCues(cues)).toThrow(field);
  });
});

describe('language tags', () => {
  it.each(['und', 'fr', 'fr-CA', 'zh-Hant-TW'])('accepts %s', (tag) => expect(isLanguageTag(tag)).toBe(true));
  it.each(['', 'fr-ca', 'English', 'zz', 'und-x', 42])('rejects %s', (tag) => expect(isLanguageTag(tag)).toBe(false));
});

describe('video records', () => {
  it('keeps unknown metadata explicitly unknown', () => {
    const unknown = video(videoId, {
      metadata: {
        title: 'Title',
        description: { status: 'unavailable' },
        publishedAt: null,
        durationMs: null,
        language: 'und',
        chapters: null,
        authors: [],
        speakers: [],
      },
    });
    expect(parseVideo(unknown)).toEqual(unknown);
  });

  it('distinguishes an empty description from an unavailable one', () => {
    const empty = video(videoId);
    empty.metadata!.description = { status: 'available', text: '' };
    expect(parseVideo(empty).metadata!.description).toEqual({ status: 'available', text: '' });
  });

  it('accepts an unavailable entry without fabricated metadata', () => {
    expect(parseVideo(video(videoId, { availability: 'unavailable', metadata: null })).metadata).toBeNull();
  });

  it.each(['chapters', 'authors', 'speakers'] as const)('rejects a missing %s entry', (field) => {
    const invalid = video(videoId);
    invalid.metadata![field] = new Array<never>(1);

    expect(() => parseVideo(invalid)).toThrow(`video.metadata.${field}[0]`);
  });

  it.each([
    [{ videoId: 'short' }, 'video.videoId'],
    [{ url: 'https://youtu.be/EXAMPLE0001' }, 'video.url'],
    [{ metadata: null }, 'video.metadata'],
    [{ availability: 'gone' }, 'video.availability'],
    [{ channel: { channelId: 'UC_EXAMPLE', name: 'x', handle: null, url: 'x' } }, 'video.channel.channelId'],
  ])('rejects invalid identities and malformed records %#', (overrides, field) => {
    expect(() => parseVideo(video(videoId, overrides as never))).toThrow(field);
  });

  it.each([
    [{ value: '2026-02-30', precision: 'date' }],
    [{ value: '2026-09-15T10:00:00+02:00', precision: 'timestamp' }],
    [{ value: '2026-09-15', precision: 'timestamp' }],
  ])('rejects publication dates that do not match their precision %#', (publishedAt) => {
    const invalid = video(videoId);
    invalid.metadata!.publishedAt = publishedAt as never;
    expect(() => parseVideo(invalid)).toThrow('video.metadata.publishedAt');
  });
});

describe('transcript tracks', () => {
  it('rejects a complete transcript with a missing cue', () => {
    const candidate = track(videoId);
    delete candidate.cues[1];

    expect(() => parseTranscriptTrack(candidate)).toThrow('track.cues[1]');
  });

  it('accepts UTC timestamps with sub-millisecond fractions but not numeric offsets', () => {
    expect(parseTranscriptTrack(track(videoId, { extractedAt: '2026-12-10T14:00:00.123456Z' })).extractedAt).toBe('2026-12-10T14:00:00.123456Z');
    expect(() => parseTranscriptTrack(track(videoId, { extractedAt: '2026-12-10T15:00:00+01:00' }))).toThrow('track.extractedAt');
  });

  it('accepts an undetermined caption language and unknown caption type', () => {
    const parsed = parseTranscriptTrack(track(videoId, { language: 'und', originalLanguage: null, captionType: 'unknown' }));
    expect(parsed).toMatchObject({ language: 'und', originalLanguage: null, captionType: 'unknown' });
  });

  it.each([
    [{ trackKey: '' }, 'track.trackKey'],
    [{ language: 'French' }, 'track.language'],
    [{ captionType: 'auto' }, 'track.captionType'],
    [{ extractedAt: '2026-12-10 14:00' }, 'track.extractedAt'],
    [{ hashes: { content: 'sha256:placeholder', transcript: null, metadata: null } }, 'track.hashes.content'],
    [{ qualityFlags: ['dup', 'dup'] }, 'track.qualityFlags'],
  ])('rejects malformed tracks %#', (overrides, field) => {
    expect(() => parseTranscriptTrack(track(videoId, overrides as never))).toThrow(field);
  });

  it('reports the field without echoing the rejected value', () => {
    const secret = 'https://example.invalid/timedtext?signature=secret';
    try {
      parseTranscriptTrack(track(videoId, { language: secret }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).not.toContain('secret');
    }
  });
});

describe('job options', () => {
  it('rejects a missing preferred language', () => {
    const preferredLanguages = new Array<string>(1);

    expect(() => parseJobOptions({ preferredLanguages, refreshCompleted: false })).toThrow('options.preferredLanguages');
  });
});

describe('job state rules', () => {
  it('keeps finished and cancelled jobs terminal', () => {
    expect(canTransitionJob('running', 'auth_required')).toBe(true);
    expect(canTransitionJob('auth_required', 'running')).toBe(true);
    expect(canTransitionJob('finished', 'running')).toBe(false);
    expect(canTransitionJob('cancelled', 'paused')).toBe(false);
    expect(canTransitionJob('paused', 'finished')).toBe(false);
  });

  it('only completes running items and only requeues settled items', () => {
    const statuses = Object.keys(jobItemTransitions) as JobItemStatus[];
    for (const from of statuses) {
      expect(canTransitionJobItem(from, 'completed')).toBe(from === 'running');
    }
    expect(canTransitionJobItem('pending', 'failed')).toBe(false);
    expect(canTransitionJobItem('completed', 'running')).toBe(false);
    expect(canTransitionJobItem('failed', 'pending')).toBe(true);
    expect(canTransitionJobItem('retryable_error', 'running')).toBe(true);
  });

  it.each([
    '{"access_token": "ya29.synthetic-value"}',
    'SAPISID=abc123; __Secure-3PSID=xyz789; LOGIN_INFO=AFmmF2s',
    'SAPISIDHASH 1700000000_0123456789abcdef',
    'GET //www.youtube.com/api/timedtext?v=x&pot=value',
    'GET www.youtube.com/api/timedtext',
    'api_key%3Dsynthetic-value',
    'x-goog-api-key: AIzaSyntheticSyntheticSyntheticSynth',
    'AIzaSyntheticSyntheticSyntheticSynth0',
    'signature: "quoted value"',
  ])('removes credentials and URLs from %s', (detail) => {
    const sanitized = sanitizeErrorDetail(`failed ${detail} end`);
    expect(sanitized).toMatch(/^failed /);
    for (const leaked of ['synthetic-value', 'abc123', 'xyz789', 'AFmmF2s', '0123456789abcdef', 'youtube.com', 'Synthetic', 'quoted value']) {
      expect(sanitized).not.toContain(leaked);
    }
  });

  it('redacts secrets separated from their label by a space and truncates by code point', () => {
    expect(sanitizeErrorDetail('invalid token ya29.short and password hunter2 and key AIzaShort'))
      .toBe('invalid token [redacted] and password [redacted] and key [redacted]');
    const truncated = sanitizeErrorDetail(`${'ab '.repeat(98)}ab\u{1F600} tail`);
    expect(Array.from(truncated)).toHaveLength(300);
    expect(truncated).toMatch(/\u{1F600}\.\.\.$/u);
  });

  it('sanitizes operational error details', () => {
    const detail = sanitizeErrorDetail(
      'Fetch https://www.youtube.com/api/timedtext?v=x&signature=abc failed\nAuthorization: Bearer synthetic-credential token=xyz',
    );
    expect(detail).toBe('Fetch [url] failed Authorization: [redacted]');
    expect(sanitizeErrorDetail('HTTP 401 Bearer abc access_token=xyz api-key: k1 cookie: SID=1; HSID=2'))
      .toBe('HTTP 401 Bearer [redacted] access_token=[redacted] api-key=[redacted] cookie: [redacted]');
    expect(sanitizeErrorDetail('word '.repeat(200))).toHaveLength(300);
    expect(parseOperationalError({ code: 'rate_limited', detail: '   ' })).toEqual({ code: 'rate_limited', detail: null });
    expect(() => parseOperationalError({ code: 'Rate Limited', detail: null })).toThrow('error.code');
  });
});
