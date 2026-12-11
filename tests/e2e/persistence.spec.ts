import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { build } from 'vite';
import type * as CatalogTestModule from '../fixtures/browser-catalog';
import { channel, track, video } from '../fixtures/records';

declare global {
  var TubeCorpusStorage: typeof CatalogTestModule;
}

const extensionPath = resolve('dist');
let storageBundle: string;
let profileDir: string;

// Evaluate the test bundle in an extension page to exercise Chromium's actual IndexedDB.
test.beforeAll(async () => {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: { entry: resolve('tests/fixtures/browser-catalog.ts'), formats: ['iife'], name: 'TubeCorpusStorage' },
    },
  });
  const [{ output: [chunk] }] = Array.isArray(output) ? output : [output as never];
  storageBundle = (chunk as { code: string }).code;
});

test.beforeEach(async () => {
  profileDir = await mkdtemp(join(tmpdir(), 'tube-corpus-profile-'));
});

test.afterEach(async () => {
  await rm(profileDir, { recursive: true, force: true });
});

async function launch(): Promise<{ context: BrowserContext; extensionId: string; page: Page }> {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).hostname;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/dashboard.html`);
  await page.evaluate(storageBundle);
  return { context, extensionId, page };
}

test('records and completed results survive a browser restart with the same profile', async () => {
  const fixtures = { channel, video: video('EXAMPLE0001'), track: track('EXAMPLE0001') };

  const first = await launch();
  const written = await first.page.evaluate(async ({ channel, video, track }) => {
    const store = await TubeCorpusStorage.openCorpusStore({ indexedDB, now: () => Date.parse('2026-12-10T14:00:00Z') });
    await store.putChannel(channel);
    await store.createJob({ jobId: 'job-1', channelId: channel.channelId, status: 'running', options: { preferredLanguages: ['fr'], refreshCompleted: false } });
    await store.recordDiscoveryPage('job-1', { videos: [video], expectedRevision: 0, expectedCursor: null, cursor: 'page-2', complete: false });
    const claim = await store.claimItem('job-1', video.videoId, 'worker-1', 60_000);
    const result = await store.saveTranscriptResult(claim, track);
    store.close();
    return result;
  }, fixtures);
  await first.context.close();

  const second = await launch();
  expect(second.extensionId).toBe(first.extensionId);
  const reread = await second.page.evaluate(async ({ videoId }) => {
    const store = await TubeCorpusStorage.openCorpusStore({ indexedDB });
    const state = {
      job: await store.getJob('job-1'),
      item: await store.getJobItem('job-1', videoId),
      track: await store.getTrack(videoId, 'default'),
      video: await store.getVideo(videoId),
    };
    store.close();
    return state;
  }, fixtures.video);
  await second.context.close();

  expect(reread.job?.discovery).toMatchObject({ cursor: 'page-2', complete: false, revision: 1 });
  expect(reread.item).toEqual(written.item);
  expect(reread.item?.status).toBe('completed');
  expect(reread.track).toEqual(written.track);
  expect(reread.track?.cues).toEqual(fixtures.track.cues);
  expect(reread.video).toEqual(fixtures.video);
});

test('Chromium IndexedDB grants one concurrent claim across jobs and rolls back failed results', async () => {
  const { context, page } = await launch();
  const outcome = await page.evaluate(async ({ channel, video, track }) => {
    const store = await TubeCorpusStorage.openCorpusStore({ indexedDB });
    await store.putChannel(channel);
    const jobs = ['job-1', 'job-2'];
    for (const jobId of jobs) {
      await store.createJob({ jobId, channelId: channel.channelId, status: 'running', options: { preferredLanguages: [], refreshCompleted: false } });
      await store.recordDiscoveryPage(jobId, { videos: [video], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true });
    }

    const claims = await Promise.allSettled(jobs.map((jobId) => store.claimItem(jobId, video.videoId, jobId, 60_000)));
    const owned = claims.flatMap((claim) => (claim.status === 'fulfilled' ? [claim.value] : []));
    const conflicts = claims.flatMap((claim) => (claim.status === 'rejected' ? [(claim.reason as { code: string }).code] : []));
    const otherJob = jobs.find((jobId) => jobId !== owned[0].jobId)!;
    const next = await store.claimNextItem(otherJob, 'next-worker', 60_000);

    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'jobItems') throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      return put.apply(this, args);
    };
    const failure = await store.saveTranscriptResult(owned[0], track).catch((error: { code: string }) => error.code);
    IDBObjectStore.prototype.put = put;

    const state = {
      owners: owned.length,
      conflicts,
      next,
      failure,
      track: await store.getTrack(video.videoId, 'default') ?? null,
      status: (await store.getJobItem(owned[0].jobId, video.videoId))?.status,
    };
    store.close();
    return state;
  }, { channel, video: video('EXAMPLE0001'), track: track('EXAMPLE0001') });
  await context.close();

  expect(outcome).toEqual({
    owners: 1,
    conflicts: ['lease_conflict'],
    next: null,
    failure: 'quota_exceeded',
    track: null,
    status: 'running',
  });
});

test('resumes catalog pagination after restarting Chromium with the same profile', async () => {
  const first = await launch();
  try {
    const interrupted = await first.page.evaluate(async () => {
      const { CatalogDiscovery, YoutubeCatalog, openCorpusStore, youtubeCatalogFixture } = TubeCorpusStorage;
      const store = await openCorpusStore({ indexedDB });
      const fixture = youtubeCatalogFixture();
      const provider = new YoutubeCatalog({
        apiKey: 'fixture-only',
        fetch: async (input, init) => {
          if (new URL(String(input)).searchParams.get('pageToken') === 'page-2') throw new TypeError('Synthetic disconnect');
          return fixture.fetch(input, init);
        },
      });
      const result = await new CatalogDiscovery(provider, store).start('@synthetic', 'browser-catalog');
      const job = await store.getJob('browser-catalog');
      store.close();
      return { complete: result.complete, error: result.error?.code, total: result.counts.total, cursor: job?.discovery.cursor };
    });
    expect(interrupted).toEqual({ complete: false, error: 'network', total: 50, cursor: 'page-2' });
  } finally {
    await first.context.close();
  }

  const second = await launch();
  try {
    expect(second.extensionId).toBe(first.extensionId);
    const resumed = await second.page.evaluate(async () => {
      const { CatalogDiscovery, YoutubeCatalog, openCorpusStore, youtubeCatalogFixture } = TubeCorpusStorage;
      const store = await openCorpusStore({ indexedDB });
      const fixture = youtubeCatalogFixture();
      const provider = new YoutubeCatalog({ apiKey: 'fixture-only', fetch: fixture.fetch });
      const result = await new CatalogDiscovery(provider, store).resume('browser-catalog');
      const pages = fixture.requests.filter(({ endpoint }) => endpoint === 'playlistItems').map(({ pageToken }) => pageToken);
      store.close();
      return { complete: result.complete, error: result.error?.code ?? null, total: result.counts.total, pages };
    });
    expect(resumed).toEqual({ complete: true, error: null, total: 123, pages: ['page-2', 'page-3'] });
  } finally {
    await second.context.close();
  }
});
