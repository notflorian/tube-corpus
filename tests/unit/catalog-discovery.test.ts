import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CatalogDiscovery } from '../../src/providers/catalog-discovery';
import { YoutubeCatalog } from '../../src/providers/youtube-catalog';
import { openCorpusStore, type CorpusStore } from '../../src/storage/corpus-store';
import { channel, channelId, track } from '../fixtures/records';
import {
  catalogDescription,
  catalogHandle,
  catalogPublishedAt,
  catalogTitle,
  uploadsPlaylistId,
  youtubeCatalogFixture,
} from '../fixtures/youtube-catalog';

const jobId = 'synthetic-catalog';
const now = () => Date.parse('2026-12-10T14:00:00Z');
let indexedDB: IDBFactory;
let store: CorpusStore;

function discovery(fetch: typeof globalThis.fetch): CatalogDiscovery {
  const provider = new YoutubeCatalog({ apiKey: 'fixture-only', fetch, now });
  return new CatalogDiscovery(provider, store);
}

beforeEach(async () => {
  indexedDB = new IDBFactory();
  store = await openCorpusStore({ indexedDB, now });
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

describe('durable YouTube catalog discovery', () => {
  it('retains 123 unique videos and commits completion with the final page', async () => {
    const fixture = youtubeCatalogFixture();
    const write = store.recordDiscoveryPage.bind(store);
    const completedPages: number[] = [];
    vi.spyOn(store, 'recordDiscoveryPage').mockImplementation(async (id, page) => {
      if (page.complete) {
        expect((await store.getJob(id))?.discovery).toMatchObject({ cursor: 'page-3', complete: false });
        expect(await store.listJobItems(id)).toHaveLength(99);
        completedPages.push(page.videos.length);
      }
      return write(id, page);
    });

    const result = await discovery(fixture.fetch).start(catalogHandle, jobId);

    expect(result.error).toBeNull();
    expect(result.complete).toBe(true);
    expect(result.counts).toEqual({ total: 123, available: 119, unavailable: 2, restricted: 0, metadata_error: 0, live_or_upcoming: 2 });
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(new Set(result.videos.map((video) => video.videoId)).size).toBe(123);
    expect(completedPages).toHaveLength(1);
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ complete: true, cursor: null, revision: 3 });
    expect(await store.listJobItems(jobId)).toHaveLength(123);

    const uploadsRequests = fixture.requests.filter((request) => request.endpoint === 'playlistItems');
    expect(uploadsRequests.map((request) => [request.playlistId, request.pageToken, request.maxResults])).toEqual([
      [uploadsPlaylistId, null, 50],
      [uploadsPlaylistId, 'page-2', 50],
      [uploadsPlaylistId, 'page-3', 50],
    ]);
    const metadataRequests = fixture.requests.filter((request) => request.endpoint === 'videos');
    expect(metadataRequests.length).toBeGreaterThan(0);
    expect(metadataRequests.every(({ ids }) => ids.length <= 50)).toBe(true);
    expect(fixture.requests.every(({ endpoint }) => ['channels', 'playlistItems', 'videos'].includes(endpoint))).toBe(true);
    expect(await store.getChannel(channelId)).toEqual(channel);

    const regular = result.videos.find((video) => video.videoId === 'CATALOG0001');
    expect(regular).toEqual({
      videoId: 'CATALOG0001',
      channel,
      url: 'https://www.youtube.com/watch?v=CATALOG0001',
      availability: 'available',
      metadata: {
        title: catalogTitle,
        description: { status: 'available', text: catalogDescription },
        publishedAt: { value: catalogPublishedAt, precision: 'timestamp' },
        durationMs: 3_723_000,
        language: 'fr-CA',
        chapters: null,
        authors: [],
        speakers: [],
      },
    });
    const short = result.videos.find((video) => video.videoId === 'CATALOG0002');
    expect(short).toMatchObject({
      availability: 'available',
      metadata: { description: { status: 'available', text: '' }, durationMs: 30_000, language: 'und' },
    });
    expect(short?.liveState).toBeUndefined();
    expect(result.videos.find((video) => video.videoId === 'CATALOG0003')).toMatchObject({ availability: 'available', liveState: 'archived' });
    expect(result.videos.find((video) => video.videoId === 'CATALOG0004')).toMatchObject({ availability: 'live_or_upcoming', liveState: 'live' });
    expect(result.videos.find((video) => video.videoId === 'CATALOG0005')).toMatchObject({ availability: 'live_or_upcoming', liveState: 'upcoming' });
    expect((await store.listJobItems(jobId, 'deferred_live')).map((item) => item.videoId)).toEqual(['CATALOG0004', 'CATALOG0005']);
    expect(result.videos.filter((video) => video.availability === 'unavailable').map((video) => video.videoId).sort()).toEqual(['CATALOG0006', 'CATALOG0123']);
    expect(await store.getJobItem(jobId, 'CATALOG0006')).toMatchObject({ status: 'unavailable', retryAt: null });
    expect(result.videos.find((video) => video.videoId === 'CATALOG0007')).toMatchObject({
      availability: 'available',
      metadata: { description: { status: 'unavailable' }, durationMs: null, publishedAt: null, language: 'und' },
    });
  });

  it('resumes from the committed cursor after reopening IndexedDB', async () => {
    const fixture = youtubeCatalogFixture();
    const interrupted = await discovery(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.searchParams.get('pageToken') === 'page-2') throw new TypeError('Synthetic network interruption');
      return fixture.fetch(input, init);
    }).start(catalogHandle, jobId);

    expect(interrupted).toMatchObject({ complete: false, error: { code: 'network' }, counts: { total: 50 } });
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-2', complete: false, revision: 1 });
    const firstItem = await store.getJobItem(jobId, 'CATALOG0001');
    store.close();
    store = await openCorpusStore({ indexedDB, now });
    expect(await store.getJobItem(jobId, 'CATALOG0001')).toEqual(firstItem);
    expect(await store.getVideo('CATALOG0001')).toMatchObject({ metadata: { title: catalogTitle } });

    const resumedFixture = youtubeCatalogFixture();
    const resumed = await discovery(resumedFixture.fetch).resume(jobId);
    expect(resumed).toMatchObject({ complete: true, error: null, counts: { total: 123 } });
    expect(resumedFixture.requests.filter(({ endpoint }) => endpoint === 'playlistItems').map(({ pageToken }) => pageToken)).toEqual(['page-2', 'page-3']);
    expect(await store.getJobItem(jobId, 'CATALOG0001')).toEqual(firstItem);
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: null, complete: true, revision: 3 });
  });

  it('recovers an expired cursor by scanning from page one without resetting completed items', async () => {
    const fixture = youtubeCatalogFixture();
    const expired: typeof fetch = async (input, init) => {
      if (new URL(String(input)).searchParams.get('pageToken') === 'page-2') {
        return Response.json({ error: { errors: [{ reason: 'invalidPageToken' }] } }, { status: 400 });
      }
      return fixture.fetch(input, init);
    };
    const broken = await discovery(expired).start(catalogHandle, jobId);
    expect(broken).toMatchObject({ complete: false, error: { code: 'invalid_page_token' }, counts: { total: 50 } });
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-2', revision: 1 });
    await store.setJobStatus(jobId, 'running');
    const claim = await store.claimItem(jobId, 'CATALOG0001', 'catalog-test', 60_000);
    const saved = await store.saveTranscriptResult(claim, track('CATALOG0001'));

    const renewedFixture = youtubeCatalogFixture({ includeNewUpload: true });
    const recovered = await discovery(renewedFixture.fetch).resume(jobId, { restart: true });
    expect(recovered).toMatchObject({ complete: true, error: null, counts: { total: 124 } });
    expect(renewedFixture.requests.find(({ endpoint }) => endpoint === 'playlistItems')?.pageToken).toBeNull();
    expect(await store.getJobItem(jobId, 'CATALOG0001')).toEqual(saved.item);
    expect(await store.getTrack('CATALOG0001', 'default')).toEqual(saved.track);
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: null, revision: 5, complete: true });
  });

  it('rejects a cycle back to a previously consumed cursor after reopening', async () => {
    const fixture = youtubeCatalogFixture();
    const broken = await discovery(async (input, init) => {
      if (new URL(String(input)).searchParams.get('pageToken') === 'page-3') throw new TypeError('Synthetic disconnect');
      return fixture.fetch(input, init);
    }).start(catalogHandle, jobId);
    expect(broken).toMatchObject({ complete: false, counts: { total: 99 } });
    store.close();
    store = await openCorpusStore({ indexedDB, now });

    const resumedFixture = youtubeCatalogFixture();
    const resumed = await discovery(async (input, init) => {
      const response = await resumedFixture.fetch(input, init);
      return new URL(String(input)).searchParams.get('pageToken') === 'page-3'
        ? Response.json({ ...await response.json(), nextPageToken: 'page-2' })
        : response;
    }).resume(jobId);
    expect(resumed).toMatchObject({ complete: false, error: { code: 'repeated_page_token' }, counts: { total: 99 } });
    expect(resumedFixture.requests.map(({ endpoint }) => endpoint)).toEqual(['channels', 'playlistItems']);
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-3', revision: 2, complete: false });
  });

  it.each([
    ['authorization', 401, 'authError'],
    ['quota_exceeded', 403, 'quotaExceeded'],
    ['rate_limited', 429, 'rateLimitExceeded'],
  ] as const)('leaves the cursor unchanged on %s', async (code, status, reason) => {
    const fixture = youtubeCatalogFixture();
    const result = await discovery(async (input, init) => {
      if (new URL(String(input)).searchParams.get('pageToken') === 'page-2') {
        return Response.json({ error: { errors: [{ reason }] } }, { status, headers: { 'Retry-After': '60' } });
      }
      return fixture.fetch(input, init);
    }).start(catalogHandle, jobId);

    expect(result).toMatchObject({ complete: false, error: { code, retryAt: now() + 60_000 }, counts: { total: 50 } });
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-2', revision: 1, complete: false });
  });

  it.each(['cancelled', 'timeout'] as const)('leaves the committed page available on %s', async (code) => {
    const controller = new AbortController();
    const fixture = youtubeCatalogFixture();
    const provider = new YoutubeCatalog({
      apiKey: 'fixture-only',
      timeoutMs: 100,
      fetch: async (input, init) => {
        if (new URL(String(input)).searchParams.get('pageToken') === 'page-2') {
          if (code === 'cancelled') controller.abort();
          return new Promise(() => {});
        }
        return fixture.fetch(input, init);
      },
    });
    const result = await new CatalogDiscovery(provider, store).start(catalogHandle, jobId, { signal: controller.signal });

    expect(result).toMatchObject({ complete: false, error: { code }, counts: { total: 50 } });
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-2', revision: 1, complete: false });
  });

  it('rolls back the final page when its checkpoint write fails', async () => {
    const put = IDBObjectStore.prototype.put;
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'jobs' && args[0].discovery?.complete) throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      return put.apply(this, args);
    });
    const result = await discovery(youtubeCatalogFixture().fetch).start(catalogHandle, jobId);
    expect(result).toMatchObject({ complete: false, error: { code: 'storage' }, counts: { total: 99 } });
    expect(await store.getVideo('CATALOG0123')).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: 'page-3', revision: 2, complete: false });

    fault.mockRestore();
    const resumed = await discovery(youtubeCatalogFixture().fetch).resume(jobId);
    expect(resumed).toMatchObject({ complete: true, error: null, counts: { total: 123 } });
  });

  it('returns a stale checkpoint error when another worker restarts during a request', async () => {
    const fixture = youtubeCatalogFixture();
    const result = await discovery(async (input, init) => {
      if (new URL(String(input)).searchParams.get('pageToken') === 'page-2') {
        await store.restartDiscovery(jobId, { cursor: 'page-2', revision: 1 });
      }
      return fixture.fetch(input, init);
    }).start(catalogHandle, jobId);

    expect(result).toMatchObject({ complete: false, error: { code: 'stale_discovery' }, counts: { total: 50 } });
    expect(await store.getVideo('CATALOG0051')).toBeUndefined();
    expect((await store.getJob(jobId))?.discovery).toMatchObject({ cursor: null, revision: 2, complete: false });
  });

  it('imports an explicit Shorts URL as a canonical video without scanning uploads', async () => {
    const fixture = youtubeCatalogFixture();

    const result = await discovery(fixture.fetch).importVideo('https://www.youtube.com/shorts/CATALOG0002');

    expect(result).toMatchObject({
      videoId: 'CATALOG0002',
      url: 'https://www.youtube.com/watch?v=CATALOG0002',
      channel,
      availability: 'available',
    });
    expect(await store.getVideo('CATALOG0002')).toEqual(result);
    expect(fixture.requests.filter(({ endpoint }) => endpoint === 'videos').map(({ ids }) => ids)).toEqual([['CATALOG0002']]);
    expect(fixture.requests.some(({ endpoint }) => endpoint === 'playlistItems')).toBe(false);
  });

  it('adds newly published videos without resetting a transcript or dropping prior metadata', async () => {
    const provider = discovery(youtubeCatalogFixture().fetch);
    const initial = await provider.start(catalogHandle, jobId);
    expect(initial.complete).toBe(true);
    const preservedVideo = await store.getVideo('CATALOG0001');
    await store.setJobStatus(jobId, 'running');
    const claim = await store.claimItem(jobId, 'CATALOG0001', 'catalog-test', 60_000);
    const saved = await store.saveTranscriptResult(claim, track('CATALOG0001'));

    const updatedFixture = youtubeCatalogFixture({ includeNewUpload: true, omitted: ['CATALOG0001'] });
    const rescanned = await discovery(updatedFixture.fetch).start(channelId, 'synthetic-rescan');

    expect(rescanned).toMatchObject({ complete: true, error: null, counts: { total: 124 } });
    expect(await store.getJobItem('synthetic-rescan', 'CATALOG0124')).toMatchObject({ status: 'pending' });
    expect(await store.getJobItem(jobId, 'CATALOG0001')).toEqual(saved.item);
    expect(await store.getTrack('CATALOG0001', 'default')).toEqual(saved.track);
    expect(await store.getVideo('CATALOG0001')).toEqual({ ...preservedVideo, availability: 'unavailable' });
  });
});
