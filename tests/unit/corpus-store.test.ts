import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Claim } from '../../src/domain/jobs';
import { openCorpusStore, type CorpusStore } from '../../src/storage/corpus-store';
import { StorageError } from '../../src/storage/errors';
import { openDatabase, schemaVersion } from '../../src/storage/schema';
import { channel, channelId, otherChannelId, track, video } from '../fixtures/records';

const videoA = 'EXAMPLE0001';
const videoB = 'EXAMPLE0002';
const jobId = 'job-1';
const leaseMs = 60_000;

let factory: IDBFactory;
let clock: number;
let store: CorpusStore;

const open = () => openCorpusStore({ indexedDB: factory, now: () => clock });

async function reopen(): Promise<void> {
  store.close();
  store = await open();
}

async function expectStorageError(promise: Promise<unknown>, code: StorageError['code']): Promise<StorageError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(StorageError);
  expect((error as StorageError).code).toBe(code);
  return error as StorageError;
}

async function seedJob(videoIds = [videoA, videoB]): Promise<void> {
  await store.putChannel(channel);
  await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: ['fr'], refreshCompleted: false } });
  await store.recordDiscoveryPage(jobId, { videos: videoIds.map((id) => video(id)), expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
}

/** Makes `put` on one object store throw, as the browser does when the quota is exhausted. */
function failPutsOn(storeName: string): void {
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name === storeName) throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
    return put.apply(this, args);
  });
}

beforeEach(async () => {
  factory = new IDBFactory();
  clock = Date.parse('2026-12-10T14:00:00Z');
  store = await open();
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

describe('persistence and identity', () => {
  it('retains every record after the database is closed and reopened', async () => {
    await seedJob();
    const claim = await store.claimItem(jobId, videoA, 'worker-1', leaseMs);
    await store.saveTranscriptResult(claim, track(videoA));
    await store.saveTranscriptResult(
      await store.claimItem(jobId, videoB, 'worker-1', leaseMs),
      track(videoB, { trackKey: 'en', language: 'en', translated: true }),
    );

    const before = {
      channel: await store.getChannel(channelId),
      videos: await store.listVideosByChannel(channelId),
      tracks: [...await store.listTracksByVideo(videoA), ...await store.listTracksByVideo(videoB)],
      job: await store.getJob(jobId),
      items: await store.listJobItems(jobId),
    };
    await reopen();

    expect(await store.getChannel(channelId)).toEqual(before.channel);
    expect(await store.listVideosByChannel(channelId)).toEqual(before.videos);
    expect([...await store.listTracksByVideo(videoA), ...await store.listTracksByVideo(videoB)]).toEqual(before.tracks);
    expect(await store.getJob(jobId)).toEqual(before.job);
    expect(await store.listJobItems(jobId, 'completed')).toHaveLength(2);
    expect(await store.listJobItems(jobId)).toEqual(before.items);
  });

  it('upserts the same video and track idempotently', async () => {
    await seedJob([videoA]);
    await store.putVideo(video(videoA));
    await store.putVideo(video(videoA));
    expect(await store.listVideosByChannel(channelId)).toHaveLength(1);

    const first = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.requeueItem(jobId, videoA);
    clock += 1_000;
    const second = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { extractedAt: '2026-12-11T09:00:00Z', extractor: { name: 'tube-corpus', version: '2' } }),
    );

    expect(await store.listTracksByVideo(videoA)).toHaveLength(1);
    expect(second.track.hashes).toEqual(first.track.hashes);
    expect(second.track.extractor.version).toBe('2');
    expect(second.track.contentRevision).toBe(first.track.contentRevision);
    expect(second.track.updatedAt).toBe('2026-12-10T14:00:00Z');
    expect(second.track.extractedAt).toBe('2026-12-11T09:00:00Z');
  });

  it('keeps videos with identical titles but different IDs distinct', async () => {
    await store.putVideo(video(videoA));
    await store.putVideo(video(videoB));
    const videos = await store.listVideosByChannel(channelId);
    expect(videos.map((v) => v.videoId)).toEqual([videoA, videoB]);
    expect(new Set(videos.map((v) => v.metadata?.title)).size).toBe(1);
  });

  it('keeps multiple tracks of one video independent', async () => {
    await seedJob([videoA]);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.requeueItem(jobId, videoA);
    await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { trackKey: 'en.translated', language: 'en', originalLanguage: 'fr', translated: true, cues: [{ text: 'Hello', startMs: 0, endMs: null }] }),
    );

    const tracks = await store.listTracksByVideo(videoA);
    expect(tracks.map((t) => [t.trackKey, t.language, t.cues.length])).toEqual([
      ['default', 'fr', 4],
      ['en.translated', 'en', 1],
    ]);
  });

  it('persists the discovery cursor and completion across reopening', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'paused', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'page-2', complete: false });
    await reopen();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-2', complete: false, revision: 1 });

    const finalPage = { videos: [video(videoA), video(videoB)], expectedRevision: 1, expectedCursor: 'page-2', cursor: null, complete: true };
    const completed = await store.recordDiscoveryPage(jobId, finalPage);
    await reopen();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: null, complete: true, revision: 2 });
    expect(await store.recordDiscoveryPage(jobId, finalPage)).toEqual(completed);
    expect((await store.listJobItems(jobId)).map((item) => item.videoId)).toEqual([videoA, videoB]);
    await expectStorageError(store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 2, expectedCursor: null, cursor: null, complete: true }), 'illegal_transition');
  });

  it('restarts an incomplete job without accepting pages from its earlier revision', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    const first = { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false };
    await store.recordDiscoveryPage(jobId, first);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'worker', leaseMs), track(videoA));
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 1, expectedCursor: 'next', cursor: 'last', complete: false });
    const last = { videos: [video(videoB)], expectedRevision: 2, expectedCursor: 'last', cursor: null, complete: true };

    await expectStorageError(store.restartDiscovery(jobId, { cursor: 'next', revision: 1 }), 'stale_discovery');
    expect(await store.restartDiscovery(jobId, { cursor: 'last', revision: 2 })).toMatchObject({
      discovery: { cursor: null, complete: false, revision: 3 },
    });
    await reopen();
    expect((await store.getJob(jobId))?.discovery).toEqual({ cursor: null, complete: false, revision: 3 });
    await expectStorageError(store.recordDiscoveryPage(jobId, first), 'stale_discovery');

    await store.recordDiscoveryPage(jobId, { ...first, expectedRevision: 3 });
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 4, expectedCursor: 'next', cursor: 'last', complete: false });
    await expectStorageError(store.recordDiscoveryPage(jobId, last), 'stale_discovery');
    const complete = await store.recordDiscoveryPage(jobId, { ...last, expectedRevision: 5 });
    await expectStorageError(store.restartDiscovery(jobId, complete.discovery), 'illegal_transition');
    expect(await store.getJobItem(jobId, videoA)).toMatchObject({ status: 'completed' });
    expect(await store.getTrack(videoA, 'default')).toMatchObject({ complete: true });
  });

  it('makes newly discovered live, unavailable, and metadata-error items ineligible for acquisition', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, { expectedRevision: 0, expectedCursor: null, cursor: null, complete: true, videos: [
      video(videoA, { availability: 'live_or_upcoming', liveState: 'upcoming' }),
      video(videoB, { availability: 'unavailable', metadata: null }),
      video('EXAMPLE0003', { availability: 'metadata_error', metadata: null }),
    ] });

    const inventory = await store.getDiscoveryInventory(jobId);
    expect(inventory.job.discovery.complete).toBe(true);
    expect(inventory.videos.map((entry) => entry.availability)).toEqual(['live_or_upcoming', 'unavailable', 'metadata_error']);
    expect((await store.listJobItems(jobId)).map((item) => item.status)).toEqual(['deferred_live', 'unavailable', 'needs_review']);
    expect(await store.claimNextItem(jobId, 'worker', leaseMs)).toBeNull();
  });

  it('resumes a discovery checkpoint saved before revisions at revision zero', async () => {
    await store.putChannel(channel);
    const job = await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('tube-corpus');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('jobs', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore('jobs').put({ ...job, discovery: { cursor: 'next', complete: false } });
      });
    } finally {
      db.close();
    }
    await reopen();

    await store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 0, expectedCursor: 'next', cursor: null, complete: true,
    });
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: null, complete: true, revision: 1 });
    expect(await store.getJobItem(jobId, videoA)).toMatchObject({ status: 'pending' });
  });

  it('rejects a completed discovery page with a continuation cursor', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });

    await expectStorageError(store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: true,
    }), 'invalid_input');

    expect(await store.getVideo(videoA)).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toEqual({ cursor: null, complete: false, revision: 0 });
  });

  it('rejects a discovery page whose request cursor has already advanced', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false,
    });

    await expect(store.recordDiscoveryPage(jobId, {
      videos: [video(videoB)], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true,
    })).rejects.toMatchObject({ name: 'StorageError', code: 'stale_discovery' });

    expect(await store.getVideo(videoB)).toBeUndefined();
    expect(await store.getJobItem(jobId, videoB)).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'next', complete: false, revision: 1 });
  });

  it('rejects a delayed discovery page after its request cursor is reused', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 0, expectedCursor: null, cursor: 'a', complete: false });
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 1, expectedCursor: 'a', cursor: 'b', complete: false });
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 2, expectedCursor: 'b', cursor: 'a', complete: false });

    await expectStorageError(store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 1, expectedCursor: 'a', cursor: 'b', complete: false,
    }), 'stale_discovery');

    expect(await store.getVideo(videoA)).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'a', complete: false, revision: 3 });
  });

  it('recognizes only an exact replay of the most recently committed discovery page', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    const request = { expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false };
    const committed = await store.recordDiscoveryPage(jobId, { ...request, videos: [video(videoA)] });
    await reopen();

    await expectStorageError(
      store.recordDiscoveryPage(jobId, { ...request, videos: [video(videoB)] }),
      'stale_discovery',
    );
    expect(await store.getVideo(videoB)).toBeUndefined();
    expect(await store.recordDiscoveryPage(jobId, { ...request, videos: [video(videoA)] })).toEqual(committed);

    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 1, expectedCursor: 'next', cursor: null, complete: true });
    await expectStorageError(
      store.recordDiscoveryPage(jobId, { ...request, videos: [video(videoA)] }),
      'stale_discovery',
    );
  });

  it.each([null, 'next'])('rejects an incomplete discovery page with continuation %s that cannot advance', async (cursor) => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, { videos: [], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false });

    await expectStorageError(store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 1, expectedCursor: 'next', cursor, complete: false,
    }), 'invalid_input');

    expect(await store.getVideo(videoA)).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'next', complete: false, revision: 1 });
  });

  it('does not reset existing items during incremental discovery', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(jobId, { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false });
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.recordDiscoveryPage(jobId, { videos: [video(videoA), video(videoB)], expectedRevision: 1, expectedCursor: 'next', cursor: null, complete: true });

    expect((await store.getJobItem(jobId, videoA))?.status).toBe('completed');
    expect((await store.getJobItem(jobId, videoB))?.status).toBe('pending');
  });

  it('enforces unique job IDs and job referential integrity', async () => {
    await expectStorageError(
      store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } }),
      'not_found',
    );
    await seedJob();
    await expectStorageError(
      store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } }),
      'conflict',
    );
    await store.createJob({ jobId: 'job-2', channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    const foreign = video('EXAMPLE0003', { channel: { ...channel, channelId: otherChannelId, url: `https://www.youtube.com/channel/${otherChannelId}` } });
    await expectStorageError(store.recordDiscoveryPage('job-2', { videos: [foreign], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false }), 'identity_mismatch');
    expect(await store.getVideo('EXAMPLE0003')).toBeUndefined();
  });

  it('answers queries by channel, video, job status and item status', async () => {
    await seedJob();
    await store.recordItemOutcome(await store.claimItem(jobId, videoB, 'w', leaseMs), { status: 'no_captions', error: null, retryAt: null });
    expect(await store.listJobsByChannel(channelId)).toHaveLength(1);
    expect(await store.listJobsByStatus('running')).toHaveLength(1);
    expect(await store.listJobsByStatus('paused')).toHaveLength(0);
    expect((await store.listJobItems(jobId, 'pending')).map((item) => item.videoId)).toEqual([videoA]);
    expect((await store.listJobItems(jobId, 'no_captions')).map((item) => item.videoId)).toEqual([videoB]);
    expect(await store.listJobItemsByVideo(videoB)).toHaveLength(1);
  });

  async function seedLegacyVideo(record: ReturnType<typeof video>) {
    const db = await openDatabase(factory);
    const tx = db.transaction('videos', 'readwrite');
    tx.objectStore('videos').put(record);
    db.close();
    expect(await store.getVideo(record.videoId)).toEqual(record);
  }

  it.each([false, true])('keeps metadata when a video becomes unavailable (invalid legacy channel: %s)', async legacy => {
    await seedJob([videoA]);
    const saved = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    if (legacy) await seedLegacyVideo(video(videoA, { channel: { ...channel, name: 'Broken \ud800' } }));
    await store.putVideo(video(videoA, { availability: 'unavailable', metadata: null }));
    const stored = await store.getVideo(videoA);
    expect(stored?.availability).toBe('unavailable');
    expect(stored?.metadata).toEqual(video(videoA).metadata);
    expect((await store.exportMarkdown(videoA, 'default')).hashes).toEqual(saved.track.hashes);
  });

  it.each(['valid', 'title', 'description'])('keeps known fields on partial restricted refresh (legacy: %s)', async field => {
    await seedJob([videoA]);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    const original = video(videoA);
    if (field !== 'valid') {
      if (field === 'title') original.metadata!.title = 'Broken \ud800';
      else original.metadata!.description = { status: 'available', text: 'Broken \ud800' };
      await seedLegacyVideo(original);
    }
    const metadata = {
      ...original.metadata!,
      title: 'Updated source title',
      description: { status: 'unavailable' } as const,
      publishedAt: null,
      durationMs: null,
      language: 'und',
    };
    const restricted = video(videoA, { availability: 'restricted', metadata });
    const saved = await store.putVideo(restricted);
    expect(saved).toMatchObject({
      availability: 'restricted',
      metadata: { ...original.metadata, title: metadata.title },
    });

    if (field === 'description') {
      expect((await store.getTrack(videoA, 'default'))?.hashes.content).toBeNull();
      await expectStorageError(store.exportMarkdown(videoA, 'default'), 'invalid_input');
    } else {
      expect((await store.exportMarkdown(videoA, 'default')).path).toBe(`youtube/${channelId}/2026-09-15_${videoA}.md`);
    }

    const emptyDescription = { status: 'available', text: '' } as const;
    await store.putVideo({ ...restricted, metadata: { ...metadata, description: emptyDescription } });
    expect((await store.getVideo(videoA))?.metadata?.description).toEqual(emptyDescription);
    expect((await store.exportMarkdown(videoA, 'default')).path).toBe(`youtube/${channelId}/2026-09-15_${videoA}.md`);
  });
});

describe('transcript integrity', () => {
  it('stores cue offsets, repetitions, null ends, order and text exactly', async () => {
    await seedJob([videoA]);
    const input = track(videoA);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), input);
    await reopen();

    const stored = await store.getTrack(videoA, 'default');
    expect(stored?.cues).toEqual(input.cues);
    // 1001 ms and 1999 ms render to the same second but remain separate cues.
    expect(stored?.cues.map((cue) => Math.floor(cue.startMs / 1000))).toEqual([0, 1, 1, 3]);
    expect(stored?.cues[1].endMs).toBeNull();
    expect(stored?.hashes).toEqual((await store.exportMarkdown(videoA, 'default')).hashes);
    expect(stored?.hashes.content).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('records a millisecond-only change as a new content revision', async () => {
    await seedJob([videoA]);
    const initial = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.requeueItem(jobId, videoA);
    const cues = track(videoA).cues.map((cue, index) => (index === 1 ? { ...cue, startMs: 1_002 } : cue));
    const result = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { cues, extractedAt: '2026-12-11T09:00:00Z' }),
    );
    expect(result.track.contentRevision).toBe(2);
    expect(result.track.updatedAt).toBe(initial.track.updatedAt);
    expect(result.track.hashes).toEqual(initial.track.hashes);
    expect(result.track.cues[1].startMs).toBe(1_002);
  });

  it('keeps unknown metadata explicitly unknown through persistence', async () => {
    const unknown = video(videoA);
    unknown.metadata = { ...unknown.metadata!, publishedAt: null, durationMs: null, language: 'und', chapters: null, description: { status: 'unavailable' } };
    await store.putVideo(unknown);
    await reopen();
    expect(await store.getVideo(videoA)).toEqual(unknown);
  });

  it('strips fields outside the contract before persisting', async () => {
    const withExtra = { ...video(videoA), rawResponse: { cookie: 'SID=secret' } };
    await store.putVideo(withExtra);
    expect(await store.getVideo(videoA)).not.toHaveProperty('rawResponse');
  });

  it.each([
    ['decreasing timestamps', { cues: [{ text: 'b', startMs: 10, endMs: null }, { text: 'a', startMs: 9, endMs: null }] }],
    ['a fractional offset', { cues: [{ text: 'a', startMs: 0.5, endMs: null }] }],
    ['a negative offset', { cues: [{ text: 'a', startMs: -1, endMs: null }] }],
    ['an end before the start', { cues: [{ text: 'a', startMs: 10, endMs: 9 }] }],
    ['an invalid track key', { trackKey: 'has space' }],
    ['an empty transcript', { cues: [] }],
  ])('rejects %s without changing the item', async (_label, overrides) => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    await expectStorageError(store.saveTranscriptResult(claim, track(videoA, overrides as never)), 'invalid_input');
    expect((await store.getJobItem(jobId, videoA))?.status).toBe('running');
    expect(await store.listTracksByVideo(videoA)).toEqual([]);
  });

  it('rejects a transcript for a different video than the claim', async () => {
    await seedJob();
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    await expectStorageError(store.saveTranscriptResult(claim, track(videoB)), 'identity_mismatch');
    expect(await store.listTracksByVideo(videoB)).toEqual([]);
  });

  it('rejects malformed video records and invalid identities', async () => {
    await expectStorageError(store.putVideo(video('not-an-id')), 'invalid_input');
    await expectStorageError(store.putVideo({ ...video(videoA), url: 'https://youtu.be/EXAMPLE0001' }), 'invalid_input');
    await expectStorageError(store.putVideo(null as never), 'invalid_input');
    expect(await store.getVideo(videoA)).toBeUndefined();
  });
});

describe('transactional integrity', () => {
  it('does not complete the item when the result write fails', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    failPutsOn('tracks');
    const error = await expectStorageError(store.saveTranscriptResult(claim, track(videoA)), 'quota_exceeded');
    expect(error.message).not.toContain('Synthetic');
    vi.restoreAllMocks();

    expect((await store.getJobItem(jobId, videoA))?.status).toBe('running');
    expect(await store.getTrack(videoA, 'default')).toBeUndefined();
  });

  it('rolls back the result when the checkpoint write fails', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    failPutsOn('jobItems');
    await expectStorageError(store.saveTranscriptResult(claim, track(videoA)), 'quota_exceeded');
    vi.restoreAllMocks();

    expect(await store.getTrack(videoA, 'default')).toBeUndefined();
    const item = await store.getJobItem(jobId, videoA);
    expect(item?.status).toBe('running');
    // The rolled-back attempt can still commit once storage recovers.
    expect((await store.saveTranscriptResult(claim, track(videoA))).item.status).toBe('completed');
  });

  it('rolls back a discovery page when one write fails', async () => {
    await store.putChannel(channel);
    await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    failPutsOn('jobs');
    await expectStorageError(store.recordDiscoveryPage(jobId, { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false }), 'quota_exceeded');
    vi.restoreAllMocks();

    expect(await store.getVideo(videoA)).toBeUndefined();
    expect(await store.listJobItems(jobId)).toEqual([]);
    expect((await store.getJob(jobId))?.discovery).toEqual({ cursor: null, complete: false, revision: 0 });
  });

  it('preserves the previous complete transcript after failed and incomplete refreshes', async () => {
    await seedJob([videoA]);
    const original = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));

    await store.requeueItem(jobId, videoA);
    await store.recordItemOutcome(await store.claimItem(jobId, videoA, 'w', leaseMs), {
      status: 'failed',
      error: { code: 'provider_error', detail: 'GET https://www.youtube.com/api/timedtext?signature=abc returned 500' },
      retryAt: null,
    });
    const failed = await store.getJobItem(jobId, videoA);
    expect(failed?.error).toEqual({ code: 'provider_error', detail: 'GET [url] returned 500' });

    await store.requeueItem(jobId, videoA);
    const partial = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { complete: false, cues: [{ text: 'Truncated', startMs: 0, endMs: null }], extractedAt: '2026-12-12T00:00:00Z' }),
    );

    expect(partial.trackWritten).toBe(false);
    expect(partial.item.status).toBe('needs_review');
    expect(partial.item.error?.code).toBe('incomplete_transcript');
    expect(await store.getTrack(videoA, 'default')).toEqual(original.track);
  });

  it('stores an incomplete transcript for review when no complete one exists', async () => {
    await seedJob([videoA]);
    const result = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { complete: false }),
    );
    expect(result.trackWritten).toBe(true);
    expect(result.item.status).toBe('needs_review');
    expect((await store.getTrack(videoA, 'default'))?.complete).toBe(false);
    await expectStorageError(store.exportMarkdown(videoA, 'default'), 'invalid_input');
  });

  it('treats a repeated result request with the same claim as a no-op', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    const first = await store.saveTranscriptResult(claim, track(videoA));
    const repeated = await store.saveTranscriptResult(claim, track(videoA));
    expect(repeated).toEqual({ item: first.item, track: first.track, trackWritten: false, duplicate: true });
  });

  it('rejects a different payload replayed with an already settled claim', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    const first = await store.saveTranscriptResult(claim, track(videoA));
    await expectStorageError(
      store.saveTranscriptResult(claim, track(videoA, { cues: [{ text: 'Other', startMs: 0, endMs: null }] })),
      'stale_claim',
    );
    expect(await store.getTrack(videoA, 'default')).toEqual(first.track);
  });

  it('recognizes the original save after another job updates the shared track', async () => {
    await seedJob([videoA]);
    const original = track(videoA);
    const claim = await store.claimItem(jobId, videoA, 'w1', leaseMs);
    await store.saveTranscriptResult(claim, original);

    const refreshJobId = 'refresh';
    await store.createJob({ jobId: refreshJobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: true } });
    await store.recordDiscoveryPage(refreshJobId, { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
    const updated = track(videoA, { cues: [{ text: 'Updated', startMs: 0, endMs: null }] });
    const refresh = await store.claimItem(refreshJobId, videoA, 'w2', leaseMs);
    const result = await store.saveTranscriptResult(refresh, updated);
    await reopen();

    await expectStorageError(store.saveTranscriptResult(claim, updated), 'stale_claim');
    await expectStorageError(store.saveTranscriptResult({ ...claim, owner: 'other' }, original), 'stale_claim');
    expect(await store.saveTranscriptResult(claim, original)).toMatchObject({ duplicate: true, trackWritten: false });
    expect(await store.getTrack(videoA, 'default')).toEqual(result.track);
  });

  it('rejects a different owner replaying a completed claim', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'worker', leaseMs);
    await store.saveTranscriptResult(claim, track(videoA));
    await expectStorageError(store.saveTranscriptResult({ ...claim, owner: 'other' }, track(videoA)), 'stale_claim');
  });

  it('never moves updatedAt backwards when an older extraction changes content', async () => {
    await seedJob([videoA]);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.requeueItem(jobId, videoA);
    const result = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { extractedAt: '2026-01-01T00:00:00Z', cues: [{ text: 'Changed', startMs: 0, endMs: null }] }),
    );
    expect(result.track).toMatchObject({ contentRevision: 2, updatedAt: '2026-12-10T14:00:00.001Z' });
  });

  it('orders content update timestamps within the same millisecond', async () => {
    await seedJob([videoA]);
    const latest = '2026-12-10T14:00:00.123999Z';
    await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { extractedAt: latest }),
    );
    await store.requeueItem(jobId, videoA);
    const result = await store.saveTranscriptResult(
      await store.claimItem(jobId, videoA, 'w', leaseMs),
      track(videoA, { extractedAt: '2026-12-10T14:00:00.123001Z', cues: [{ text: 'Changed', startMs: 0, endMs: null }] }),
    );
    expect(result.track).toMatchObject({ contentRevision: 2, updatedAt: '2026-12-10T14:00:00.124Z' });
  });

  it('maps a database from a newer schema to an actionable version error', async () => {
    store.close();
    await new Promise<void>((resolve) => {
      const request = factory.open('tube-corpus', schemaVersion + 1);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
    });
    const error = await expectStorageError(open(), 'version_conflict');
    expect(error.message).toContain('newer extension version');
    store = await openCorpusStore({ indexedDB: new IDBFactory() });
  });

  it('closes its connection when another context upgrades the schema', async () => {
    const upgraded = await new Promise<IDBDatabase>((resolve) => {
      const request = factory.open('tube-corpus', schemaVersion + 1);
      request.onsuccess = () => resolve(request.result);
    });
    upgraded.close();
    await expectStorageError(store.getVideo(videoA), 'closed');
    store = await openCorpusStore({ indexedDB: new IDBFactory() });
  });
});

describe('leases and concurrency', () => {
  it('binds reuse to the original claim and track selection across asynchronous validation', async () => {
    await seedJob();
    const saved = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA));
    await store.requeueItem(jobId, videoA);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    const other = await store.claimItem(jobId, videoB, 'w', leaseMs);
    await expectStorageError(store.reuseTrack(other, saved.track, false), 'identity_mismatch');
    const pending = store.reuseTrack(claim, saved.track, false);
    Object.assign(claim, other);
    Object.assign(saved.track, { videoId: videoB, trackKey: 'other', contentRevision: 2 });
    await pending;
    expect(await store.getJobItem(jobId, videoB)).toMatchObject({ status: 'running', trackKey: null });
    expect(await store.getJobItem(jobId, videoA)).toMatchObject({ status: 'completed', trackKey: 'default' });
  });

  it('gives exactly one owner to concurrent claims on the same item', async () => {
    await seedJob([videoA]);
    const results = await Promise.allSettled(
      ['w1', 'w2', 'w3'].map((owner) => store.claimItem(jobId, videoA, owner, leaseMs)),
    );
    const claims = results.filter((r): r is PromiseFulfilledResult<Claim> => r.status === 'fulfilled');
    expect(claims).toHaveLength(1);
    for (const rejected of results.filter((r) => r.status === 'rejected')) {
      expect((rejected.reason as StorageError).code).toBe('lease_conflict');
    }
    const item = await store.getJobItem(jobId, videoA);
    expect(item?.lease?.owner).toBe(claims[0].value.owner);
    expect(item?.attempts).toBe(1);
  });

  it('hands concurrent next-item claims distinct items', async () => {
    await seedJob();
    const claims = await Promise.all(['w1', 'w2', 'w3'].map((owner) => store.claimNextItem(jobId, owner, leaseMs)));
    expect(claims.filter((claim) => claim !== null).map((claim) => claim!.videoId).sort()).toEqual([videoA, videoB]);
    expect(claims.filter((claim) => claim === null)).toHaveLength(1);
  });

  it('prevents another worker from overwriting a valid lease', async () => {
    await seedJob([videoA]);
    await store.claimItem(jobId, videoA, 'w1', leaseMs);
    clock += leaseMs - 1;
    await expectStorageError(store.claimItem(jobId, videoA, 'w2', leaseMs), 'lease_conflict');
    expect(await store.claimNextItem(jobId, 'w2', leaseMs)).toBeNull();
  });

  it('allows only one active lease for the same video across jobs', async () => {
    await seedJob([videoA]);
    const otherJobId = 'job-2';
    await store.createJob({ jobId: otherJobId, channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage(otherJobId, { videos: [video(videoA), video(videoB)], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
    const otherStore = await open();
    try {
      const first = await store.claimItem(jobId, videoA, 'w1', leaseMs);
      await expectStorageError(otherStore.claimItem(otherJobId, videoA, 'w2', leaseMs), 'lease_conflict');
      expect(await otherStore.claimNextItem(otherJobId, 'w2', leaseMs)).toMatchObject({ videoId: videoB });

      clock = first.expiresAt;
      const fresh = await otherStore.claimItem(otherJobId, videoA, 'w2', leaseMs);
      await expectStorageError(store.saveTranscriptResult(first, track(videoA)), 'stale_claim');
      await expectStorageError(store.claimItem(jobId, videoA, 'w1', leaseMs), 'lease_conflict');
      expect((await otherStore.saveTranscriptResult(fresh, track(videoA))).item.status).toBe('completed');
    } finally {
      otherStore.close();
    }
  });

  it('reclaims an expired lease and fences the stale owner', async () => {
    await seedJob([videoA]);
    const stale = await store.claimItem(jobId, videoA, 'w1', leaseMs);
    clock += leaseMs;
    const fresh = await store.claimNextItem(jobId, 'w2', leaseMs);
    expect(fresh).toMatchObject({ videoId: videoA, owner: 'w2', generation: stale.generation + 1 });

    await expectStorageError(store.renewLease(stale, leaseMs), 'stale_claim');
    await expectStorageError(store.releaseLease(stale), 'stale_claim');
    await expectStorageError(store.saveTranscriptResult(stale, track(videoA)), 'stale_claim');
    await expectStorageError(store.recordItemOutcome(stale, { status: 'failed', error: null, retryAt: null }), 'stale_claim');
    expect(await store.getTrack(videoA, 'default')).toBeUndefined();
    expect((await store.saveTranscriptResult(fresh!, track(videoA))).item.status).toBe('completed');
  });

  it('does not let a reused worker identifier commit with an outdated claim', async () => {
    await seedJob([videoA]);
    const outdated = await store.claimItem(jobId, videoA, 'worker', leaseMs);
    clock += leaseMs;
    const current = await store.claimItem(jobId, videoA, 'worker', leaseMs);
    await expectStorageError(store.saveTranscriptResult(outdated, track(videoA)), 'stale_claim');
    expect((await store.saveTranscriptResult(current, track(videoA))).item.generation).toBe(current.generation);
  });

  it('renews and releases only an owned lease and rejects writes after expiry', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    clock += 1_000;
    const renewed = await store.renewLease(claim, leaseMs);
    expect(renewed.expiresAt).toBe(clock + leaseMs);
    await expectStorageError(store.renewLease({ ...claim, owner: 'intruder' }, leaseMs), 'stale_claim');

    clock = renewed.expiresAt;
    await expectStorageError(store.saveTranscriptResult(renewed, track(videoA)), 'lease_expired');
    await expectStorageError(store.renewLease(renewed, leaseMs), 'lease_expired');
    expect((await store.releaseLease(renewed)).status).toBe('pending');
  });

  it('keeps the existing deadline when renewing for a shorter duration', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    clock += 1_000;
    expect((await store.renewLease(claim, 5_000)).expiresAt).toBe(claim.expiresAt);
    clock += 5_000;
    await expectStorageError(store.claimItem(jobId, videoA, 'other', leaseMs), 'lease_conflict');
  });

  it('honors retry times and claims only items of running jobs', async () => {
    await seedJob([videoA]);
    const retryAt = clock + 5_000;
    await store.recordItemOutcome(await store.claimItem(jobId, videoA, 'w', leaseMs), {
      status: 'retryable_error',
      error: { code: 'rate_limited', detail: 'HTTP 429' },
      retryAt,
    });
    await expectStorageError(store.claimItem(jobId, videoA, 'w', leaseMs), 'not_eligible');
    expect(await store.claimNextItem(jobId, 'w', leaseMs)).toBeNull();

    clock = retryAt;
    await store.setJobStatus(jobId, 'auth_required', { code: 'sign_in_required', detail: null });
    await expectStorageError(store.claimNextItem(jobId, 'w', leaseMs), 'job_not_running');
    await store.setJobStatus(jobId, 'running');
    const claim = await store.claimNextItem(jobId, 'w', leaseMs);
    expect(claim).toMatchObject({ videoId: videoA, generation: 2 });
    expect((await store.getJobItem(jobId, videoA))?.attempts).toBe(2);
  });

  it('waits for an explicit requeue before reclaiming a deferred live item without a retry time', async () => {
    await seedJob([videoA]);
    await store.recordItemOutcome(await store.claimItem(jobId, videoA, 'w', leaseMs), { status: 'deferred_live', error: null, retryAt: null });
    expect(await store.claimNextItem(jobId, 'w', leaseMs)).toBeNull();
    await expectStorageError(store.claimItem(jobId, videoA, 'w', leaseMs), 'not_eligible');

    await store.requeueItem(jobId, videoA);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    await store.recordItemOutcome(claim, { status: 'deferred_live', error: null, retryAt: clock + 1_000 });
    expect(await store.claimNextItem(jobId, 'w', leaseMs)).toBeNull();
    clock += 1_000;
    expect(await store.claimNextItem(jobId, 'w', leaseMs)).toMatchObject({ videoId: videoA });
  });

  it('does not finish a job while a deferred item awaits a scheduled retry', async () => {
    await seedJob([videoA]);
    await store.recordItemOutcome(await store.claimItem(jobId, videoA, 'w', leaseMs), { status: 'deferred_live', error: null, retryAt: clock + 3_600_000 });
    await expectStorageError(store.setJobStatus(jobId, 'finished'), 'illegal_transition');
  });

  it('wakes a runner for scheduled deferred items before automatic completion', async () => {
    await store.createJob({
      jobId, channelId, status: 'running', options: { provider: 'synthetic', preferredLanguages: [], refreshCompleted: false },
    });
    const page = await store.reserveStep('w', leaseMs);
    if (!('lease' in page)) throw new Error('Expected discovery');
    await store.recordDiscoveryPage(jobId, {
      videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true,
    }, page.lease, channel);
    await store.releaseStep(page.lease);
    const work = await store.reserveStep('w', leaseMs);
    if (!('claim' in work) || !work.claim) throw new Error('Expected a claim');
    const retryAt = clock + 3_600_000;
    await store.recordItemOutcome(work.claim, { status: 'deferred_live', error: null, retryAt });
    await store.releaseStep(work.lease);
    await expectStorageError(store.setJobStatus(jobId, 'finished'), 'illegal_transition');
    expect(await store.reserveStep('w', leaseMs)).toEqual({ wakeAt: retryAt });
    expect((await store.getJob(jobId))?.status).toBe('running');
    clock = retryAt;
    expect(await store.reserveStep('w', leaseMs)).toMatchObject({ claim: { videoId: videoA, generation: 2 } });
  });

  it('reports malformed keys as invalid input', async () => {
    await seedJob([videoA]);
    await expectStorageError(store.getJobItem(jobId, undefined as never), 'invalid_input');
    await expectStorageError(store.claimItem(jobId, undefined as never, 'w', leaseMs), 'invalid_input');
  });

  it('does not count reordered quality flags as a content change', async () => {
    await seedJob([videoA]);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA, { qualityFlags: ['a', 'b'] }));
    await store.requeueItem(jobId, videoA);
    const result = await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA, { qualityFlags: ['b', 'a'] }));
    expect(result.track.contentRevision).toBe(1);
  });

  it('fences a cancelled lease when another job claims the video', async () => {
    await seedJob([videoA]);
    const cancelled = await store.claimItem(jobId, videoA, 'w1', leaseMs);
    await store.setJobStatus(jobId, 'cancelled');
    await store.createJob({ jobId: 'job-2', channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
    await store.recordDiscoveryPage('job-2', { videos: [video(videoA)], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
    const replacement = await store.claimItem('job-2', videoA, 'w2', leaseMs);
    const saved = await store.saveTranscriptResult(replacement, track(videoA));

    await expectStorageError(store.saveTranscriptResult(cancelled, track(videoA, {
      cues: [{ text: 'Stale content', startMs: 0, endMs: null }],
    })), 'stale_claim');
    expect(await store.getTrack(videoA, 'default')).toEqual(saved.track);
  });

  it('fences a cancelled job immediately, even before another job claims the video', async () => {
    await seedJob([videoA]);
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    await store.setJobStatus(jobId, 'cancelled');
    await expectStorageError(store.saveTranscriptResult(claim, track(videoA)), 'stale_claim');
    await expectStorageError(store.renewLease(claim, leaseMs), 'stale_claim');
    expect((await store.getJobItem(jobId, videoA))?.status).toBe('pending');
  });

  it('does not requeue items of a terminal job', async () => {
    await seedJob([videoA]);
    await store.recordItemOutcome(await store.claimItem(jobId, videoA, 'w', leaseMs), { status: 'failed', error: null, retryAt: null });
    await store.setJobStatus(jobId, 'cancelled');
    await expectStorageError(store.requeueItem(jobId, videoA), 'illegal_transition');
    expect((await store.getJobItem(jobId, videoA))?.status).toBe('failed');
  });

  it('rejects illegal item and job transitions', async () => {
    await seedJob([videoA]);
    await expectStorageError(store.requeueItem(jobId, videoA), 'illegal_transition');
    const claim = await store.claimItem(jobId, videoA, 'w', leaseMs);
    await expectStorageError(store.requeueItem(jobId, videoA), 'illegal_transition');
    await expectStorageError(store.setJobStatus(jobId, 'finished'), 'illegal_transition');
    await expectStorageError(
      store.recordItemOutcome(claim, { status: 'completed' as never, error: null, retryAt: null }),
      'invalid_input',
    );
    await expectStorageError(
      store.recordItemOutcome(claim, { status: 'retryable_error', error: null, retryAt: null }),
      'invalid_input',
    );
    await store.recordItemOutcome(claim, { status: 'unavailable', error: null, retryAt: null });
    await expectStorageError(store.claimItem(jobId, videoA, 'w', leaseMs), 'illegal_transition');

    const finished = await store.setJobStatus(jobId, 'finished');
    expect(finished.status).toBe('finished');
    await expectStorageError(store.setJobStatus(jobId, 'running'), 'illegal_transition');
  });
});

describe('canonical export revisions', () => {
  async function saveInitial() {
    await seedJob([videoA]);
    return (await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA))).track;
  }

  async function refreshClaim() {
    await store.requeueItem(jobId, videoA);
    return store.claimItem(jobId, videoA, 'w', leaseMs);
  }

  it('invalidates metadata atomically, backfills on export and preserves canonical-equivalent refreshes', async () => {
    const first = await saveInitial();
    const next = video(videoA);
    next.metadata!.description = { status: 'available', text: 'Café\n\nUpdated' };
    clock += 5000;
    await store.putVideo(next);
    await reopen();
    expect((await store.getTrack(videoA, 'default'))?.hashes.content).toBeNull();
    const { hashes } = await store.exportMarkdown(videoA, 'default');
    expect(hashes.transcript).toBe(first.hashes.transcript);
    expect(hashes.metadata).not.toBe(first.hashes.metadata);
    expect(hashes.content).not.toBe(first.hashes.content);
    const changed = await store.getTrack(videoA, 'default');
    expect(changed).toEqual({ ...first, hashes, updatedAt: new Date(clock).toISOString() });
    clock += 5000;
    next.metadata!.description.text = 'Cafe\u0301\r\n\r\nUpdated';
    await store.putVideo(next);
    const extra = await store.exportMarkdown(videoA, 'default', true);
    expect(extra.hashes.content).not.toBe(hashes.content);
    expect(await store.getTrack(videoA, 'default')).toEqual(changed);
    const { track: refreshed } = await store.saveTranscriptResult(await refreshClaim(), track(videoA, {
      extractedAt: new Date(clock).toISOString(), hashes: first.hashes, sourceRevision: 'version-two',
    }));
    expect(refreshed).toMatchObject({ hashes, updatedAt: changed!.updatedAt, contentRevision: 2, sourceRevision: 'version-two' });
  });

  it('invalidates an out-of-bounds chapter even if its rendered second is unchanged', async () => {
    await saveInitial();
    const next = video(videoA);
    const chapter = { startMs: 5_250, title: 'End' };
    next.metadata!.chapters = [chapter];
    await store.putVideo(next);
    await store.exportMarkdown(videoA, 'default');
    const valid = await store.getTrack(videoA, 'default');
    expect(valid?.hashes.content).toMatch(/^sha256:/);
    chapter.startMs++;
    await store.putVideo(next);
    expect(await store.getTrack(videoA, 'default')).toEqual({
      ...valid, hashes: { content: null, metadata: null, transcript: null },
    });
    await expectStorageError(store.exportMarkdown(videoA, 'default'), 'invalid_input');
  });

  it.each(['text', 'second', 'hour'])('updates only affected domains across a %s change', async change => {
    await seedJob([videoA]);
    const long = video(videoA);
    long.metadata!.durationMs = null;
    await store.putVideo(long);
    const first = (await store.saveTranscriptResult(await store.claimItem(jobId, videoA, 'w', leaseMs), track(videoA))).track;
    const { cues } = track(videoA);
    if (change === 'text') cues[3].text = 'Changed.';
    else cues[3].startMs = change === 'second' ? 4000 : 3_600_000;
    const extractedAt = '2026-12-11T09:00:00Z';
    const { track: second } = await store.saveTranscriptResult(await refreshClaim(), track(videoA, {
      cues, extractedAt, hashes: first.hashes,
    }));
    expect(second.hashes.transcript).not.toBe(first.hashes.transcript);
    expect(second.hashes.content).not.toBe(first.hashes.content);
    expect(second.hashes.metadata === first.hashes.metadata).toBe(change !== 'hour');
    expect(second).toMatchObject({ contentRevision: 2, updatedAt: extractedAt, cues });
  });

  it('keeps the previous complete record and claim on render or digest failure', async () => {
    const first = await saveInitial();
    const claim = await refreshClaim();
    const bad = track(videoA, { cues: [{ startMs: 0, endMs: null, text: '\ud800' }] });
    await expectStorageError(store.saveTranscriptResult(claim, bad), 'invalid_input');
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(digest).mockRejectedValueOnce(new Error('synthetic'));
    await expectStorageError(store.saveTranscriptResult(claim, track(videoA)), 'transaction_failed');
    expect(await store.getTrack(videoA, 'default')).toEqual(first);
    expect((await store.getJobItem(jobId, videoA))?.status).toBe('running');
    expect((await store.saveTranscriptResult(claim, track(videoA))).track).toEqual(first);
  });

  it('rejects a stale computation on metadata change but accepts a concurrent hash backfill', async () => {
    const first = await saveInitial();
    const claim = await refreshClaim();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const next = video(videoA);
    next.metadata!.title = 'New title';
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(digest).mockImplementationOnce(async (...args) => {
      await store.putVideo(next);
      return digest(...args);
    });
    const incoming = track(videoA, { sourceRevision: 'replacement' });
    await expectStorageError(store.saveTranscriptResult(claim, incoming), 'conflict');
    expect(await store.getTrack(videoA, 'default')).toMatchObject({ cues: first.cues, sourceRevision: null });
    expect((await store.getJobItem(jobId, videoA))?.status).toBe('running');
    // A concurrent export updates only the derived cache. The same acquisition
    // must commit without a second conflict or another provider call.
    expect((await store.getTrack(videoA, 'default'))?.hashes.content).toBeNull();
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(digest).mockImplementationOnce(async (...args) => {
      await store.exportMarkdown(videoA, 'default');
      return digest(...args);
    });
    const saved = await store.saveTranscriptResult(claim, incoming);
    expect(saved.track).toMatchObject({ contentRevision: 2, sourceRevision: 'replacement' });
    expect(saved.track.hashes.metadata).not.toBe(first.hashes.metadata);
    expect(saved.track.hashes.transcript).toBe(first.hashes.transcript);

    const refresh = await refreshClaim();
    await store.putVideo(video(videoA));
    expect((await store.getTrack(videoA, 'default'))?.hashes.content).toBeNull();
    let pending: ReturnType<CorpusStore['saveTranscriptResult']> | undefined;
    // Queue the refresh read immediately before the export write. IndexedDB
    // then orders the overlapping transactions: refresh read, export write, refresh write.
    const transaction = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
      if (args[1] === 'readwrite') {
        spy.mockRestore();
        pending = store.saveTranscriptResult(refresh, track(videoA, { complete: false }));
      }
      return transaction.apply(this, args);
    });
    const exported = await store.exportMarkdown(videoA, 'default');
    const preserved = await pending;
    expect(preserved).toMatchObject({ trackWritten: false, track: { hashes: exported.hashes } });
    expect(preserved?.track).toEqual(await store.getTrack(videoA, 'default'));
  });
});
