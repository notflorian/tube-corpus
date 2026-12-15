import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoordinator } from '../../src/background/coordinator';
import type { TranscriptTrackInput, VideoAvailability } from '../../src/domain/records';
import { exportCollection, singleDocument } from '../../src/export/collection';
import { JobRunner } from '../../src/jobs/runner';
import type { CaptionProvider, CaptionResult } from '../../src/providers/caption-contract';
import { CatalogDiscovery } from '../../src/providers/catalog-discovery';
import { CatalogError } from '../../src/providers/catalog-error';
import { YoutubeCaptionProvider } from '../../src/providers/youtube-captions';
import { YoutubeCatalog, type CatalogProvider } from '../../src/providers/youtube-catalog';
import { openCorpusStore, type CorpusStore } from '../../src/storage/corpus-store';
import { channel, channelId, otherChannelId, track, video } from '../fixtures/records';
import { catalogVideoId as id, uploadsPlaylistId, youtubeCatalogFixture } from '../fixtures/youtube-catalog';

const options = { provider: 'synthetic' as const, preferredLanguages: ['fr'], refreshCompleted: false };
const job = 'scan';
const first = id(1);
const second = id(2);

function success(videoId: string, changes: Partial<TranscriptTrackInput> = {}): CaptionResult {
  return {
    status: 'success', evidence: 'authorized_import', track: track(videoId, changes),
    selection: {
      requestedLanguage: null, actualLanguage: changes.language ?? 'fr', reason: 'original_language', match: 'exact', fallback: false,
    },
  };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

let db: IDBFactory;
let clock: number;
let store: CorpusStore;
let runner: JobRunner;
let pages: string[][];
const now = () => clock;
const acquire = vi.fn<CaptionProvider['acquire']>();
const calls = () => acquire.mock.calls.map(([{ videoId }]) => videoId);
const catalog: CatalogProvider = {
  async resolveChannel() { return { channel, uploadsPlaylistId }; },
  async listUploads(_, cursor) {
    const index = Number(cursor);
    return { videoIds: pages[index], nextCursor: index + 1 < pages.length ? String(index + 1) : null };
  },
  async getVideos(_, ids) { return ids.map(videoId => video(videoId)); },
  async resolveVideo(input) { return video(input); },
};

function worker(connection: CorpusStore, timeoutMs = 20_000) {
  return new JobRunner({ store: connection, catalog, providers: { synthetic: { acquire } }, now, timeoutMs });
}

async function restart() {
  store.close();
  store = await openCorpusStore({ indexedDB: db, now });
  runner = worker(store);
}

async function discover() {
  await runner.start(job, channelId, options);
  await runner.step();
}

async function finish(jobId = job) {
  for (let remaining = 120; remaining > 0; remaining--) {
    if ((await store.getJob(jobId))?.status === 'finished') return runner.progress(jobId);
    await runner.step();
  }
  throw new Error('Job did not finish within the expected number of steps.');
}

beforeEach(async () => {
  clock = Date.parse('2026-12-10T14:00:00Z');
  db = new IDBFactory();
  store = await openCorpusStore({ indexedDB: db, now });
  runner = worker(store);
  pages = [[first]];
  acquire.mockReset().mockImplementation(async ({ videoId }) => success(videoId));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  store.close();
});

describe('durable sequential acquisition', () => {
  it('resumes 100 unique uploads after 37 commits, including a restart between overlapping pages', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => id(i + 1));
    pages = [ids.slice(0, 50), ids.slice(49, 99), ids.slice(99)];
    const list = vi.spyOn(catalog, 'listUploads');
    await discover();
    expect(await runner.progress(job)).toMatchObject({ discovered: 50, discoveryComplete: false, limited: false });
    await restart();
    await runner.step();
    await runner.step();
    expect(list.mock.calls.map(([, cursor]) => cursor)).toEqual([null, '1', '2']);
    for (let i = 0; i < 37; i++) await runner.step();
    expect(await runner.progress(job)).toMatchObject({ discovered: 100, counts: { completed: 37, pending: 63 } });
    expect(acquire).toHaveBeenCalledTimes(37);
    await restart();
    expect(await finish()).toMatchObject({ allSuccessful: true, discoveryComplete: true, counts: { completed: 100 } });
    expect(calls().sort()).toEqual(ids);
    expect(await store.listJobItems(job)).toHaveLength(100);
    expect(await store.listVideosByChannel(channelId)).toHaveLength(100);
    for (const videoId of ids) expect(await store.listTracksByVideo(videoId)).toHaveLength(1);
  });

  it('serializes competing starts and wake-ups across independent connections with multiple pending videos', async () => {
    pages = [[first, second]];
    const connection = await openCorpusStore({ indexedDB: db, now });
    const peer = worker(connection);
    const entered = gate();
    const release = gate();
    let active = 0;
    let peak = 0;
    acquire.mockImplementation(async ({ videoId }) => {
      peak = Math.max(peak, ++active);
      entered.open();
      if (videoId === first) await release.wait;
      active--;
      return success(videoId);
    });
    try {
      await Promise.all([runner.start(job, channelId, options), peer.start(job, channelId, options)]);
      await runner.step();
      const processing = peer.step();
      await entered.wait;
      await Promise.all([runner.step(), peer.step(), runner.step()]);
      expect(calls()).toEqual([first]);
      expect((await runner.progress(job)).counts).toMatchObject({ running: 1, pending: 1 });
      release.open();
      await processing;
      await finish();
      expect(calls()).toEqual([first, second]);
      expect(peak).toBe(1);
    } finally {
      release.open();
      connection.close();
    }
  });

  it('keeps global ownership across jobs with disjoint inventories', async () => {
    await discover();
    pages = [[second]];
    await runner.start('another', channelId, options);
    // The status index visits the lexically earlier job first.
    await runner.step();
    await runner.pause('another');
    const entered = gate();
    const release = gate();
    acquire.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return success(first);
    });
    const processing = runner.step();
    await entered.wait;
    await runner.resume('another');
    const peer = worker(store);
    await peer.step();
    expect(calls()).toEqual([first]);
    release.open();
    await processing;
    await finish('another');
    expect(calls()).toEqual([first, second]);
  });

  it('renews the global reservation with its item and cannot revive a superseded generation', async () => {
    await discover();
    const reservation = await store.reserveStep('owner', 1_000);
    if (!('claim' in reservation) || !reservation.claim) throw new Error('Expected an item claim');
    clock += 500;
    const renewed = await store.renewLease(reservation.claim, 1_000);
    clock += 500;
    expect(await store.reserveStep('peer', 1_000)).toEqual({ wakeAt: renewed.expiresAt });
    clock = renewed.expiresAt;
    for (const code of ['timeout', 'network', 'storage']) {
      await expect(store.setJobStatus(job, 'paused', { code, detail: null },
        { lease: reservation.lease })).rejects.toMatchObject({ code: 'stale_claim' });
    }
    const reclaimed = await store.reserveStep('owner', 1_000);
    expect(reclaimed).toMatchObject({ claim: { videoId: first, generation: 2 } });
    await expect(store.renewLease(renewed, 5_000)).rejects.toMatchObject({ code: 'stale_claim' });
    await expect(store.setJobStatus(job, 'paused', { code: 'restricted', detail: null },
      { lease: reservation.lease })).rejects.toMatchObject({ code: 'stale_claim' });
    await store.releaseStep(reservation.lease);
    expect(await store.reserveStep('peer', 1_000)).toEqual({ wakeAt: clock + 1_000 });
  });

  it('reclaims a dead worker without charging a transient attempt and fences its late response', async () => {
    await discover();
    const entered = gate();
    const release = gate();
    acquire.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return success(first, { sourceRevision: 'stale' });
    });
    const processing = runner.step();
    await entered.wait;
    const item = await store.getJobItem(job, first);
    const connection = await openCorpusStore({ indexedDB: db, now });
    try {
      const peer = worker(connection);
      clock = item!.lease!.expiresAt;
      acquire.mockResolvedValueOnce({ status: 'transient' }).mockResolvedValueOnce({ status: 'timeout' });
      await peer.step();
      expect(await store.getJobItem(job, first)).toMatchObject({ status: 'retryable_error', retryAt: clock + 1_000 });
      clock += 1_000;
      await peer.step();
      expect(await store.getJobItem(job, first)).toMatchObject({ status: 'retryable_error', retryAt: clock + 2_000 });
      clock += 2_000;
      await peer.step();
      release.open();
      await processing;
      expect(await store.getJobItem(job, first)).toMatchObject({ status: 'completed', generation: 4 });
      expect(await store.getTrack(first, 'default')).toMatchObject({ sourceRevision: null, contentRevision: 1 });
      expect(acquire).toHaveBeenCalledTimes(4);
    } finally {
      release.open();
      connection.close();
    }
  });

  it('rolls back a refreshed track if the completion checkpoint fails', async () => {
    await discover();
    await finish();
    const original = await store.getTrack(first, 'default');
    await runner.start('refresh', channelId, { ...options, refreshCompleted: true });
    await runner.step();
    acquire.mockResolvedValueOnce(success(first, { sourceRevision: 'replacement' }));
    const put = IDBObjectStore.prototype.put;
    let attempted = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'jobItems' && args[0].status === 'completed') {
        attempted = true;
        throw new DOMException('Synthetic failure', 'QuotaExceededError');
      }
      return put.apply(this, args);
    });
    await runner.step();
    expect(attempted).toBe(true);
    expect(await store.getTrack(first, 'default')).toEqual(original);
    expect(await runner.progress('refresh')).toMatchObject({ status: 'paused', counts: { completed: 0, pending: 1 } });
  });
});

describe('cooperative controls', () => {
  it('keeps peer coordinators out until an aborted acquisition finishes cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await discover();
    const entered = gate();
    const cleanup = gate();
    let active = 0;
    let peak = 0;
    acquire.mockImplementation(async ({ videoId }, _, signal) => {
      peak = Math.max(peak, ++active);
      if (!signal.aborted && acquire.mock.calls.length === 1) {
        entered.open();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        await cleanup.wait;
      }
      active--;
      return success(videoId);
    });
    const connections: CorpusStore[] = [];
    const settled = gate();
    const messages = vi.fn();
    const event = { addListener: vi.fn() };
    vi.stubGlobal('indexedDB', db);
    vi.spyOn(Date, 'now').mockImplementation(now);
    vi.stubGlobal('chrome', {
      runtime: { id: 'test', getURL: String, onMessage: { addListener: messages }, onInstalled: event, onStartup: event },
      alarms: {
        create(name: string, { when }: { when: number }) {
          if (name === 'channel-step' && when === clock) settled.open();
        },
        clear: vi.fn(), onAlarm: event,
      },
      action: { onClicked: event },
    });
    let locked = false;
    vi.stubGlobal('navigator', { locks: {
      async request(_name: string, _options: unknown, run: (lock: object | null) => Promise<void>) {
        if (_name === 'job-command') return run({});
        if (locked) return run(null);
        locked = true;
        try { await run({}); } finally { locked = false; }
      },
    } });
    const coordinator = () => {
      installCoordinator(connection => {
        connections.push(connection);
        return worker(connection);
      }, 'synthetic', () => true);
      const receive = messages.mock.lastCall![0];
      return (action: string) => new Promise(resolve =>
        receive({ type: 'jobs', action, jobId: job }, { id: 'test', url: 'dashboard.html' }, resolve));
    };
    const owner = coordinator();
    const peer = coordinator();
    const processing = owner('wake');
    try {
      await entered.wait;
      await owner('pause');
      await peer('resume');
      await Promise.all([peer('wake'), owner('wake')]);
      expect(peak).toBe(1);
      expect(calls()).toEqual([first]);
      await vi.advanceTimersByTimeAsync(1_100);
      await settled.wait;
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([peer('wake'), owner('wake')]);
      expect(peak).toBe(1);
      expect(calls()).toEqual([first]);
      cleanup.open();
      await processing;
      await peer('wake');
      expect(calls()).toEqual([first, first]);
      expect(peak).toBe(1);
      expect((await runner.progress(job)).counts.completed).toBe(1);
    } finally {
      cleanup.open();
      await processing;
      for (const connection of connections) connection.close();
    }
  });

  it('pauses before acquisition and permits a selective retry without resetting other outcomes', async () => {
    pages = [[first, second]];
    await discover();
    await runner.pause(job);
    await restart();
    await runner.step();
    expect(acquire).not.toHaveBeenCalled();
    await runner.resume(job);
    acquire.mockResolvedValueOnce({ status: 'no_captions' });
    await runner.step();
    await runner.retry(job, first);
    await finish();
    expect(calls()).toEqual([first, first, second]);
  });

  it.each(['pause', 'cancel'] as const)('aborts on %s and leaves the inventory recoverable', async action => {
    pages = [[first, second]];
    await discover();
    const entered = gate();
    const release = gate();
    acquire.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return success(first);
    });
    const processing = runner.step();
    await entered.wait;
    await runner[action](job);
    expect(acquire.mock.calls[0][2].aborted).toBe(true);
    release.open();
    await processing;
    await runner.step();
    expect(calls()).toEqual([first]);
    expect(await store.listTracksByVideo(first)).toEqual([]);
    expect(await runner.progress(job)).toMatchObject({
      status: action === 'cancel' ? 'cancelled' : 'paused', counts: { pending: 2, running: 0 },
    });
    if (action === 'pause') await runner.resume(job);
    else await runner.start('recovery', channelId, options);
    expect((await finish(action === 'pause' ? job : 'recovery')).allSuccessful).toBe(true);
    expect(calls()).toEqual([first, first, second]);
  });

  it.each(['pause', 'cancel'] as const)('fences settlement after %s even when the response has arrived', async action => {
    await discover();
    const entered = gate();
    const release = gate();
    const save = store.saveTranscriptResult.bind(store);
    vi.spyOn(store, 'saveTranscriptResult').mockImplementationOnce(async (...args) => {
      entered.open();
      await release.wait;
      return save(...args);
    });
    const processing = runner.step();
    await entered.wait;
    await runner[action](job);
    if (action === 'pause') await runner.resume(job);
    release.open();
    await processing;
    expect(await store.listTracksByVideo(first)).toEqual([]);
    expect(await store.getJobItem(job, first)).toMatchObject({ status: 'pending', lease: null });
  });

  it.each([0, 60_001])('only extends the cooldown after pause and resume with %i ms elapsed', async elapsed => {
    await discover();
    const entered = gate();
    const release = gate();
    acquire.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return { status: 'rate_limited', retryAfterMs: 60_000 };
    });
    const processing = runner.step();
    await entered.wait;
    await runner.pause(job);
    await runner.resume(job);
    expect(await worker(store).step()).toBe(clock + 60_000);
    clock += elapsed;
    release.open();
    await processing;
    expect(await runner.progress(job)).toMatchObject({ status: 'running', error: null, retryAt: clock + 60_000 });
    await store.extendCooldown(job, clock + 5_000);
    await restart();
    expect(await runner.step()).toBe(clock + 60_000);
    expect(calls()).toEqual([first]);
  });
});

describe.each(['catalog', 'synthetic'] as const)('late %s restriction beyond abort grace', scope => {
  it.each([
    ['pause and resume', 'rate_limited', 0],
    ['pause and resume', 'rate_limited', 90_000],
    ['timeout', 'rate_limited', 0],
    ['timeout', 'rate_limited', 90_000],
    ['timeout', 'auth_required', 0],
    ['expired timeout', 'auth_required', 0],
    ['expired timeout', 'rate_limited', 90_000],
    ['expired rollback', 'rate_limited', 0],
    ['storage rollback', 'rate_limited', 0],
    ['pause after timeout', 'rate_limited', 0],
    ['third timeout', 'auth_required', 0],
    ...(scope === 'synthetic' ? [
      ['selective retry', 'restricted', 0],
      ['selective retry', 'auth_required', 0],
    ] as const : []),
    ['cancel', 'rate_limited', 0],
    ['superseded timeout', 'rate_limited', 0],
  ] as const)('handles %s then %s with %i ms already imposed', async (scenario, reason, prior) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timeout = reason === 'auth_required' ? 59_999 : 100;
    runner = worker(store, timeout);
    const entered = gate();
    const release = gate();
    const resolve = vi.spyOn(catalog, 'resolveChannel');
    const delay = reason === 'rate_limited' ? 60_000 : 0;
    const catalogCode = reason === 'rate_limited' ? reason : 'authorization';
    const expired = scenario === 'expired timeout' || scenario === 'expired rollback';
    const rollback = scenario === 'storage rollback' || scenario === 'expired rollback';
    const requeued = scenario === 'selective retry';
    const exhausted = scenario === 'third timeout' || requeued;
    if (requeued) pages = [[first, second]];
    await runner.start(job, channelId, options);
    if (scope === 'synthetic') await runner.step();
    if (exhausted) {
      for (const backoff of [1_000, 2_000]) {
        if (scope === 'catalog') resolve.mockRejectedValueOnce(new CatalogError('network'));
        else acquire.mockResolvedValueOnce({ status: 'transient' });
        await runner.step();
        clock += backoff;
      }
    }
    if (scope === 'catalog') {
      resolve.mockImplementationOnce(async () => {
        entered.open();
        await release.wait;
        throw new CatalogError(catalogCode, delay ? clock + delay : null);
      });
    } else {
      acquire.mockImplementationOnce(async () => {
        entered.open();
        await release.wait;
        return { status: reason, retryAfterMs: delay || undefined };
      });
    }
    const processing = runner.step();
    await entered.wait;
    if (scenario === 'pause and resume') {
      await runner.pause(job);
      await runner.resume(job);
    }
    clock += expired ? 70_000 : timeout;
    await vi.advanceTimersByTimeAsync(timeout);
    clock += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    await processing;
    if (requeued) {
      expect(await store.getJobItem(job, first)).toMatchObject({ status: 'failed', failures: 3 });
      await runner.retry(job, first);
    }
    if (scenario === 'pause after timeout') {
      await runner.pause(job);
      await runner.resume(job);
    }
    if (scenario === 'cancel') await runner.cancel(job);
    if (scenario === 'superseded timeout') {
      clock += 1_000;
      if (scope === 'catalog') resolve.mockRejectedValueOnce(new CatalogError('timeout'));
      else acquire.mockResolvedValueOnce({ status: 'timeout' });
      await worker(store).step();
    }
    if (prior) await store.extendCooldown(job, clock + prior, scope === 'catalog');
    const deadline = delay ? clock + Math.max(prior, delay) : null;
    const checkpoint = await store.snapshot(job);
    const attempts = exhausted ? 3 : scenario === 'superseded timeout' ? 2 : 1;
    const requests = scope === 'catalog' ? [attempts, 0] : [1, attempts];
    if (rollback) {
      const put = IDBObjectStore.prototype.put;
      const writes = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'jobs') {
          writes.mockRestore();
          throw new DOMException('Synthetic failure', 'QuotaExceededError');
        }
        return put.apply(this, args);
      });
    }
    release.open();
    await runner.waitForCleanup();
    await restart();
    if (scenario === 'timeout' || expired || exhausted || rollback) {
      expect(checkpoint.job.error?.code).toBe(expired ? undefined : 'timeout');
      const code = scope === 'catalog' ? catalogCode : reason;
      expect(await runner.progress(job)).toMatchObject({
        status: reason === 'auth_required' ? 'auth_required' : 'paused',
        error: { code: rollback ? 'storage' : code }, retryAt: deadline,
        counts: { pending: scope === 'catalog' ? 0 : pages[0].length, running: 0 },
      });
      const { job: paused, items } = await store.snapshot(job);
      if (requeued) expect(items[0]).toMatchObject({ videoId: first, status: 'pending', error: null, retryAt: null, failures: 0 });
      const failures = scope === 'catalog' ? paused.discovery.failures : items[0].failures;
      expect(failures).toBe(expired ? undefined : scenario === 'third timeout' ? 2 : 0);
      expect(await runner.step()).toBeNull();
      clock += 100_000;
      expect(await runner.step()).toBeNull();
      expect([resolve.mock.calls.length, acquire.mock.calls.length]).toEqual(requests);
      await runner.resume(job);
      expect((await finish()).allSuccessful).toBe(true);
      if (requeued) expect(calls()).toEqual([first, first, first, first, second]);
    } else {
      expect(await store.snapshot(job)).toEqual({ ...checkpoint, retryAt: scenario === 'cancel' ? null : deadline });
      if (scenario === 'pause and resume' || scenario === 'pause after timeout') {
        expect(checkpoint.job).toMatchObject({ status: 'running', error: null });
        expect(await runner.step()).toBe(deadline);
      }
      expect([resolve.mock.calls.length, acquire.mock.calls.length]).toEqual(requests);
    }
  });
});

describe('retry and restriction handling', () => {
  it.each(['catalog', 'synthetic'] as const)('discards an expired %s success before recovery', async scope => {
    await runner.start(job, channelId, options);
    if (scope === 'catalog') {
      vi.spyOn(catalog, 'getVideos').mockImplementationOnce(async () => {
        clock += 60_001;
        return [video(first)];
      });
    } else {
      await runner.step();
      acquire.mockImplementationOnce(async () => {
        clock += 60_001;
        return success(first);
      });
    }
    await runner.step();
    await restart();
    expect(await runner.progress(job)).toMatchObject({
      status: 'running', error: null, discovered: scope === 'catalog' ? 0 : 1, counts: { completed: 0 },
    });
    expect(await store.listTracksByVideo(first)).toEqual([]);
    expect((await finish()).allSuccessful).toBe(true);
  });

  it.each(['restricted', 'success'] as const)('handles a late %s during timeout settlement', async status => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    runner = worker(store, 100);
    await discover();
    const entered = gate();
    const release = gate();
    acquire.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return status === 'success' ? success(first) : { status };
    });
    const record = store.recordItemOutcome.bind(store);
    vi.spyOn(store, 'recordItemOutcome').mockImplementationOnce(async (...args) => {
      release.open();
      await Promise.resolve();
      return record(...args);
    });
    const processing = runner.step();
    await entered.wait;
    clock += 1_100;
    await vi.advanceTimersByTimeAsync(1_100);
    await processing;
    await runner.waitForCleanup();
    expect(await store.listTracksByVideo(first)).toEqual([]);
    expect(await runner.progress(job)).toMatchObject(status === 'success'
      ? { status: 'running', error: { code: 'timeout' }, counts: { retryable_error: 1 } }
      : { status: 'paused', error: { code: 'restricted' }, counts: { pending: 1 } });
  });

  it('exhausts discovery after three failures despite a pause during backoff', async () => {
    const resolve = vi.spyOn(catalog, 'resolveChannel').mockRejectedValue(new CatalogError('network'));
    await discover();
    clock += 1_000;
    await runner.step();
    await runner.pause(job);
    await restart();
    await runner.resume(job);
    expect(await runner.step()).toBe(clock + 2_000);
    clock += 2_000;
    await runner.step();
    expect(await runner.progress(job)).toMatchObject({ status: 'paused', error: { code: 'network' } });
    clock += 10_000;
    await runner.step();
    expect(resolve).toHaveBeenCalledTimes(3);
    await runner.resume(job);
    await runner.step();
    expect(await runner.progress(job)).toMatchObject({ status: 'running', retryAt: clock + 1_000 });
  });

  it('keeps the catalog checkpoint and deadline when fetching the next page fails', async () => {
    pages = [[first], [second]];
    await discover();
    const list = vi.spyOn(catalog, 'listUploads').mockRejectedValueOnce(new CatalogError('network', clock + 10_000));
    await runner.step();
    expect(await runner.progress(job)).toMatchObject({ discoveryComplete: false, discovered: 1 });
    await restart();
    clock += 9_999;
    await runner.step();
    expect(list).toHaveBeenCalledTimes(1);
    clock++;
    expect((await finish()).counts.completed).toBe(2);
    expect(list.mock.calls.map(([, cursor]) => cursor)).toEqual(['1', '1']);
  });

  it('backs off twice, persists Retry-After across restart, then stops at three transient failures', async () => {
    await discover();
    acquire.mockResolvedValue({ status: 'transient' }).mockResolvedValueOnce({ status: 'transient', retryAfterMs: 8_000 });
    await runner.step();
    expect(await store.getJobItem(job, first)).toMatchObject({ status: 'retryable_error', retryAt: clock + 8_000 });
    await restart();
    clock += 7_999;
    expect(await runner.step()).toBe(clock + 1);
    expect(acquire).toHaveBeenCalledTimes(1);
    clock++;
    await runner.step();
    expect(await store.getJobItem(job, first)).toMatchObject({ status: 'retryable_error', retryAt: clock + 2_000 });
    clock += 2_000;
    await runner.step();
    expect(await finish()).toMatchObject({ allSuccessful: false, counts: { failed: 1, retryable_error: 0 } });
    clock += 60_000;
    await runner.step();
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it.each([150, 59_999])('exhausts three stalled acquisitions at a %i ms deadline', async timeout => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    runner = worker(store, timeout);
    await discover();
    for (const [index, backoff] of [1_000, 2_000, 0].entries()) {
      const entered = gate();
      const release = gate();
      acquire.mockImplementationOnce(async () => {
        entered.open();
        await release.wait;
        return { status: 'cancelled' };
      });
      const processing = runner.step();
      await entered.wait;
      clock += timeout;
      await vi.advanceTimersByTimeAsync(timeout);
      expect(acquire.mock.calls[index][2].aborted).toBe(true);
      clock += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      await processing;
      release.open();
      await runner.waitForCleanup();
      expect(await store.getJobItem(job, first)).toMatchObject({
        status: backoff ? 'retryable_error' : 'failed', retryAt: backoff ? clock + backoff : null,
        failures: index + 1, error: { code: 'timeout' },
      });
      clock += backoff;
    }
    await runner.step();
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it('honors provider cooldown for other videos even after a permanent item outcome', async () => {
    pages = [[first, second]];
    await discover();
    acquire.mockResolvedValueOnce({ status: 'no_captions', retryAfterMs: 15_000 });
    await runner.step();
    await restart();
    clock += 14_999;
    await runner.step();
    expect(calls()).toEqual([first]);
    clock++;
    expect((await finish()).counts).toMatchObject({ no_captions: 1, completed: 1 });
    expect(calls()).toEqual([first, second]);
  });

  describe.each([0, 60_001])('restriction after %i ms', elapsed => {
    it.each([
      ['rate_limited', 7_000], ['auth_required', 7_000], ['consent_refused', 7_000],
      ['quota_exhausted', 7_000], ['restricted', 7_000], ['disabled', 7_000],
      ['auth_required', 0], ['restricted', 0], ['rate_limited', 0],
    ] as const)('requires resume on %s with a %i ms cooldown', async (status, delay) => {
      pages = [[first, second]];
      await discover();
      acquire.mockImplementationOnce(async () => {
        clock += elapsed;
        return { status, retryAfterMs: delay || undefined };
      });
      await runner.step();
      await restart();
      expect(await runner.progress(job)).toMatchObject({
        status: status === 'auth_required' ? 'auth_required' : 'paused', retryAt: delay ? clock + delay : null,
        error: { code: status }, counts: { pending: 2, running: 0 },
      });
      expect(await runner.step()).toBeNull();
      clock += delay + 1;
      expect(await runner.step()).toBeNull();
      expect(calls()).toEqual([first]);
      await runner.resume(job);
      expect((await finish()).allSuccessful).toBe(true);
    });
  });
});

describe('inventory, reuse and content integrity', () => {
  it.each([
    ['unavailable', 'available', 2], ['available', 'restricted', 10],
  ] as const)('reconciles %s to %s on an overlapping page with limit %i', async (before, after, limit) => {
    pages = [[first], [first, second]];
    vi.spyOn(catalog, 'getVideos').mockResolvedValueOnce([video(first, { availability: before })])
      .mockImplementationOnce(async (_, ids) =>
        ids.map(videoId => video(videoId, { availability: videoId === first ? after : 'available' })));
    await runner.start(job, channelId, { ...options, limit });
    await runner.step();
    await restart();
    await runner.step();
    expect(await store.getVideo(first)).toMatchObject({ availability: after });
    expect(await store.getJobItem(job, first)).toMatchObject({
      status: after === 'available' ? 'pending' : 'restricted', attempts: 0,
    });
    expect(await finish()).toMatchObject({ discovered: 2, discoveryComplete: true, limited: false });
    expect(calls()).toEqual(after === 'available' ? [first, second] : [second]);
  });

  it('acquires previously ineligible videos exactly once when an overlapping page makes them available', async () => {
    const states: VideoAvailability[] = ['unavailable', 'live_or_upcoming', 'metadata_error', 'restricted'];
    const ids = states.map((_, index) => id(index + 1));
    pages = [ids, ids];
    vi.spyOn(catalog, 'getVideos').mockImplementationOnce(async (_, inputs) =>
      inputs.map((videoId, index) => video(videoId, { availability: states[index] })));
    await discover();
    expect((await runner.progress(job)).counts).toMatchObject({
      unavailable: 1, deferred_live: 1, needs_review: 1, restricted: 1, pending: 0,
    });
    await runner.step();
    await restart();
    expect(await store.listJobItems(job)).toEqual(ids.map(videoId =>
      expect.objectContaining({ videoId, status: 'pending', attempts: 0, error: null })));
    expect(await finish()).toMatchObject({ discovered: 4, allSuccessful: true, counts: { completed: 4 } });
    expect(calls()).toEqual(ids);
  });

  it('preserves an explicit retry and standalone catalog items across overlapping pages', async () => {
    pages = [[first], [first]];
    const unavailable = video(first, { availability: 'unavailable' });
    vi.spyOn(catalog, 'getVideos').mockResolvedValue([unavailable]);
    await discover();
    await runner.retry(job, first);
    const queued = await store.getJobItem(job, first);
    expect(queued?.status).toBe('pending');
    clock++;
    await runner.step();
    expect(await store.getJobItem(job, first)).toEqual(queued);

    await store.createJob({
      jobId: 'standalone', channelId, status: 'paused', options: { preferredLanguages: [], refreshCompleted: false },
    });
    await store.recordDiscoveryPage('standalone', {
      videos: [unavailable], expectedRevision: 0, expectedCursor: null, cursor: 'next', complete: false,
    });
    const original = await store.getJobItem('standalone', first);
    await store.recordDiscoveryPage('standalone', {
      videos: [video(first)], expectedRevision: 1, expectedCursor: 'next', cursor: null, complete: true,
    });
    expect(await store.getJobItem('standalone', first)).toEqual(original);
  });

  it.each(['single page', 'overlapping pages'])('accounts once for every video with %s and continues after failures', async scenario => {
    const ids = Array.from({ length: 10 }, (_, i) => id(i + 1));
    pages = scenario === 'single page' ? [ids] : [ids.slice(0, 4), ids];
    const availability = new Map<string, VideoAvailability>([
      [id(1), 'unavailable'], [id(2), 'restricted'], [id(3), 'live_or_upcoming'], [id(4), 'metadata_error'],
    ]);
    const details = vi.spyOn(catalog, 'getVideos').mockImplementation(async (_, inputs) =>
      inputs.map(videoId => video(videoId, { availability: availability.get(videoId) ?? 'available' })));
    if (pages.length > 1) details.mockImplementationOnce(async (_, inputs) => inputs.map(videoId => video(videoId)));
    acquire.mockResolvedValueOnce({ status: 'no_captions' })
      .mockResolvedValueOnce({ status: 'language_unavailable' })
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce(success(id(8), { cues: [{ text: 'invalid', startMs: -1, endMs: null }] }))
      .mockResolvedValueOnce({ status: 'ambiguous' });
    await discover();
    const progress = await finish();
    expect(progress).toMatchObject({ status: 'finished', discovered: 10, discoveryComplete: true, allSuccessful: false });
    expect(progress.counts).toEqual({
      pending: 0, running: 0, completed: 1, no_captions: 1, language_unavailable: 1, unavailable: 2,
      restricted: 1, deferred_live: 1, needs_review: 3, retryable_error: 0, failed: 0,
    });
    expect(Object.values(progress.counts).reduce((a, b) => a + b, 0)).toBe(progress.discovered);
    expect(calls()).toEqual(ids.slice(4));
  });

  it('settles a missing local input for one video without pausing the job or retrying it', async () => {
    pages = [[first, second, id(3)]];
    acquire.mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce({ status: 'local_input_missing' })
      .mockResolvedValueOnce(success(id(3)));
    await discover();
    const progress = await finish();
    expect(progress).toMatchObject({ status: 'finished', allSuccessful: false, counts: { completed: 2, needs_review: 1, pending: 0 } });
    expect(calls()).toEqual([first, second, id(3)]);
    expect(await store.getJobItem(job, second)).toMatchObject({
      status: 'needs_review', retryAt: null, error: { code: 'local_input_missing' },
    });
  });

  it('acquires just three new IDs, then refreshes one ID and distinguishes content updates from language changes', async () => {
    pages = [[first, second]];
    const trackKey = 'local.demo';
    acquire.mockResolvedValueOnce(success(first, { trackKey }));
    await runner.start(job, channelId, { ...options, requestedLanguage: 'fr' });
    await finish();
    pages = [[first, second], [second, id(3), id(4), id(5)]];
    await runner.start('incremental', channelId, options);
    expect(await finish('incremental')).toMatchObject({ discovered: 5, counts: { completed: 5 } });
    expect(calls()).toEqual([first, second, id(3), id(4), id(5)]);
    const { cues } = track(second);
    cues[1].startMs++;
    acquire.mockResolvedValueOnce(success(second, { cues }));
    await runner.start('selective', channelId, { ...options, refreshVideoIds: [second] });
    expect((await finish('selective')).allSuccessful).toBe(true);
    expect(calls()).toEqual([first, second, id(3), id(4), id(5), second]);
    expect(await store.getTrack(second, 'default')).toMatchObject({ contentRevision: 2, cues });
    expect(await store.getTrack(first, trackKey)).toMatchObject({ contentRevision: 1 });
    expect(await singleDocument(store, job, second)).toEqual(await store.exportMarkdown(second, 'default'));

    const flexible = { ...options, requestedLanguage: 'fr', allowFallback: true };
    await runner.start('flexible', channelId, flexible);
    expect((await finish('flexible')).languageFallbacks).toBe(0);
    pages = [[first]];
    acquire.mockResolvedValueOnce(success(first, { trackKey, language: 'en', originalLanguage: 'en' }));
    await runner.start('english', channelId, { ...options, refreshCompleted: true });
    expect((await finish('english')).allSuccessful).toBe(true);
    expect(await singleDocument(store, 'english', first)).toEqual(await store.exportMarkdown(first, trackKey));
    expect(await store.listJobItems(job, 'completed')).toHaveLength(2);
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: false, settled: 2, counts: { completed: 1, needs_review: 1 },
      rows: [
        { videoId: first, status: 'needs_review', reason: 'selection_changed', track: null },
        { videoId: second, status: 'completed', track: { language: 'fr' } },
      ],
    });
    await expect(singleDocument(store, job, first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    await expect(singleDocument(store, 'incremental', first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    const paths: string[] = [];
    const report = await exportCollection(store, job, false, async path => { paths.push(path); });
    expect(report).toMatchObject({
      partial: true, discovered: 2, settled: 2, counts: { completed: 1, needs_review: 1 },
      exportedVideos: 1, exportedDocuments: 1, unresolved: 1,
      invalid: [{ videoId: first, alternate: false, reason: 'selection_changed' }],
    });
    expect(paths).toEqual([(await singleDocument(store, job, second)).path, 'coverage.json']);

    const snapshot = store.snapshot.bind(store);
    vi.spyOn(store, 'snapshot').mockImplementation(async jobId => {
      const legacy = await snapshot(jobId);
      for (const item of legacy.items) delete item.selectedTrack;
      return legacy;
    });
    await expect(singleDocument(store, job, first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    await expect.soft(singleDocument(store, 'flexible', first)).rejects.toMatchObject({ code: 'identity_mismatch' });

    await runner.start('fallback', channelId, flexible);
    expect((await finish('fallback')).languageFallbacks).toBe(1);
    expect(await singleDocument(store, 'fallback', first)).toEqual(await store.exportMarkdown(first, trackKey));

    const checkpoint = await snapshot(job);
    acquire.mockResolvedValueOnce(success(first, { trackKey, language: 'fr-CA', originalLanguage: 'fr-CA' }));
    await runner.start('regional', channelId, { ...options, refreshCompleted: true });
    expect((await finish('regional')).allSuccessful).toBe(true);
    await expect(singleDocument(store, 'fallback', first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: false, counts: { completed: 1, needs_review: 1 },
      rows: [
        { videoId: first, status: 'needs_review', reason: 'selection_changed', track: null },
        { videoId: second, status: 'completed', track: { language: 'fr' } },
      ],
    });
    await expect(singleDocument(store, job, first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect(await exportCollection(store, job, false, async () => {})).toMatchObject(report);
    expect(await snapshot(job)).toEqual(checkpoint);
  });

  it('excludes every track reassigned to another channel while exporting the remaining video', async () => {
    pages = [[first, second]];
    await discover();
    expect((await finish()).allSuccessful).toBe(true);
    pages = [[first]];
    acquire.mockResolvedValueOnce(success(first, { trackKey: 'other' }));
    await runner.start('alternate', channelId, { ...options, refreshCompleted: true });
    await finish('alternate');
    await store.importJob('reassigned', video(first, {
      channel: { ...channel, channelId: otherChannelId, url: `https://www.youtube.com/channel/${otherChannelId}` },
    }), options);
    const tracks = await store.listTracksByVideo(first);
    expect(tracks).toHaveLength(2);
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: false, settled: 2, counts: { completed: 1, needs_review: 1 },
      rows: [
        { videoId: first, status: 'needs_review', reason: 'selection_changed', track: null },
        { videoId: second, status: 'completed' },
      ],
    });
    await expect(singleDocument(store, job, first)).rejects.toMatchObject({ code: 'identity_mismatch' });
    const paths: string[] = [];
    const report = await exportCollection(store, job, true, async path => { paths.push(path); });
    expect(report).toMatchObject({
      partial: true, discovered: 2, settled: 2, counts: { completed: 1, needs_review: 1 },
      exportedVideos: 1, exportedDocuments: 1, unresolved: 1,
      invalid: [
        { videoId: first, alternate: false, reason: 'selection_changed' },
        { videoId: first, alternate: true, reason: 'selection_changed' },
      ],
    });
    expect(paths).toEqual([(await singleDocument(store, job, second)).path, 'coverage.json']);

    const snapshot = await store.snapshot(job);
    snapshot.items[0].trackKey = null;
    vi.spyOn(store, 'snapshot').mockResolvedValueOnce(snapshot);
    expect(await exportCollection(store, job, true, async () => {})).toMatchObject({
      exportedDocuments: 1, invalid: [
        { videoId: first, reason: 'missing_selection' },
        { videoId: first, alternate: true, reason: 'selection_changed' },
        { videoId: first, alternate: true, reason: 'selection_changed' },
      ],
    });
    expect(await store.listTracksByVideo(first)).toEqual(tracks);
    expect(await store.listJobItems(job, 'completed')).toHaveLength(2);
  });

  it('snapshots policy, limits unique inventory across duplicate IDs and reports partial discovery', async () => {
    pages = [[first], [first, second, id(3)]];
    const supplied = { ...options, limit: 2, preferredLanguages: ['fr'] };
    await runner.start(job, channelId, supplied);
    supplied.limit = 3;
    supplied.preferredLanguages[0] = 'en';
    await restart();
    expect(await finish()).toMatchObject({
      status: 'finished', discovered: 2, limited: true, discoveryComplete: false, allSuccessful: false,
      counts: { completed: 2 },
    });
    expect(calls()).toEqual([first, second]);
    expect(acquire.mock.calls[0][1].preferredLanguages).toEqual(['fr']);
  });

  it('checks chapter bounds without rewriting the completed track on dashboard reads', async () => {
    await discover();
    await finish();
    const current = video(first);
    current.metadata!.chapters = [{ startMs: 5_251, title: 'End' }];
    await store.putVideo(current);
    const stored = await store.getTrack(first, 'default');
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: false, rows: [{ status: 'needs_review', reason: 'invalid_input', track: null, retryable: false }],
    });
    current.metadata!.chapters[0].startMs--;
    await store.putVideo(current);
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: true, rows: [{ status: 'completed', track: { language: 'fr' } }],
    });
    expect(await store.getTrack(first, 'default')).toEqual(stored);
  });

  it('rejects reuse when a rescan shortens the video below a stored cue', async () => {
    const { cues } = track(first);
    cues[3].endMs = 5_200;
    acquire.mockResolvedValueOnce(success(first, { cues }));
    await discover();
    await finish();
    const original = (await store.getTrack(first, 'default'))!;
    const shorter = video(first);
    shorter.metadata!.durationMs = 5_200;
    await store.putVideo(shorter);
    expect(await store.getTrack(first, 'default')).toEqual(original);
    shorter.metadata!.durationMs = 5_199;
    await store.putVideo(shorter);
    expect(await store.getTrack(first, 'default')).toEqual({
      ...original, hashes: { content: null, metadata: null, transcript: null },
    });
    await expect(store.exportMarkdown(first, 'default')).rejects.toMatchObject({ code: 'invalid_input' });
    vi.spyOn(catalog, 'getVideos').mockResolvedValue([video(first, {
      metadata: { ...video(first).metadata!, durationMs: 3_000 },
    })]);
    await runner.start('shorter', channelId, options);
    expect(await finish('shorter')).toMatchObject({ allSuccessful: false, counts: { needs_review: 1 } });
    expect(calls()).toEqual([first]);
    expect(await store.getTrack(first, 'default')).toEqual({
      ...original, updatedAt: expect.any(String), hashes: { content: null, metadata: null, transcript: null },
    });
    await expect(store.exportMarkdown(first, 'default')).rejects.toMatchObject({ code: 'invalid_input' });
    const checkpoint = await store.getJobItem(job, first);
    expect((await runner.dashboard(job)).current).toMatchObject({
      allSuccessful: false, settled: 1, counts: { completed: 0, needs_review: 1 },
      rows: [{ videoId: first, status: 'needs_review', reason: 'invalid_input', track: null, retryable: false }],
    });
    await expect(singleDocument(store, job, first)).rejects.toMatchObject({ code: 'invalid_input' });
    const paths: string[] = [];
    expect(await exportCollection(store, job, false, async path => { paths.push(path); })).toMatchObject({
      partial: true, discovered: 1, settled: 1, counts: { completed: 0, needs_review: 1 },
      exportedVideos: 0, exportedDocuments: 0, unresolved: 1,
      inventory: [{ videoId: first, status: 'needs_review', reason: 'invalid_input' }],
      invalid: [{ videoId: first, alternate: false, reason: 'invalid_input' }],
    });
    expect(paths).toEqual(['coverage.json']);
    expect(await store.getJobItem(job, first)).toEqual(checkpoint);
  });

  it.each([
    ['incomplete', { complete: false }],
    ['malformed', { cues: [{ text: 'Broken \ud800', startMs: 0, endMs: null }] }],
  ] satisfies [string, Partial<TranscriptTrackInput>][])('keeps the previous track and continues after refresh (%s)', async (status, changes) => {
    await discover();
    await finish();
    const original = await store.getTrack(first, 'default');
    await runner.start('other', channelId, { ...options, requestedLanguage: 'de', allowFallback: false });
    expect((await finish('other')).counts.needs_review).toBe(1);
    expect(acquire).toHaveBeenCalledTimes(1);
    pages = [[first, second]];
    acquire.mockResolvedValueOnce(success(first, changes));
    await runner.start('refresh', channelId, { ...options, refreshCompleted: true });
    expect((await finish('refresh')).counts).toMatchObject({ needs_review: 1, completed: 1 });
    expect((await store.getJobItem('refresh', first))?.error?.code).toBe(status);
    expect(calls()).toEqual([first, first, second]);
    expect(await store.getTrack(first, 'default')).toEqual(original);
  });
});

describe('storage and provider boundaries', () => {
  it('upgrades v1 without auto-running legacy jobs, isolates a malformed track and repairs it on refresh', async () => {
    store.close();
    db = new IDBFactory();
    const legacy = {
      jobId: 'legacy', channelId, status: 'running', error: null,
      options: { preferredLanguages: ['fr'], refreshCompleted: false },
      discovery: { cursor: 'old-page', complete: false },
      createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
    };
    const previous = { ...track(second), updatedAt: legacy.updatedAt, contentRevision: 7 };
    const broken = { ...track(first), updatedAt: legacy.updatedAt, contentRevision: 4 };
    broken.cues[0].text = 'Broken \ud800';
    await new Promise<void>((resolve, reject) => {
      const open = db.open('tube-corpus', 1);
      open.onupgradeneeded = () => {
        const database = open.result;
        database.createObjectStore('channels', { keyPath: 'channelId' }).put(channel);
        const videos = database.createObjectStore('videos', { keyPath: 'videoId' });
        videos.createIndex('byChannelId', 'channel.channelId');
        videos.put(video(second));
        videos.put(video(first));
        const tracks = database.createObjectStore('tracks', { keyPath: ['videoId', 'trackKey'] });
        tracks.createIndex('byVideoId', 'videoId');
        tracks.put(previous);
        tracks.put(broken);
        const jobs = database.createObjectStore('jobs', { keyPath: 'jobId' });
        jobs.createIndex('byChannelId', 'channelId');
        jobs.createIndex('byStatus', 'status');
        jobs.put(legacy);
        const items = database.createObjectStore('jobItems', { keyPath: ['jobId', 'videoId'] });
        items.createIndex('byJobId', 'jobId');
        items.createIndex('byJobIdAndStatus', ['jobId', 'status']);
        items.createIndex('byVideoId', 'videoId');
        items.put({
          jobId: legacy.jobId, videoId: second, status: 'completed', attempts: 1, generation: 1,
          lease: null, retryAt: null, error: null, trackKey: previous.trackKey, updatedAt: legacy.updatedAt,
        });
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
    });
    await restart();
    pages = [[first, second]];
    await discover();
    expect((await finish()).counts).toMatchObject({ completed: 1, needs_review: 1 });
    expect(acquire).not.toHaveBeenCalled();
    expect(await store.getTrack(first, 'default')).toEqual(broken);
    expect(await store.getJob(legacy.jobId)).toEqual(legacy);
    const refreshed = await store.getTrack(second, 'default');
    expect(refreshed).toEqual({ ...previous, hashes: (await store.exportMarkdown(second, 'default')).hashes });
    expect(refreshed?.hashes.content).toMatch(/^sha256:[a-f0-9]{64}$/);

    await runner.start('repair', channelId, { ...options, refreshVideoIds: [first] });
    expect((await finish('repair')).allSuccessful).toBe(true);
    expect(calls()).toEqual([first]);
    const repaired = await store.getTrack(first, 'default');
    expect(repaired).toMatchObject({ contentRevision: 5, cues: track(first).cues });
    expect(repaired?.hashes).toEqual((await store.exportMarkdown(first, 'default')).hashes);
  });

  it('does not silently replace a completed track from another provider', async () => {
    await discover();
    await finish();
    const other = new JobRunner({ store, catalog, providers: { local_import: { acquire } }, now });
    await other.start('import', channelId, { ...options, provider: 'local_import' });
    runner = other;
    expect((await finish('import')).counts.needs_review).toBe(1);
    expect(calls()).toEqual([first]);
    expect(await store.getTrack(first, 'default')).toMatchObject({ source: 'synthetic', contentRevision: 1 });
  });

  it('does not propagate an unexpected provider exception into progress or durable records', async () => {
    await discover();
    acquire.mockRejectedValueOnce(new Error('Synthetic raw payload at https://invalid.example/private'));
    await runner.step();
    const records = [await runner.progress(job), await store.getJob(job), await store.getJobItem(job, first)];
    expect(JSON.stringify(records)).not.toMatch(/raw payload|invalid\.example/);
  });
});

describe('operator recovery and discovery boundaries', () => {
  it.each([[401, 0], [401, 60], [429, 0], [429, 60]])(
    'requires resume after expired catalog HTTP %i with a %i second cooldown', async (status, delay) => {
      const fetcher = vi.fn(async () => {
        clock += 60_001;
        return new Response(null, { status, headers: delay ? { 'Retry-After': String(delay) } : undefined });
      });
      const resolve = vi.spyOn(catalog, 'resolveChannel');
      runner = new JobRunner({
        store, now, providers: {}, catalog: new YoutubeCatalog({ apiKey: 'fixture-only', fetch: fetcher, now }),
      });
      await discover();
      await restart();
      expect(await runner.progress(job)).toMatchObject({
        status: status === 401 ? 'auth_required' : 'paused', retryAt: delay ? clock + delay * 1_000 : null,
        error: { code: status === 401 ? 'authorization' : 'rate_limited' }, discovered: 0,
      });
      expect(await runner.step()).toBeNull();
      clock += delay * 1_000 + 1;
      expect(await runner.step()).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(resolve).not.toHaveBeenCalled();
      await runner.resume(job);
      expect((await finish()).allSuccessful).toBe(true);
    },
  );

  it('preserves the catalog HTTP 429 deadline when the response body stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const headers = gate();
    const fetcher = vi.fn(async () => {
      headers.open();
      return new Response(new ReadableStream(), { status: 429, headers: { 'Retry-After': '60' } });
    });
    const configured = () => new JobRunner({
      store, now, timeoutMs: 150, providers: {}, catalog: new YoutubeCatalog({ apiKey: 'fixture-only', fetch: fetcher, now }),
    });
    runner = configured();
    const deadline = clock + 60_000;
    await runner.start(job, channelId, options);
    const step = runner.step();
    await headers.wait;
    await vi.advanceTimersByTimeAsync(0);
    clock += 150;
    await vi.advanceTimersByTimeAsync(150);
    await step;
    expect(await runner.progress(job)).toMatchObject({
      status: 'paused', retryAt: deadline, error: { code: 'rate_limited' }, discovered: 0,
    });
    await restart();
    runner = configured();
    expect(await runner.step()).toBeNull();
    await runner.resume(job);
    clock = deadline - 1;
    expect(await runner.step()).toBe(deadline);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('queues before resolution and respects the initial catalog cooldown across launches', async () => {
    const resolve = vi.spyOn(catalog, 'resolveChannel').mockRejectedValueOnce(new CatalogError('rate_limited', clock + 5_000));
    await runner.start(job, channelId, options);
    expect(resolve).not.toHaveBeenCalled();
    await runner.step();
    expect(await runner.progress(job)).toMatchObject({
      status: 'paused', retryAt: clock + 5_000, error: { code: 'rate_limited' }, discovered: 0,
    });
    await restart();
    const checkpoint = await store.getJob(job);
    const standalone = await new CatalogDiscovery(catalog, store).resume(job);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(standalone.error?.code).toBe('discovery_closed');
    await expect(store.recordDiscoveryPage(job, {
      videos: [video(first)], expectedCursor: null, expectedRevision: 0, cursor: null, complete: true,
    })).rejects.toMatchObject({ code: 'illegal_transition' });
    expect(await store.getJob(job)).toEqual(checkpoint);
    await runner.start('other', channelId, options);
    expect(await runner.step()).toBe(clock + 5_000);
    expect(resolve).toHaveBeenCalledTimes(1);
    clock += 5_000;
    await runner.resume(job);
    await finish();
    expect((await finish('other')).allSuccessful).toBe(true);
    expect(calls()).toEqual([first]);
  });

  it('does not publish an in-flight catalog page after cancellation', async () => {
    const entered = gate();
    const release = gate();
    const list = vi.spyOn(catalog, 'listUploads').mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return { videoIds: [first], nextCursor: null };
    });
    await runner.start(job, channelId, options);
    const step = runner.step();
    await entered.wait;
    await runner.cancel(job);
    expect(list.mock.calls[0][2]?.aborted).toBe(true);
    release.open();
    await step;
    expect(await runner.progress(job)).toMatchObject({ status: 'cancelled', discovered: 0, discoveryComplete: false });
  });

  it.each(['resolveChannel', 'listUploads'] as const)('stops catalog requests after a peer cancels during %s', async stage => {
    const entered = gate();
    const release = gate();
    const resolve = vi.spyOn(catalog, 'resolveChannel');
    const list = vi.spyOn(catalog, 'listUploads');
    const details = vi.spyOn(catalog, 'getVideos');
    if (stage === 'resolveChannel') resolve.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return { channel, uploadsPlaylistId };
    });
    else list.mockImplementationOnce(async () => {
      entered.open();
      await release.wait;
      return { videoIds: [first], nextCursor: null };
    });
    await runner.start(job, channelId, options);
    const step = runner.step();
    await entered.wait;
    await worker(store).cancel(job);
    release.open();
    await step;
    expect(list).toHaveBeenCalledTimes(stage === 'resolveChannel' ? 0 : 1);
    expect(details).not.toHaveBeenCalled();
    expect(await runner.progress(job)).toMatchObject({ status: 'cancelled', discovered: 0, discoveryComplete: false });
  });

  it('retries one unsuccessful terminal item without reopening the old inventory', async () => {
    pages = [[first, second]];
    acquire.mockResolvedValueOnce({ status: 'no_captions' }).mockResolvedValueOnce({ status: 'unavailable' });
    await discover();
    const original = await finish();
    await runner.retry(job, second, 'retry-one');
    expect(await finish('retry-one')).toMatchObject({
      discovered: 1, limited: true, discoveryComplete: false, counts: { completed: 1 },
    });
    expect(calls()).toEqual([first, second, second]);
    expect(await runner.progress(job)).toEqual(original);
  });

  it('reports fallback on reuse without changing the complete track, including exact final limits', async () => {
    await runner.start(job, channelId, { ...options, limit: 1 });
    expect(await finish()).toMatchObject({ discoveryComplete: true, limited: false });
    const previous = await store.getTrack(first, 'default');
    await runner.start('fallback', channelId, { ...options, requestedLanguage: 'de', allowFallback: true });
    expect(await finish('fallback')).toMatchObject({ languageFallbacks: 1, allSuccessful: true });
    expect(await store.getJobItem('fallback', first)).toMatchObject({ fallbackLanguage: 'fr' });
    expect(await store.getTrack(first, 'default')).toEqual(previous);
    expect(calls()).toEqual([first]);
  });
});

it('finishes settled work immediately but preserves a permanent response cooldown for the next job', async () => {
  await discover();
  acquire.mockResolvedValueOnce({ status: 'no_captions', retryAfterMs: 90_000 });
  await runner.step();
  expect(await finish()).toMatchObject({ status: 'finished', retryAt: null, counts: { no_captions: 1 } });
  await runner.retry(job, first, 'one-more');
  await restart();
  expect(await runner.step()).toBe(clock + 90_000);
  expect(calls()).toEqual([first]);
});

it.each([
  ['catalog', 'rate_limited', 0], ['synthetic', 'rate_limited', 0],
  ['catalog', 'storage', 0], ['synthetic', 'storage', 0],
  ['catalog', 'storage', 60_001], ['synthetic', 'storage', 60_001],
] as const)('commits the %s cooldown and %s pause atomically after %i ms', async (scope, reason, elapsed) => {
  const deadline = clock + elapsed + 60_000;
  const resolve = vi.spyOn(catalog, 'resolveChannel');
  await runner.start(job, channelId, options);
  if (scope === 'catalog') resolve.mockImplementationOnce(async () => {
    clock += elapsed;
    throw new CatalogError('rate_limited', deadline);
  });
  else {
    await runner.step();
    acquire.mockImplementationOnce(async () => {
      clock += elapsed;
      return { status: 'rate_limited', retryAfterMs: 60_000 };
    });
  }
  const writes = new Map<string, IDBTransaction>();
  const put = IDBObjectStore.prototype.put;
  let failed = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (reason === 'storage' && !failed && this.name === 'jobs' && args[0].status === 'paused') {
      failed = true;
      writes.clear();
      throw new DOMException('Synthetic failure', 'QuotaExceededError');
    }
    if ((this.name === 'scheduler' && args[1] === scope && args[0] === deadline)
      || (this.name === 'jobs' && args[0].status === 'paused')
      || (this.name === 'jobItems' && args[0].status === 'pending')) writes.set(this.name, this.transaction);
    return put.apply(this, args);
  });
  await runner.step();
  await restart();
  expect(failed).toBe(reason === 'storage');
  expect(await runner.progress(job)).toMatchObject({ status: 'paused', error: { code: reason }, retryAt: deadline });
  expect(writes.size).toBe(scope === 'catalog' ? 2 : 3);
  expect(new Set(writes.values()).size).toBe(1);
  if (reason === 'storage') {
    await runner.resume(job);
    clock = deadline - 1;
    expect(await runner.step()).toBe(deadline);
    clock++;
  } else {
    clock = deadline + 1;
    expect(await runner.step()).toBeNull();
    expect((await runner.progress(job)).status).toBe('paused');
    await runner.resume(job);
  }
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(acquire).toHaveBeenCalledTimes(scope === 'catalog' ? 0 : 1);
  expect((await finish()).allSuccessful).toBe(true);
});

const interruptions = ['normal', 'stalled body', 'operator pause', 'pause during 429', 'timeout during 200'] as const;
it.each(interruptions)('persists HTTP Retry-After across restart with %s', async scenario => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fixture = youtubeCatalogFixture();
  const headers = gate();
  const fetcher = vi.fn(async () => {
    headers.open();
    const stalled = scenario !== 'normal' && scenario !== 'operator pause';
    return new Response(stalled ? new ReadableStream() : null,
      { status: scenario === 'timeout during 200' ? 200 : 429, headers: { 'Retry-After': '60' } });
  });
  function configured() {
    return new JobRunner({
      store, now, timeoutMs: 150, catalog: new YoutubeCatalog({ apiKey: 'fixture-only', fetch: fixture.fetch, now }),
      providers: {
        captions_api: new YoutubeCaptionProvider({
          now, fetch: fetcher,
          authorization: { currentToken: async () => 'fixture-only', isCurrent: () => true, expired: async () => {} },
        }),
      },
    });
  }
  runner = configured();
  await runner.start(job, channelId, { ...options, provider: 'captions_api', limit: 1 });
  await runner.step();
  const deadline = clock + 60_000;
  const entered = gate();
  const release = gate();
  if (scenario === 'operator pause') {
    const settle = store.setJobStatus.bind(store);
    vi.spyOn(store, 'setJobStatus').mockImplementationOnce(async (...args) => {
      entered.open();
      await release.wait;
      return settle(...args);
    });
  }
  const processing = runner.step();
  if (scenario === 'stalled body' || scenario === 'timeout during 200' || scenario === 'pause during 429') {
    await headers.wait;
    await vi.advanceTimersByTimeAsync(0);
    if (scenario === 'pause during 429') await runner.pause(job);
    else {
      clock += 150;
      await vi.advanceTimersByTimeAsync(150);
    }
  } else if (scenario === 'operator pause') {
    await entered.wait;
    await runner.pause(job);
    release.open();
  }
  await processing;
  if (scenario === 'timeout during 200') expect(await runner.progress(job)).toMatchObject({
    status: 'running', error: { code: 'timeout' }, retryAt: deadline, counts: { retryable_error: 1 },
  });
  else expect(await runner.progress(job)).toMatchObject({
    status: 'paused', error: scenario === 'operator pause' || scenario === 'pause during 429' ? null : { code: 'rate_limited' },
    retryAt: deadline, counts: { pending: 1 },
  });
  await restart();
  runner = configured();
  if (scenario !== 'timeout during 200') await runner.resume(job);
  else {
    await runner.start('another', channelId, { ...options, provider: 'captions_api', limit: 1 });
    await runner.step();
  }
  clock = deadline - 1;
  expect(await runner.step()).toBe(deadline);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await store.snapshot(job))).not.toContain('fixture-only');
});

it('recomputes metadata on reuse without reacquisition or a new precise revision', async () => {
  await discover();
  await finish();
  const previous = (await store.getTrack(first, 'default'))!;
  clock += 10_000;
  const changed = video(first);
  changed.metadata!.title = 'Revised title';
  vi.spyOn(catalog, 'getVideos').mockResolvedValue([changed]);
  await runner.start('metadata', channelId, options);
  expect((await finish('metadata')).allSuccessful).toBe(true);
  const updated = (await store.getTrack(first, 'default'))!;
  expect(updated.hashes.metadata).not.toBeNull();
  expect(updated.hashes.metadata).not.toBe(previous.hashes.metadata);
  expect(updated.hashes.content).not.toBe(previous.hashes.content);
  expect(updated.hashes.transcript).toBe(previous.hashes.transcript);
  expect(updated.contentRevision).toBe(previous.contentRevision);
  expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(previous.updatedAt));
  expect(calls()).toEqual([first]);
});

it('isolates malformed Unicode in new and refreshed videos without stalling their page', async () => {
  await discover();
  await finish();
  const original = await store.getTrack(first, 'default');
  const malformed = video(first);
  malformed.metadata!.description = { status: 'available', text: 'Broken \ud83d' };
  const brokenTitle = video(second);
  brokenTitle.metadata!.title = 'Title \ud83d';
  const healthy = video(id(3));
  healthy.metadata!.title = 'Healthy \u{1f600}';
  pages = [[first, second, id(3)]];
  vi.spyOn(catalog, 'getVideos').mockResolvedValue([malformed, brokenTitle, healthy]);
  await runner.start('mixed', channelId, { ...options, refreshCompleted: true });
  await runner.step();
  expect(await runner.progress('mixed')).toMatchObject({
    discoveryComplete: true, discovered: 3, counts: { needs_review: 2, pending: 1 },
  });
  expect(await finish('mixed')).toMatchObject({ status: 'finished', counts: { needs_review: 2, completed: 1 } });
  expect(calls()).toEqual([first, id(3)]);
  expect(await store.getTrack(first, 'default')).toEqual(original);
  expect((await store.getVideo(first))?.metadata).toEqual(video(first).metadata);
  expect(await store.getVideo(second)).toMatchObject({ availability: 'metadata_error', metadata: null });
});

it('settles a legacy item with invalid text before acquisition and permits a corrected rescan', async () => {
  await discover();
  const bad = video(first);
  bad.channel = { ...channel, name: 'Broken \udc00' };
  await expect(store.putVideo(bad)).rejects.toMatchObject({ code: 'invalid_input' });
  await new Promise<void>((resolve, reject) => {
    const open = db.open('tube-corpus');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('videos', 'readwrite');
      tx.objectStore('videos').put(bad);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      open.result.close();
    };
  });
  await restart();
  expect((await finish()).counts.needs_review).toBe(1);
  expect(acquire).not.toHaveBeenCalled();
  await runner.start('corrected', channelId, options);
  expect((await finish('corrected')).allSuccessful).toBe(true);
  expect(calls()).toEqual([first]);
});

it('keeps the catalog cooldown across a restart even when resolution created no job', async () => {
  const retryAt = clock + 10_000;
  const resolve = vi.spyOn(catalog, 'resolveChannel').mockRejectedValueOnce(new CatalogError('rate_limited', retryAt));
  await expect(runner.launch(job, '@synthetic', false, options)).rejects.toMatchObject({ retryAt });
  await restart();
  await expect(runner.launch(job, '@synthetic', false, options)).rejects.toMatchObject({ retryAt });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(await runner.listJobs()).toEqual([]);
  clock = retryAt;
  await runner.launch(job, '@synthetic', false, options);
  expect(await store.getJob(job)).toMatchObject({ channelId, status: 'running' });
});
