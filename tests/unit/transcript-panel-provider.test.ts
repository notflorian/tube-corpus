import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelOutcome, PanelReadRequest } from '../../src/content/panel-protocol';
import { parseTranscriptTrack } from '../../src/domain/records';
import type { CaptionResult, CaptionVideo, LanguagePolicy } from '../../src/providers/caption-contract';
import { PanelCollectionError, TranscriptPanelProvider, type PanelCollector } from '../../src/providers/transcript-panel';
import { transcriptPanelGate, type TranscriptPanelGate } from '../../src/providers/transcript-panel-gate';
import { openCorpusStore } from '../../src/storage/corpus-store';
import { channel, channelId, video as catalogVideo } from '../fixtures/records';

const videoId = 'EXAMPLE0001';
const enabledGate: TranscriptPanelGate = { live: 'enabled', authorization: 'synthetic-test', validation: 'synthetic-test' };
const read = (transcript: Partial<{ language: string | null; captionType: string; cues: unknown[] }> = {}): PanelOutcome => ({
  status: 'read',
  transcript: { syntheticTrackId: 'scripted-track', language: 'fr', captionType: 'unknown', cues: [{ startMs: 1000, text: 'Bonjour' }], ...transcript } as never,
});

/** Answers each request with a reply built from it, after an optional controllable delay. */
class ScriptedCollector implements PanelCollector {
  readonly requests: PanelReadRequest[] = [];
  readonly signals: AbortSignal[] = [];
  constructor(private readonly reply: (request: PanelReadRequest) => unknown | Promise<unknown>, readonly live = false) {}
  collect(request: PanelReadRequest, signal: AbortSignal): Promise<unknown> {
    this.requests.push(request);
    this.signals.push(signal);
    return Promise.resolve(this.reply(request));
  }
}

const respond = (outcome: PanelOutcome) => (request: PanelReadRequest) => ({
  type: 'transcript-panel.result', requestId: request.requestId, generation: request.generation, videoId: request.videoId, outcome,
});

let ids = 0;
function provider(collector: PanelCollector, gate: TranscriptPanelGate = transcriptPanelGate) {
  return new TranscriptPanelProvider(collector, {
    gate, timeoutMs: 10_000, now: () => new Date('2026-12-13T10:00:00Z'),
    requestId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
  });
}
const acquire = (collector: PanelCollector, target: CaptionVideo = { videoId }, policy: LanguagePolicy = {}, signal = new AbortController().signal) =>
  provider(collector).acquire(target, policy, signal);

afterEach(() => vi.useRealTimers());

describe('feasibility gate', () => {
  it('keeps the live collector disabled without contacting it', async () => {
    const collector = new ScriptedCollector(respond(read()), true);
    expect(transcriptPanelGate.live).toBe('disabled');
    expect(Object.isFrozen(transcriptPanelGate)).toBe(true);
    expect(await acquire(collector)).toEqual({ status: 'disabled' });
    expect(collector.requests).toEqual([]);
  });

  it('runs a live collector only with an explicitly enabled gate', async () => {
    const collector = new ScriptedCollector(respond(read()), true);
    expect(await provider(collector, enabledGate).acquire({ videoId }, {}, new AbortController().signal)).toMatchObject({ status: 'success' });
  });
});

describe('panel transcripts', () => {
  it('rejects an otherwise complete response with no stable identity', async () => {
    const collector = new ScriptedCollector(request => ({
      ...respond(read())(request),
      outcome: { status: 'read', transcript: { language: 'fr', captionType: 'unknown', cues: [{ startMs: 0, text: 'Bonjour' }] } },
    }));
    expect(await acquire(collector)).toEqual({ status: 'malformed' });
  });

  it('builds a complete visible-panel track with whole-second offsets and unknown ends', async () => {
    const collector = new ScriptedCollector(respond(read({ cues: [
      { startMs: 3_723_000, text: ' Même  seconde ' }, { startMs: 3_723_000, text: 'Même seconde' }, { startMs: 3_724_000, text: 'Café & <b>' },
    ] })));
    const result = await acquire(collector, { videoId, metadata: { language: 'fr', durationMs: 7_200_000 } });
    if (result.status !== 'success') throw new Error(`Expected success, got ${result.status}`);
    expect(parseTranscriptTrack(result.track)).toEqual(result.track);
    expect(result).toMatchObject({
      evidence: 'visible_panel_read',
      selection: { actualLanguage: 'fr', reason: 'original_language', fallback: false },
      track: {
        videoId, trackKey: 'panel:scripted-track', language: 'fr', originalLanguage: 'fr', captionType: 'unknown', translated: false,
        complete: true, source: 'transcript_panel', extractor: { name: 'youtube-transcript-panel', version: '1' },
        extractedAt: '2026-12-13T10:00:00.000Z', qualityFlags: ['second_resolution', 'unknown_caption_type'], sourceRevision: null,
        cues: [
          { startMs: 3_723_000, endMs: null, text: 'Même seconde' },
          { startMs: 3_723_000, endMs: null, text: 'Même seconde' },
          { startMs: 3_724_000, endMs: null, text: 'Café & <b>' },
        ],
      },
    });
    expect(collector.requests).toEqual([{ type: 'transcript-panel.read', requestId: expect.any(String), generation: 1, videoId, budgetMs: 10_000 }]);
  });

  it('reports an undeclared caption language as und instead of guessing it', async () => {
    const result = await acquire(new ScriptedCollector(respond(read({ language: null, captionType: 'automatic' }))),
      { videoId, metadata: { language: 'fr' } });
    expect(result).toMatchObject({ status: 'success', track: { language: 'und', trackKey: 'panel:scripted-track', captionType: 'automatic',
      qualityFlags: ['second_resolution', 'unknown_language'] } });
  });

  it('canonicalizes a declared tag and treats an unusable one as ambiguous', async () => {
    const collector = new ScriptedCollector(respond(read({ language: 'fr-ca' })));
    expect(await acquire(collector, { videoId }, { requestedLanguage: 'fr-CA', allowFallback: false }))
      .toMatchObject({ status: 'success', selection: { actualLanguage: 'fr-CA', match: 'exact', fallback: false }, track: { language: 'fr-CA' } });
    expect(await acquire(new ScriptedCollector(respond(read({ language: 'x-foo' }))))).toEqual({ status: 'ambiguous' });
  });

  it('applies the shared language policy to the displayed track', async () => {
    const collector = new ScriptedCollector(respond(read({ language: 'en' })));
    expect(await acquire(collector, { videoId }, { requestedLanguage: 'fr' })).toEqual({ status: 'language_unavailable' });
    expect(await acquire(collector, { videoId }, { requestedLanguage: 'fr', allowFallback: true }))
      .toMatchObject({ status: 'success', selection: { fallback: true }, track: { qualityFlags: ['language_fallback', 'second_resolution', 'unknown_caption_type'] } });
  });

  it('does not satisfy strict English with an unlabeled track and an English CC hint', async () => {
    const text = 'En este curso repasamos las palabras inglesas «and the that with you there from when» para los estudiantes. '.repeat(24).trim();
    const collector = new ScriptedCollector(respond({
      status: 'read',
      transcript: { syntheticTrackId: 'unlabeled-track', language: null, captionType: 'unknown', trackOptions: ['en:automatic', 'es:standard'],
        cues: [{ startMs: 1_000, text }] },
    }));
    const target = { videoId, metadata: { language: 'es' } };
    expect(await acquire(collector, target, { requestedLanguage: 'en', allowFallback: false }))
      .toEqual({ status: 'language_unavailable' });
    expect(await acquire(collector, target, { requestedLanguage: 'en', allowFallback: true }))
      .toMatchObject({ status: 'success', selection: { actualLanguage: 'und', match: 'any', fallback: true },
        track: { trackKey: 'panel:unlabeled-track', language: 'und', captionType: 'unknown',
          qualityFlags: ['language_fallback', 'second_resolution', 'track_hint_en_automatic', 'unknown_caption_type', 'unknown_language'],
          cues: [{ startMs: 1_000, text }] } });
  });

  it('accepts a silent ending far before the known duration', async () => {
    const result = await acquire(new ScriptedCollector(respond(read({ cues: [{ startMs: 5_000, text: 'Fin.' }] }))),
      { videoId, metadata: { language: 'fr', durationMs: 3_600_000 } });
    expect(result).toMatchObject({ status: 'success', track: { complete: true } });
  });

  it.each([
    ['a cue after the known duration', [{ startMs: 6_000, text: 'Trop tard' }]],
    ['cues out of order', [{ startMs: 2_000, text: 'B' }, { startMs: 1_000, text: 'A' }]],
    ['an empty cue', [{ startMs: 1_000, text: '  ' }]],
    ['no cues', []],
  ])('rejects %s as malformed', async (_, cues) => {
    expect(await acquire(new ScriptedCollector(respond(read({ cues }))), { videoId, metadata: { language: 'fr', durationMs: 5_000 } }))
      .toEqual({ status: 'malformed' });
  });

  it.each(['no_captions', 'auth_required', 'restricted', 'rate_limited', 'unavailable', 'incomplete', 'ambiguous', 'identity_mismatch', 'timeout'] as const)(
    'propagates a classified %s reader outcome', async status => {
      expect(await acquire(new ScriptedCollector(respond({ status })))).toEqual({ status });
    });

  it('rejects responses for another request, generation or video, and malformed payloads', async () => {
    const stale = (change: Record<string, unknown>) => new ScriptedCollector(request => ({ ...respond(read())(request), ...change }));
    expect(await acquire(stale({ requestId: '00000000-0000-4000-8000-999999999999' }))).toEqual({ status: 'malformed' });
    expect(await acquire(stale({ generation: 7 }))).toEqual({ status: 'malformed' });
    expect(await acquire(stale({ videoId: 'EXAMPLE0002' }))).toEqual({ status: 'malformed' });
    expect(await acquire(new ScriptedCollector(() => undefined))).toEqual({ status: 'malformed' });
  });

  it('classifies collector failures', async () => {
    expect(await acquire(new ScriptedCollector(() => Promise.reject(new PanelCollectionError('cancelled'))))).toEqual({ status: 'cancelled' });
    expect(await acquire(new ScriptedCollector(() => Promise.reject(new Error('Receiving end does not exist'))))).toEqual({ status: 'transient' });
  });

  it('rejects an invalid video ID before contacting the collector', async () => {
    const collector = new ScriptedCollector(respond(read()));
    expect(await acquire(collector, { videoId: 'not a video' })).toEqual({ status: 'malformed' });
    expect(collector.requests).toEqual([]);
  });
});

describe('interruption', () => {
  beforeEach(() => vi.useFakeTimers());

  it('ignores the late response of a superseded request', async () => {
    const pending: ((value: unknown) => void)[] = [];
    const collector = new ScriptedCollector(() => new Promise(resolve => pending.push(resolve)));
    const shared = provider(collector);
    const first = shared.acquire({ videoId }, {}, new AbortController().signal);
    const second = shared.acquire({ videoId }, {}, new AbortController().signal);
    expect(collector.signals[0].aborted).toBe(true);
    pending[0](respond(read({ cues: [{ startMs: 0, text: 'Stale' }] }))(collector.requests[0]));
    expect(await first).toEqual({ status: 'cancelled' });
    pending[1](respond(read({ cues: [{ startMs: 0, text: 'Current' }] }))(collector.requests[1]));
    expect(await second).toMatchObject({ status: 'success', track: { cues: [{ text: 'Current' }] } });
    expect(collector.requests.map(request => request.generation)).toEqual([1, 2]);
  });

  it('skips collection when the previous abort handler cancels the caller', async () => {
    const collector = new ScriptedCollector(respond({ status: 'no_captions' }));
    const shared = provider(collector);
    const first = shared.acquire({ videoId }, {}, new AbortController().signal);
    const replacement = new AbortController();
    const addListener = vi.spyOn(replacement.signal, 'addEventListener');
    const removeListener = vi.spyOn(replacement.signal, 'removeEventListener');
    collector.signals[0].addEventListener('abort', () => replacement.abort(), { once: true });

    expect(await shared.acquire({ videoId }, {}, replacement.signal)).toEqual({ status: 'cancelled' });
    expect(await first).toEqual({ status: 'cancelled' });
    expect(collector.requests.map(request => request.generation)).toEqual([1]);
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0][1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the newest acquisition when a superseded collector starts it during abort', async () => {
    const collector = new ScriptedCollector(respond(read()));
    const shared = provider(collector);
    const first = shared.acquire({ videoId }, {}, new AbortController().signal);
    let newest: Promise<CaptionResult> | undefined;
    collector.signals[0].addEventListener('abort', () => {
      newest = shared.acquire({ videoId }, {}, new AbortController().signal);
    }, { once: true });

    const replacement = shared.acquire({ videoId }, {}, new AbortController().signal);
    expect(await first).toEqual({ status: 'cancelled' });
    expect(await replacement).toEqual({ status: 'cancelled' });
    expect(await newest).toMatchObject({ status: 'success' });
    expect(collector.requests.map(request => request.generation)).toEqual([1, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports cancellation and aborts the collector signal', async () => {
    const collector = new ScriptedCollector((): Promise<unknown> => new Promise(() => {}));
    collector.collect = function (request, signal) {
      this.requests.push(request);
      this.signals.push(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new PanelCollectionError('cancelled'))));
    };
    const controller = new AbortController();
    const result = acquire(collector, { videoId }, {}, controller.signal);
    controller.abort();
    expect(await result).toEqual({ status: 'cancelled' });
    expect(collector.signals[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the whole acquisition with the budget and a response grace', async () => {
    const collector = new ScriptedCollector(() => undefined);
    collector.collect = (_request, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new PanelCollectionError('timeout'))));
    const result = acquire(collector);
    await vi.advanceTimersByTimeAsync(14_999);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ status: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['collector response', 5_019, 'success'],
    ['collector response', 5_020, 'timeout'],
    ['collector response', 5_088, 'timeout'],
    ['collector error', 5_088, 'timeout'],
    ['track construction', 5_088, 'timeout'],
  ] as const)(
    'enforces the monotonic deadline at %s (%d ms) before the timer fires',
    async (stage, elapsedMs, status) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      try {
        let settle!: () => void;
        const collector = new ScriptedCollector(request => new Promise((resolve, reject) => {
          settle = () => stage === 'collector error'
            ? reject(new PanelCollectionError('transient'))
            : resolve(respond(read())(request));
        }));
        const now = vi.fn(() => {
          if (stage === 'track construction') clock.mockReturnValue(elapsedMs);
          return new Date('2026-12-13T10:00:00Z');
        });
        const shared = new TranscriptPanelProvider(collector, { timeoutMs: 20, now });
        const result = shared.acquire({ videoId }, {}, new AbortController().signal);
        expect(vi.getTimerCount()).toBe(1);
        clock.mockReturnValue(stage === 'track construction' ? 5_019 : elapsedMs);
        expect(collector.signals[0].aborted).toBe(false);
        settle();
        expect((await result).status).toBe(status);
        expect(now).toHaveBeenCalledTimes(status === 'success' || stage === 'track construction' ? 1 : 0);
        expect(collector.signals[0].reason).toBe(status === 'timeout' ? 'timeout' : undefined);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('returns cancelled without contacting the collector when already aborted', async () => {
    const collector = new ScriptedCollector(respond(read()));
    expect(await acquire(collector, { videoId }, {}, AbortSignal.abort())).toEqual({ status: 'cancelled' });
    expect(collector.requests).toEqual([]);
  });
});

describe('integration with storage', () => {
  it('keeps the previous valid transcript after a later failed or incomplete acquisition', async () => {
    const store = await openCorpusStore({ indexedDB: new IDBFactory(), now: () => Date.parse('2026-12-13T10:00:00Z') });
    try {
      await store.putChannel(channel);
      await store.createJob({ jobId: 'job-1', channelId, status: 'running', options: { preferredLanguages: ['fr'], refreshCompleted: false } });
      await store.recordDiscoveryPage('job-1', { videos: [catalogVideo(videoId, { metadata: { ...catalogVideo(videoId).metadata!, durationMs: 60_000 } })],
        expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
      const first = await acquire(new ScriptedCollector(respond(read())), { videoId, metadata: { language: 'fr', durationMs: 60_000 } });
      if (first.status !== 'success') throw new Error('Expected success');
      await store.saveTranscriptResult(await store.claimItem('job-1', videoId, 'worker', 60_000), first.track);
      const [saved] = await store.listTracksByVideo(videoId);

      await store.requeueItem('job-1', videoId);
      const failed = await acquire(new ScriptedCollector(respond({ status: 'identity_mismatch' })));
      expect(failed).toEqual({ status: 'identity_mismatch' });
      await store.recordItemOutcome(await store.claimItem('job-1', videoId, 'worker', 60_000), {
        status: 'needs_review', retryAt: null, error: { code: failed.status, detail: 'The panel belonged to another video.' },
      });
      expect(await store.listTracksByVideo(videoId)).toEqual([saved]);

      await store.requeueItem('job-1', videoId);
      await store.saveTranscriptResult(await store.claimItem('job-1', videoId, 'worker', 60_000),
        { ...first.track, complete: false, cues: [{ startMs: 0, endMs: null, text: 'Partial' }] });
      expect(await store.listTracksByVideo(videoId)).toEqual([saved]);
    } finally {
      store.close();
    }
  });
});
