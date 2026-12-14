import { isChannelId, isVideoId } from '../domain/identity';
import {
  canTransitionJob,
  canTransitionJobItem,
  isJobItemOutcomeStatus,
  isJobItemStatus,
  isJobStatus,
  isOpaqueId,
  parseJobOptions,
  parseOperationalError,
  type Claim,
  type Job,
  type JobItem,
  type JobItemOutcomeStatus,
  type JobItemStatus,
  type JobOptions,
  type JobStatus,
  type Lease,
  type OperationalError,
} from '../domain/jobs';
import {
  parseChannel,
  parseTranscriptTrack,
  parseVideo,
  serializeTrackContent,
  type Channel,
  type TranscriptTrack,
  type TranscriptTrackInput,
  type Video,
} from '../domain/records';
import { check, isNonNegativeSafeInteger, isRecord, toUtcTimestamp, utcTimestampSortKey } from '../domain/validation';
import { StorageError, toStorageError } from './errors';
import { openDatabase, type StoreName } from './schema';

export interface CorpusStoreOptions {
  indexedDB: IDBFactory;
  name?: string;
  /** Epoch milliseconds; inject a fixed clock in tests. */
  now?: () => number;
}

export interface NewJob {
  jobId: string;
  channelId: string;
  options: JobOptions;
  status: Extract<JobStatus, 'running' | 'paused'>;
}

export interface StepLease extends Lease {
  jobId: string;
  generation: number;
  revoked?: boolean;
}

type Reservation = { wakeAt: number | null } | {
  job: Job;
  lease: StepLease;
  claim: Claim | null;
  failures: number;
};

export interface StepFailure {
  lease: StepLease;
  retryAt?: number;
  cooldownUntil?: number;
  catalog?: boolean;
  /** Original provider error if the first pause transaction rolled back. */
  providerError?: string;
}

export function isRestriction(code?: string) {
  return code !== undefined && ['authorization', 'auth_required', 'consent_refused', 'restricted', 'disabled',
    'quota_exhausted', 'quota_exceeded', 'rate_limited'].includes(code);
}

export interface DiscoveryPage {
  limited?: boolean;
  videos: Video[];
  /** Cursor used to request this page, or null for the first page. */
  expectedCursor: string | null;
  /** Discovery revision at the start of the request, or zero for an older checkpoint. */
  expectedRevision: number;
  /** Cursor to resume discovery after this page, or null when there is none. */
  cursor: string | null;
  complete: boolean;
}

export interface ItemOutcome {
  status: JobItemOutcomeStatus;
  error: OperationalError | null;
  /** Earliest epoch milliseconds for the next claim; required for `retryable_error`. */
  retryAt: number | null;
}

export interface SaveResultOutcome {
  item: JobItem;
  /** The track now stored under the result's identity, which may be the preserved previous one. */
  track: TranscriptTrack;
  /** False when a previous complete track was preserved or the request was a duplicate. */
  trackWritten: boolean;
  duplicate: boolean;
}

const maxCursorLength = 4096;

function isDiscoveryCursor(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value !== '' && value.length <= maxCursorLength);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function openCorpusStore({ indexedDB, name, now = Date.now }: CorpusStoreOptions): Promise<CorpusStore> {
  return new CorpusStore(await openDatabase(indexedDB, name), now);
}

/**
 * Durable source and job records. Every public method validates its input before opening a
 * transaction, performs all reads and writes in one IndexedDB transaction without other I/O,
 * and resolves only after the transaction has committed.
 */
export class CorpusStore {
  constructor(private readonly db: IDBDatabase, private readonly now: () => number) {}

  close(): void {
    this.db.close();
  }

  private async transact<T>(
    stores: StoreName[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(stores, mode, { durability: 'strict' });
    } catch (error) {
      throw toStorageError(error);
    }
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    committed.catch(() => undefined);

    try {
      const result = await body(tx);
      await committed;
      return result;
    } catch (error) {
      // A request failure aborts the transaction; its error (for example a quota failure)
      // is more precise than the AbortError of requests that were still pending.
      const cause = error instanceof StorageError ? error : tx.error ?? error;
      try {
        tx.abort();
      } catch {
        // The transaction has already aborted or finished.
      }
      throw toStorageError(cause);
    }
  }

  private read<T>(stores: StoreName[], body: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    return this.transact(stores, 'readonly', body);
  }

  private write<T>(stores: StoreName[], body: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    return this.transact(stores, 'readwrite', body);
  }

  private validate<T>(parse: () => T): T {
    try {
      return parse();
    } catch (error) {
      throw toStorageError(error);
    }
  }

  private timestamp(): string {
    return toUtcTimestamp(this.now());
  }

  // Source records

  async putChannel(input: Channel): Promise<Channel> {
    const channel = this.validate(() => parseChannel(input));
    await this.write(['channels'], async (tx) => {
      await request(tx.objectStore('channels').put(channel));
    });
    return channel;
  }

  getChannel(channelId: string): Promise<Channel | undefined> {
    return this.read(['channels'], (tx) => request(tx.objectStore('channels').get(channelId)));
  }

  async putVideo(input: Video): Promise<Video> {
    const video = this.validate(() => parseVideo(input));
    return this.write(['videos'], (tx) => upsertVideo(tx, video));
  }

  getVideo(videoId: string): Promise<Video | undefined> {
    return this.read(['videos'], (tx) => request(tx.objectStore('videos').get(videoId)));
  }

  listVideosByChannel(channelId: string): Promise<Video[]> {
    return this.read(['videos'], (tx) => request(tx.objectStore('videos').index('byChannelId').getAll(channelId)));
  }

  getTrack(videoId: string, trackKey: string): Promise<TranscriptTrack | undefined> {
    return this.read(['tracks'], (tx) => request(tx.objectStore('tracks').get([videoId, trackKey])));
  }

  listTracksByVideo(videoId: string): Promise<TranscriptTrack[]> {
    return this.read(['tracks'], (tx) => request(tx.objectStore('tracks').index('byVideoId').getAll(videoId)));
  }

  // Jobs

  async createJob(input: NewJob): Promise<Job> {
    const { jobId, channelId, status } = this.validate(() => {
      check(isRecord(input), 'job', 'must be an object');
      check(isOpaqueId(input.jobId), 'job.jobId', 'must be an opaque identifier');
      check(isChannelId(input.channelId), 'job.channelId', 'must be a YouTube channel ID');
      check(input.status === 'running' || input.status === 'paused', 'job.status', 'must be running or paused');
      return input;
    });
    const options = this.validate(() => parseJobOptions(input.options, 'job.options'));
    const now = this.timestamp();
    const job: Job = {
      jobId,
      channelId,
      options,
      status,
      discovery: { cursor: null, complete: false, revision: 0 },
      createdAt: now,
      updatedAt: now,
      error: null,
    };
    await this.write(['channels', 'jobs'], async (tx) => {
      // Runner requests are queued by stable ID before the first network call.
      if (!options.provider && !await request(tx.objectStore('channels').getKey(channelId))) {
        throw new StorageError('not_found', 'The job channel must be stored before the job is created.');
      }
      await request(tx.objectStore('jobs').add(job));
    });
    return job;
  }

  getJob(jobId: string): Promise<Job | undefined> {
    return this.read(['jobs'], (tx) => request(tx.objectStore('jobs').get(jobId)));
  }

  listJobsByChannel(channelId: string): Promise<Job[]> {
    return this.read(['jobs'], (tx) => request(tx.objectStore('jobs').index('byChannelId').getAll(channelId)));
  }

  listJobsByStatus(status: JobStatus): Promise<Job[]> {
    return this.read(['jobs'], (tx) => request(tx.objectStore('jobs').index('byStatus').getAll(status)));
  }

  /** A request can extend its scope's cooldown even after pause has fenced its result. */
  async extendCooldown(jobId: string, until: number, catalog = false): Promise<void> {
    this.validate(() => check(isNonNegativeSafeInteger(until), 'until', 'must be epoch milliseconds'));
    await this.write(['jobs', 'scheduler'], async tx => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      await extendDeadline(tx, job, until, catalog);
    });
  }

  /** Replace only this step's settled timeout. A newer reservation or revocation fences the correction. */
  async pauseAfterTimeout(lease: StepLease, target: Claim | { revision: number }, status: 'paused' | 'auth_required',
    error: OperationalError, until?: number): Promise<void> {
    const catalog = 'revision' in target;
    const parsedError = this.validate(() => {
      check(status === 'paused' || status === 'auth_required', 'status', 'must pause the job');
      if (!catalog) {
        parseClaim(target);
        check(target.jobId === lease.jobId && target.owner === lease.owner, 'claim', 'must match the step');
      }
      if (until !== undefined) check(isNonNegativeSafeInteger(until), 'until', 'must be epoch milliseconds');
      return parseOperationalError(error);
    });
    const { jobId } = lease;
    await this.write(['jobs', 'jobItems', 'scheduler'], async tx => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      if (until !== undefined) await extendDeadline(tx, job, until, catalog);
      const scheduler = tx.objectStore('scheduler');
      const slot = await request(scheduler.get('slot')) as StepLease | undefined;
      if (!matchesStep(slot, lease, jobId) || job.error?.code !== 'timeout') return;
      if (job.status !== 'running' && !(catalog && job.status === 'paused')) return;

      const updatedAt = this.timestamp();
      if (catalog) {
        if ((job.discovery.revision ?? 0) !== target.revision || !job.discovery.failures) return;
        job.discovery.failures--;
      } else {
        const items = tx.objectStore('jobItems');
        const item = await request(items.get([jobId, target.videoId])) as JobItem | undefined;
        if (item?.generation !== target.generation) return;
        // A selective retry already restored the item and reset its budget during cleanup.
        if (item.status !== 'pending') {
          if (item.error?.code !== 'timeout' || !item.failures
            || (item.status !== 'retryable_error' && item.status !== 'failed')) return;
          await request(items.put({
            ...item, status: 'pending', retryAt: null, error: null, failures: item.failures - 1, updatedAt,
          } satisfies JobItem));
        }
      }
      await request(scheduler.put({ ...slot, revoked: true }, 'slot'));
      await request(tx.objectStore('jobs').put({ ...job, status, error: parsedError, retryAt: undefined, updatedAt } satisfies Job));
    });
  }

  /**
   * Changes the job status. A job can finish only after discovery is complete or limited and no item is
   * pending, running or awaiting a retry. Resuming clears the recorded job error.
   */
  async setJobStatus(jobId: string, status: JobStatus, error: OperationalError | null = null, failure?: StepFailure): Promise<Job> {
    const parsedError = this.validate(() => {
      check(isJobStatus(status), 'status', 'must be a job status');
      if (failure?.cooldownUntil !== undefined) {
        check(isNonNegativeSafeInteger(failure.cooldownUntil), 'cooldownUntil', 'must be epoch milliseconds');
      }
      return parseOperationalError(error);
    });
    return this.write(['jobs', 'jobItems', 'scheduler'], async (tx) => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      const scheduler = tx.objectStore('scheduler');
      const slot = await request(scheduler.get('slot')) as StepLease | undefined;
      if (failure) {
        if (failure.cooldownUntil !== undefined) {
          await extendDeadline(tx, job, failure.cooldownUntil, failure.catalog);
        }
        // Expiry fences results, but a restriction still requires operator action until replaced or revoked.
        const code = parsedError?.code === 'storage' ? failure.providerError : parsedError?.code;
        const restriction = isRestriction(code) && job.status === 'running'
          && (status === 'paused' || status === 'auth_required') && failure.retryAt === undefined;
        const current = restriction
          ? matchesStep(slot, failure.lease, jobId)
          : ownsStep(slot, failure.lease, jobId, this.now());
        if (!current) {
          if (failure.cooldownUntil !== undefined) return job;
          throw new StorageError('stale_claim', 'The runner no longer owns this step.');
        }
        if (failure.catalog && (parsedError?.code === 'network' || parsedError?.code === 'timeout')) {
          job.discovery.failures = (job.discovery.failures ?? 0) + 1;
        }
        job.retryAt = failure.retryAt;
      }
      const schedulingRetry = failure?.retryAt && status === 'running' && job.status === 'running';
      if (!schedulingRetry && !canTransitionJob(job.status, status)) {
        throw new StorageError('illegal_transition', `A ${job.status} job cannot become ${status}.`);
      }
      if (status === 'finished') {
        if (!job.discovery.complete && !job.discovery.limited) {
          throw new StorageError('illegal_transition', 'A job cannot finish before discovery is complete.');
        }
        const index = tx.objectStore('jobItems').index('byJobIdAndStatus');
        if (await nextItemWork(index, jobId, this.now())) {
          throw new StorageError('illegal_transition', 'A job cannot finish with pending, running or scheduled items.');
        }
      }
      if (status !== 'running') {
        const items = tx.objectStore('jobItems');
        const running = await request(items.index('byJobIdAndStatus').getAll([jobId, 'running'])) as JobItem[];
        for (const item of running) {
          await request(items.put({ ...item, status: 'pending', lease: null, updatedAt: this.timestamp() } satisfies JobItem));
        }
        // Fence writes immediately, but retain exclusion until cleanup or worker expiry.
        if (slot?.jobId === jobId) {
          // Exhausted discovery may still receive a restriction for this exact timeout.
          const exhausted = failure?.catalog && parsedError?.code === 'timeout' && status === 'paused';
          await request(scheduler.put(exhausted ? { ...slot, expiresAt: 0 } : { ...slot, revoked: true }, 'slot'));
        }
      } else if (!failure && job.options.provider && (job.discovery.failures ?? 0) >= 3) {
        job.discovery.failures = 0;
      }
      const updated: Job = {
        ...job,
        status,
        error: status === 'running' && !failure ? null : parsedError,
        updatedAt: this.timestamp(),
      };
      await request(tx.objectStore('jobs').put(updated));
      return updated;
    });
  }

  /**
   * Commits a page and its checkpoint together. Overlapping pages can update a runner's
   * initial catalog classifications until a claim or explicit retry takes precedence.
   */
  async recordDiscoveryPage(jobId: string, page: DiscoveryPage, lease?: StepLease, source?: Channel): Promise<Job> {
    const parsed = this.validate(() => {
      check(isRecord(page), 'page', 'must be an object');
      check(Array.isArray(page.videos), 'page.videos', 'must be an array');
      check(isDiscoveryCursor(page.expectedCursor), 'page.expectedCursor', 'must be null or a bounded nonempty string');
      check(isNonNegativeSafeInteger(page.expectedRevision), 'page.expectedRevision', 'must be a nonnegative safe integer');
      check(isDiscoveryCursor(page.cursor), 'page.cursor', 'must be null or a bounded nonempty string');
      check(typeof page.complete === 'boolean', 'page.complete', 'must be a boolean');
      check(!page.complete || page.cursor === null, 'page.cursor', 'must be null for a complete page');
      check(!page.limited || (!page.complete && lease !== undefined), 'page.limited', 'requires a limited runner scan');
      check(page.limited || page.complete || (page.cursor !== null && page.cursor !== page.expectedCursor), 'page.cursor', 'must advance for an incomplete page');
      return {
        videos: page.videos.map((video, index) => parseVideo(video, `page.videos[${index}]`)),
        expectedCursor: page.expectedCursor,
        expectedRevision: page.expectedRevision,
        cursor: page.cursor,
        complete: page.complete,
        ...(page.limited ? { limited: true } : {}),
      };
    });
    const channel = source && this.validate(() => parseChannel(source));
    const { videos, expectedCursor, expectedRevision, cursor, complete } = parsed;
    const lastPageFingerprint = await fingerprintContent(JSON.stringify(parsed));

    return this.write(['jobs', 'videos', 'channels', 'jobItems', 'scheduler'], async (tx) => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      if (job.options.provider && !lease) {
        throw new StorageError('illegal_transition', 'Runner jobs require a global step reservation.');
      }
      if (lease) await requireStep(tx, lease, jobId, this.now());
      const revision = job.discovery.revision ?? 0;
      if (job.discovery.lastPageFingerprint === lastPageFingerprint) {
        return job;
      }
      if (job.discovery.cursor !== expectedCursor || revision !== expectedRevision) {
        throw new StorageError('stale_discovery', 'The discovery checkpoint changed before this page was saved.');
      }
      requireOpenDiscovery(job);
      if (channel) {
        if (channel.channelId !== job.channelId) throw new StorageError('identity_mismatch', 'The channel changed.');
        await request(tx.objectStore('channels').put(channel));
      }
      const now = this.timestamp();
      const items = tx.objectStore('jobItems');
      for (const video of videos) {
        if (video.channel.channelId !== job.channelId) {
          throw new StorageError('identity_mismatch', 'A discovered video belongs to a different channel than the job.');
        }
        await upsertVideo(tx, video);
        const existing = await request(items.get([jobId, video.videoId])) as JobItem | undefined;
        if (!existing) {
          await request(items.add(newItem(jobId, video, now)));
        } else if (job.options.provider && existing.attempts === 0 && existing.failures === undefined) {
          // An explicit requeue initializes failures to zero even before the first claim.
          const current = newItem(jobId, video, now);
          if (current.status !== existing.status) await request(items.put(current));
        }
      }
      const updated: Job = {
        ...job,
        ...(lease ? { retryAt: undefined, error: null } : {}),
        discovery: { cursor, complete, ...(parsed.limited ? { limited: true } : {}), revision: revision + 1, lastPageFingerprint },
        updatedAt: now,
      };
      if (!complete && expectedCursor !== null) {
        updated.discovery.previousCursors = [...(job.discovery.previousCursors ?? []), expectedCursor];
      }
      await request(tx.objectStore('jobs').put(updated));
      return updated;
    });
  }

  /** Clears a broken continuation and fences in-flight pages without changing the inventory. */
  async restartDiscovery(jobId: string, expected: { cursor: string | null; revision?: number }): Promise<Job> {
    const { cursor, revision = 0 } = this.validate(() => {
      check(isRecord(expected) && isDiscoveryCursor(expected.cursor), 'expected.cursor', 'must be a discovery cursor');
      check(expected.revision === undefined || isNonNegativeSafeInteger(expected.revision), 'expected.revision', 'must be a nonnegative safe integer');
      return expected;
    });
    return this.write(['jobs'], async (tx) => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      if (job.discovery.cursor !== cursor || (job.discovery.revision ?? 0) !== revision) {
        throw new StorageError('stale_discovery', 'The discovery checkpoint changed before it could be restarted.');
      }
      requireOpenDiscovery(job);
      const updated: Job = {
        ...job,
        discovery: { cursor: null, complete: false, revision: revision + 1,
          ...(job.discovery.failures ? { failures: job.discovery.failures } : {}) },
        updatedAt: this.timestamp(),
      };
      await request(tx.objectStore('jobs').put(updated));
      return updated;
    });
  }

  /** Reads the checkpoint and its inventory in one snapshot, including earlier scan attempts. */
  getDiscoveryInventory(jobId: string): Promise<{ job: Job; videos: Video[] }> {
    return this.read(['jobs', 'jobItems', 'videos'], async (tx) => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      const items = await request(tx.objectStore('jobItems').index('byJobId').getAll(jobId)) as JobItem[];
      const videos = await Promise.all(items.map((item) => getRequired<Video>(tx, 'videos', item.videoId, 'video')));
      return { job, videos };
    });
  }

  getJobItem(jobId: string, videoId: string): Promise<JobItem | undefined> {
    return this.read(['jobItems'], (tx) => request(tx.objectStore('jobItems').get([jobId, videoId])));
  }

  listJobItems(jobId: string, status?: JobItemStatus): Promise<JobItem[]> {
    if (status !== undefined && !isJobItemStatus(status)) {
      return Promise.reject(new StorageError('invalid_input', 'Invalid input: status must be a job item status.'));
    }
    return this.read(['jobItems'], (tx) => {
      const items = tx.objectStore('jobItems');
      return request(status === undefined
        ? items.index('byJobId').getAll(jobId)
        : items.index('byJobIdAndStatus').getAll([jobId, status]));
    });
  }

  listJobItemsByVideo(videoId: string): Promise<JobItem[]> {
    return this.read(['jobItems'], (tx) => request(tx.objectStore('jobItems').index('byVideoId').getAll(videoId)));
  }

  /** The global slot and the item claim are granted in the same serializable transaction. */
  async reserveStep(owner: string, leaseMs: number): Promise<Reservation> {
    this.validateClaimRequest(owner, leaseMs);
    return this.write(['scheduler', 'jobs', 'jobItems'], async tx => {
      const scheduler = tx.objectStore('scheduler');
      const current = await request(scheduler.get('slot')) as StepLease | undefined;
      const now = this.now();
      if (current && current.expiresAt > now) return { wakeAt: current.expiresAt };
      const jobs = await request(tx.objectStore('jobs').index('byStatus').getAll('running')) as Job[];
      const index = tx.objectStore('jobItems').index('byJobIdAndStatus');
      let wakeAt = Infinity;
      for (const job of jobs) {
        const { jobId, options: { provider } } = job;
        if (!provider) continue;
        const discovering = !job.discovery.complete && !job.discovery.limited;
        const cooldown = await request(scheduler.get(discovering ? 'catalog' : provider)) as number | undefined;
        const due = Math.max(job.retryAt ?? 0, cooldown ?? 0);
        let item: JobItem | undefined;
        if (!discovering) {
          const work = await nextItemWork(index, jobId, now);
          if (!work) {
            await request(tx.objectStore('jobs').put({ ...job, status: 'finished', updatedAt: this.timestamp() } satisfies Job));
            continue;
          }
          if ('wakeAt' in work) {
            wakeAt = Math.min(wakeAt, Math.max(due, work.wakeAt));
            continue;
          }
          item = work.item;
          if (await hasActiveLease(tx, item.videoId, now)) {
            wakeAt = Math.min(wakeAt, now + leaseMs);
            continue;
          }
        }
        // A cooldown delays the next request, never completion of a settled inventory.
        if (due > now) {
          wakeAt = Math.min(wakeAt, due);
          continue;
        }
        const lease = { jobId, owner, generation: (current?.generation ?? 0) + 1, expiresAt: now + leaseMs };
        await request(scheduler.put(lease, 'slot'));
        const claim = item ? await this.applyClaim(tx, item, owner, leaseMs, now, lease.generation) : null;
        return { job, lease, claim, failures: item?.failures ?? 0 };
      }
      return { wakeAt: Number.isFinite(wakeAt) ? wakeAt : null };
    });
  }

  checkStep(lease: StepLease): Promise<void> {
    return this.read(['jobs', 'scheduler'], async tx => {
      const job = await getRequired<Job>(tx, 'jobs', lease.jobId, 'job');
      if (job.status !== 'running') throw new StorageError('stale_claim', 'The job is no longer running.');
      await requireStep(tx, lease, job.jobId, this.now());
    });
  }

  async releaseStep(lease: StepLease): Promise<void> {
    await this.write(['scheduler'], async tx => {
      const scheduler = tx.objectStore('scheduler');
      const current = await request(scheduler.get('slot')) as StepLease | undefined;
      if (current?.generation === lease.generation && current.owner === lease.owner) {
        await request(scheduler.put({ ...current, expiresAt: 0 }, 'slot'));
      }
    });
  }

  /** Reuse does not rewrite a shared track or issue an acquisition receipt. */
  async reuseTrack(claim: Claim, track: TranscriptTrack, fallback: boolean): Promise<void> {
    await this.write(['tracks', 'jobItems', 'scheduler'], async tx => {
      const item = await this.requireLease(tx, claim, { allowExpired: false });
      const stored = await getRequired<TranscriptTrack>(tx, 'tracks', [claim.videoId, track.trackKey], 'track');
      if (!stored.complete || stored.videoId !== track.videoId || stored.contentRevision !== track.contentRevision) {
        throw new StorageError('conflict', 'The selected track changed before reuse.');
      }
      await request(tx.objectStore('jobItems').put({
        ...item, status: 'completed', lease: null, trackKey: stored.trackKey, error: null,
        ...(fallback ? { fallbackLanguage: stored.language } : {}), updatedAt: this.timestamp(),
      } satisfies JobItem));
    });
  }

  snapshot(jobId: string) {
    return this.read(['jobs', 'jobItems', 'scheduler'], async tx => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      const items = await request(tx.objectStore('jobItems').index('byJobId').getAll(jobId)) as JobItem[];
      if (job.status === 'finished' || job.status === 'cancelled') return { job, items, retryAt: null };
      const key = job.discovery.complete || job.discovery.limited ? job.options.provider : 'catalog';
      const cooldown = key && await request(tx.objectStore('scheduler').get(key)) as number | undefined;
      let next = Infinity;
      for (const item of items) if (item.retryAt !== null) next = Math.min(next, item.retryAt);
      const deadline = Math.max(job.retryAt ?? 0, cooldown ?? 0, Number.isFinite(next) ? next : 0);
      return { job, items, retryAt: deadline > this.now() ? deadline : null };
    });
  }

  /** A closed job remains immutable. Retry one unsuccessful entry in a new, limited job. */
  async createRetry(jobId: string, videoId: string, newJobId: string): Promise<Job> {
    this.validate(() => check(isOpaqueId(newJobId) && isVideoId(videoId), 'retry', 'requires valid identifiers'));
    return this.write(['jobs', 'jobItems', 'videos'], async tx => {
      const previous = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      const item = await getRequired<JobItem>(tx, 'jobItems', [jobId, videoId], 'job item');
      if (!previous.options.provider || !['finished', 'cancelled'].includes(previous.status) || item.status === 'completed') {
        throw new StorageError('illegal_transition', 'Select unfinished work from a terminal runner job.');
      }
      const video = await getRequired<Video>(tx, 'videos', videoId, 'video');
      if (video.channel.channelId !== previous.channelId || video.availability !== 'available') {
        throw new StorageError('not_eligible', 'Rescan the catalog before retrying unavailable metadata.');
      }
      const now = this.timestamp();
      const job: Job = {
        jobId: newJobId, channelId: previous.channelId, options: { ...previous.options, limit: 1 },
        status: 'running', createdAt: now, updatedAt: now, error: null,
        discovery: { limited: true, complete: false, cursor: null, revision: 0 },
      };
      await request(tx.objectStore('jobs').add(job));
      await request(tx.objectStore('jobItems').add(newItem(newJobId, video, now)));
      return job;
    });
  }

  // Leases

  /**
   * Claims one item of a running job for `owner` for `leaseMs`. The item must be pending, due
   * for a retry, or running under an expired lease. Each claim increments the item generation.
   */
  async claimItem(jobId: string, videoId: string, owner: string, leaseMs: number): Promise<Claim> {
    this.validateClaimRequest(owner, leaseMs);
    return this.write(['jobs', 'jobItems'], async (tx) => {
      await this.requireRunningJob(tx, jobId);
      const item = await getRequired<JobItem>(tx, 'jobItems', [jobId, videoId], 'job item');
      const now = this.now();
      if (!canTransitionJobItem(item.status, 'running')) {
        throw new StorageError('illegal_transition', `A ${item.status} item must be requeued before it can be claimed.`);
      }
      if (item.status !== 'running' && !isDue(item, now)) {
        throw new StorageError('not_eligible', 'The item is not yet due for a retry.');
      }
      if (await hasActiveLease(tx, videoId, now)) {
        throw new StorageError('lease_conflict', 'The video is leased by another claim.');
      }
      return this.applyClaim(tx, item, owner, leaseMs, now);
    });
  }

  /** Claims the first eligible item of a running job, or returns null when none is eligible. */
  async claimNextItem(jobId: string, owner: string, leaseMs: number): Promise<Claim | null> {
    this.validateClaimRequest(owner, leaseMs);
    return this.write(['jobs', 'jobItems'], async (tx) => {
      await this.requireRunningJob(tx, jobId);
      const now = this.now();
      const byStatus = tx.objectStore('jobItems').index('byJobIdAndStatus');
      for (const status of ['pending', 'retryable_error', 'deferred_live', 'running'] as const) {
        const eligible = await findFirst(byStatus, [jobId, status], async (item) =>
          isDue(item, now) && !await hasActiveLease(tx, item.videoId, now));
        if (eligible) return this.applyClaim(tx, eligible, owner, leaseMs, now);
      }
      return null;
    });
  }

  /** Extends a valid, unexpired lease. Stale or expired claims are rejected. */
  async renewLease(claim: Claim, leaseMs: number): Promise<Claim> {
    this.validateClaimRequest(claim?.owner, leaseMs);
    return this.write(['jobItems', 'scheduler'], async (tx) => {
      const item = await this.requireLease(tx, claim, { allowExpired: false });
      const expiresAt = Math.max(item.lease.expiresAt, this.now() + leaseMs);
      if (item.lease.stepGeneration !== undefined) {
        const slot: StepLease = { owner: claim.owner, generation: item.lease.stepGeneration, jobId: claim.jobId, expiresAt };
        await request(tx.objectStore('scheduler').put(slot, 'slot'));
      }
      await request(tx.objectStore('jobItems').put({
        ...item,
        lease: { ...item.lease, expiresAt },
        updatedAt: this.timestamp(),
      } satisfies JobItem));
      return { ...claim, expiresAt };
    });
  }

  /**
   * Returns a running item to `pending` without recording an outcome. The owner of the current
   * generation may release its lease even after expiry, as long as nobody reclaimed it.
   */
  async releaseLease(claim: Claim): Promise<JobItem> {
    return this.write(['jobItems', 'scheduler'], async (tx) => {
      const item = await this.requireLease(tx, claim, { allowExpired: true });
      const updated: JobItem = { ...item, status: 'pending', lease: null, updatedAt: this.timestamp() };
      await request(tx.objectStore('jobItems').put(updated));
      return updated;
    });
  }

  // Results

  /**
   * Atomically stores a validated transcript track and the item checkpoint for the claim.
   *
   * A complete track replaces the stored track and completes the item. An incomplete track is
   * stored only when no complete track exists under the same identity, and the item moves to
   * `needs_review` with `incomplete_transcript`, so the last valid complete transcript survives.
   * Content identical to the stored track keeps its `updatedAt` and `contentRevision`.
   * Repeating a completed request with the same claim and content returns the stored state
   * unchanged; a different payload for an already settled claim is rejected as stale.
   */
  async saveTranscriptResult(claimInput: Claim, input: TranscriptTrackInput, fallback = false): Promise<SaveResultOutcome> {
    const track = this.validate(() => parseTranscriptTrack(input));
    const claim = { ...this.validate(() => parseClaim(claimInput)) };
    if (track.videoId !== claim.videoId) {
      throw new StorageError('identity_mismatch', 'The transcript belongs to a different video than the claim.');
    }
    const content = serializeTrackContent(track);
    const completion = track.complete ? { owner: claim.owner, resultFingerprint: await fingerprintContent(content) } : null;

    return this.write(['videos', 'tracks', 'jobItems', 'scheduler'], async (tx) => {
      const items = tx.objectStore('jobItems');
      const tracks = tx.objectStore('tracks');
      const current = await getRequired<JobItem>(tx, 'jobItems', [claim.jobId, claim.videoId], 'job item');
      if (
        current.status === 'completed' && current.generation === claim.generation && current.trackKey === track.trackKey
        && completion && current.completion?.owner === completion.owner
        && current.completion.resultFingerprint === completion.resultFingerprint
      ) {
        const stored = await getRequired<TranscriptTrack>(tx, 'tracks', [track.videoId, track.trackKey], 'track');
        return { item: current, track: stored, trackWritten: false, duplicate: true };
      }
      const item = await this.requireLease(tx, claim, { allowExpired: false });
      if (!await request(tx.objectStore('videos').getKey(track.videoId))) {
        throw new StorageError('not_found', 'The video must be stored before its transcript.');
      }

      const existing = await request(tracks.get([track.videoId, track.trackKey])) as TranscriptTrack | undefined;
      const preserved = !track.complete && existing?.complete ? existing : null;
      const stored = preserved ?? mergeTrack(existing, track, content);
      if (!preserved) await request(tracks.put(stored));

      const updated: JobItem = {
        ...item,
        status: track.complete ? 'completed' : 'needs_review',
        lease: null,
        retryAt: null,
        trackKey: track.trackKey,
        ...(fallback ? { fallbackLanguage: track.language } : {}),
        completion,
        error: track.complete ? null : {
          code: 'incomplete_transcript',
          detail: preserved ? 'The acquired transcript was incomplete; the previous complete transcript was kept.' : 'The acquired transcript was incomplete.',
        },
        updatedAt: this.timestamp(),
      };
      await request(items.put(updated));
      return { item: updated, track: stored, trackWritten: !preserved, duplicate: false };
    });
  }

  /** Settles a claimed item without a transcript, for example when captions are absent. */
  async recordItemOutcome(claim: Claim, outcome: ItemOutcome): Promise<JobItem> {
    const { status, error, retryAt } = this.validate(() => {
      parseClaim(claim);
      check(isRecord(outcome), 'outcome', 'must be an object');
      check(isJobItemOutcomeStatus(outcome.status), 'outcome.status', 'must be a non-success outcome status');
      check(outcome.retryAt === null || isNonNegativeSafeInteger(outcome.retryAt), 'outcome.retryAt', 'must be null or epoch milliseconds');
      check(
        outcome.retryAt === null || outcome.status === 'retryable_error' || outcome.status === 'deferred_live',
        'outcome.retryAt',
        'is only allowed for retryable_error and deferred_live',
      );
      check(outcome.status !== 'retryable_error' || outcome.retryAt !== null, 'outcome.retryAt', 'is required for retryable_error');
      return { status: outcome.status, retryAt: outcome.retryAt, error: parseOperationalError(outcome.error, 'outcome.error') };
    });
    return this.write(['jobs', 'jobItems', 'scheduler'], async (tx) => {
      const item = await this.requireLease(tx, claim, { allowExpired: false });
      const job = await getRequired<Job>(tx, 'jobs', claim.jobId, 'job');
      const failures = (item.failures ?? 0) + Number(status === 'retryable_error' || status === 'failed');
      const updated: JobItem = { ...item, status, error, retryAt, failures, lease: null, updatedAt: this.timestamp() };
      if (job.options.provider && error) await request(tx.objectStore('jobs').put({ ...job, error, updatedAt: updated.updatedAt }));
      await request(tx.objectStore('jobItems').put(updated));
      return updated;
    });
  }

  /** Returns a settled item to `pending` for an explicit, selective retry. */
  async requeueItem(jobId: string, videoId: string, retryOnly = false): Promise<JobItem> {
    return this.write(['jobs', 'jobItems'], async (tx) => {
      const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
      if (job.status === 'finished' || job.status === 'cancelled') {
        throw new StorageError('illegal_transition', `Items of a ${job.status} job cannot be requeued.`);
      }
      const item = await getRequired<JobItem>(tx, 'jobItems', [jobId, videoId], 'job item');
      if (retryOnly && (item.status === 'completed' || item.status === 'retryable_error')) {
        throw new StorageError('illegal_transition', 'Automatic retries and successful items cannot be manually retried.');
      }
      if (item.status === 'running' || !canTransitionJobItem(item.status, 'pending')) {
        throw new StorageError('illegal_transition', `A ${item.status} item cannot be requeued.`);
      }
      const updated: JobItem = {
        ...item, status: 'pending', fallbackLanguage: undefined, failures: 0, retryAt: null,
        completion: null, error: null, updatedAt: this.timestamp(),
      };
      await request(tx.objectStore('jobItems').put(updated));
      return updated;
    });
  }

  private validateClaimRequest(owner: unknown, leaseMs: unknown): void {
    this.validate(() => {
      check(isOpaqueId(owner), 'owner', 'must be an opaque identifier');
      check(Number.isSafeInteger(leaseMs) && (leaseMs as number) > 0, 'leaseMs', 'must be a positive safe integer');
    });
  }

  private async requireRunningJob(tx: IDBTransaction, jobId: string): Promise<void> {
    const job = await getRequired<Job>(tx, 'jobs', jobId, 'job');
    if (job.options.provider) {
      throw new StorageError('illegal_transition', 'Runner jobs require a global step reservation.');
    }
    if (job.status !== 'running') {
      throw new StorageError('job_not_running', `Items of a ${job.status} job cannot be claimed.`);
    }
  }

  private async applyClaim(tx: IDBTransaction, item: JobItem, owner: string, leaseMs: number, now: number, stepGeneration?: number): Promise<Claim> {
    const generation = item.generation + 1;
    const expiresAt = now + leaseMs;
    const updatedAt = toUtcTimestamp(now);
    const items = tx.objectStore('jobItems');
    const matchingItems = await request(items.index('byVideoId').getAll(item.videoId)) as JobItem[];
    // Eligibility was checked in this transaction. Fence any replaced claim, including
    // an unexpired lease on a cancelled job that was ignored during eligibility checks.
    for (const other of matchingItems) {
      if (other.jobId !== item.jobId && other.lease !== null) {
        await request(items.put({ ...other, status: 'pending', lease: null, updatedAt } satisfies JobItem));
      }
    }
    await request(items.put({
      ...item,
      status: 'running',
      attempts: item.attempts + 1,
      retryAt: null,
      lease: { owner, expiresAt, ...(stepGeneration !== undefined ? { stepGeneration } : {}) },
      generation,
      updatedAt,
    } satisfies JobItem));
    return { jobId: item.jobId, videoId: item.videoId, owner, generation, expiresAt };
  }

  /** Reads the claimed item and verifies that the claim still owns its current lease. */
  private async requireLease(tx: IDBTransaction, claim: Claim, { allowExpired }: { allowExpired: boolean }): Promise<JobItem & { lease: Lease }> {
    this.validate(() => parseClaim(claim));
    const item = await getRequired<JobItem>(tx, 'jobItems', [claim.jobId, claim.videoId], 'job item');
    if (item.status !== 'running' || item.generation !== claim.generation || item.lease?.owner !== claim.owner) {
      throw new StorageError('stale_claim', 'The claim no longer owns this item; another attempt has replaced or settled it.');
    }
    if (!allowExpired && item.lease.expiresAt <= this.now()) {
      throw new StorageError('lease_expired', 'The lease expired; claim the item again before writing.');
    }
    if (item.lease.stepGeneration !== undefined && !allowExpired) {
      await requireStep(tx, { ...claim, generation: item.lease.stepGeneration }, claim.jobId, this.now());
    }
    return { ...item, lease: item.lease };
  }
}

async function extendDeadline(tx: IDBTransaction, job: Job, until: number, catalog = false) {
  if (!job.options.provider) throw new StorageError('illegal_transition', 'A runner job is required.');
  const scope = catalog ? 'catalog' : job.options.provider;
  const scheduler = tx.objectStore('scheduler');
  const previous = await request(scheduler.get(scope)) as number | undefined;
  if (until > (previous ?? 0)) await request(scheduler.put(until, scope));
}

function matchesStep(slot: StepLease | undefined, lease: StepLease, jobId: string): slot is StepLease {
  return !!slot && !slot.revoked && slot.owner === lease.owner && slot.jobId === jobId && lease.jobId === jobId
    && slot.generation === lease.generation;
}

function ownsStep(slot: StepLease | undefined, lease: StepLease, jobId: string, now: number) {
  return matchesStep(slot, lease, jobId) && slot.expiresAt > now;
}

async function requireStep(tx: IDBTransaction, lease: StepLease, jobId: string, now: number): Promise<void> {
  const slot = await request(tx.objectStore('scheduler').get('slot')) as StepLease | undefined;
  if (!ownsStep(slot, lease, jobId, now)) {
    throw new StorageError('stale_claim', 'The runner no longer owns this step.');
  }
}

function parseClaim(claim: unknown): Claim {
  check(isRecord(claim), 'claim', 'must be an object');
  check(isOpaqueId(claim.jobId), 'claim.jobId', 'must be an opaque identifier');
  check(isVideoId(claim.videoId), 'claim.videoId', 'must be a YouTube video ID');
  check(isOpaqueId(claim.owner), 'claim.owner', 'must be an opaque identifier');
  check(Number.isSafeInteger(claim.generation) && (claim.generation as number) > 0, 'claim.generation', 'must be a positive safe integer');
  return claim as unknown as Claim;
}

/** Walks an index range. An asynchronous match may issue requests in the same transaction. */
function findFirst(index: IDBIndex, query: IDBValidKey, matches: (item: JobItem) => boolean | Promise<boolean>): Promise<JobItem | undefined> {
  return new Promise((resolve, reject) => {
    const req = index.openCursor(query);
    req.onsuccess = async () => {
      try {
        const cursor = req.result;
        if (!cursor) resolve(undefined);
        else if (await matches(cursor.value as JobItem)) resolve(cursor.value as JobItem);
        else cursor.continue();
      } catch (error) {
        reject(error);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

/** True when an unexpired lease on the video belongs to an item of a job that can still use it. */
async function hasActiveLease(tx: IDBTransaction, videoId: string, now: number): Promise<boolean> {
  const jobs = tx.objectStore('jobs');
  const leased = await findFirst(tx.objectStore('jobItems').index('byVideoId'), videoId, async (item) => {
    if (item.lease === null || item.lease.expiresAt <= now) return false;
    const job = await request(jobs.get(item.jobId)) as Job | undefined;
    return job !== undefined && job.status !== 'finished' && job.status !== 'cancelled';
  });
  return leased !== undefined;
}

async function getRequired<T>(tx: IDBTransaction, store: StoreName, key: IDBValidKey, label: string): Promise<T> {
  const value = await request(tx.objectStore(store).get(key)) as T | undefined;
  if (value === undefined) throw new StorageError('not_found', `The ${label} does not exist.`);
  return value;
}

/**
 * Stores a video and retains previously known fields when access has been lost.
 */
async function upsertVideo(tx: IDBTransaction, video: Video): Promise<Video> {
  const videos = tx.objectStore('videos');
  const existing = await request(videos.get(video.videoId)) as Video | undefined;
  if (video.metadata === null && existing && existing.channel.channelId !== video.channel.channelId) {
    throw new StorageError('identity_mismatch', 'The video was previously recorded for a different channel.');
  }
  const previous = existing?.metadata;
  const { metadata } = video;
  let stored = video;
  if (previous && metadata === null) {
    stored = { ...video, metadata: previous };
  } else if (previous && metadata && existing.channel.channelId === video.channel.channelId
    && (video.availability === 'unavailable' || video.availability === 'restricted')) {
    stored = {
      ...video,
      metadata: {
        ...metadata,
        description: metadata.description.status === 'unavailable' ? previous.description : metadata.description,
        publishedAt: metadata.publishedAt ?? previous.publishedAt,
        durationMs: metadata.durationMs ?? previous.durationMs,
        language: metadata.language === 'und' ? previous.language : metadata.language,
        chapters: metadata.chapters ?? previous.chapters,
        authors: metadata.authors.length === 0 ? previous.authors : metadata.authors,
        speakers: metadata.speakers.length === 0 ? previous.speakers : metadata.speakers,
      },
    };
  }
  await request(videos.put(stored));
  return stored;
}

/**
 * Internal fingerprint used only to recognize a replay. It is not a canonical source
 * hash and must never be used in place of the renderer's `sha256:` hashes.
 */
async function fingerprintContent(content: string): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    throw new StorageError('unsupported_environment', 'The Web Crypto API is unavailable here; use the store from a secure extension context.');
  }
}

function mergeTrack(existing: TranscriptTrack | undefined, track: TranscriptTrackInput, content: string): TranscriptTrack {
  if (existing && serializeTrackContent(existing) === content) {
    return { ...track, updatedAt: existing.updatedAt, contentRevision: existing.contentRevision };
  }
  const updatedAt = existing && utcTimestampSortKey(existing.updatedAt) > utcTimestampSortKey(track.extractedAt)
    ? existing.updatedAt
    : track.extractedAt;
  return { ...track, updatedAt, contentRevision: (existing?.contentRevision ?? 0) + 1 };
}

/**
 * A waiting item is due once its retry time has passed. A deferred live item without a retry
 * time waits for an explicit requeue, so it is never reclaimed in a loop.
 */
function isDue(item: JobItem, now: number): boolean {
  if (item.retryAt === null) return item.status !== 'deferred_live';
  return item.retryAt <= now;
}

/** Reclaim interrupted work first. Only an inventory with no due or scheduled work can finish. */
async function nextItemWork(index: IDBIndex, jobId: string, now: number): Promise<{ item: JobItem } | { wakeAt: number } | null> {
  let wakeAt = Infinity;
  for (const status of ['running', 'retryable_error', 'pending', 'deferred_live'] as const) {
    const item = await findFirst(index, [jobId, status], candidate => {
      if (isDue(candidate, now)) return true;
      if (candidate.retryAt !== null) wakeAt = Math.min(wakeAt, candidate.retryAt);
      return false;
    });
    if (item) return { item };
  }
  return Number.isFinite(wakeAt) ? { wakeAt } : null;
}

function requireOpenDiscovery(job: Job): void {
  if (job.status === 'finished' || job.status === 'cancelled') {
    throw new StorageError('illegal_transition', `A ${job.status} job cannot record discovery.`);
  }
  if (job.discovery.complete || job.discovery.limited) {
    throw new StorageError('illegal_transition', 'Discovery is already complete for this job.');
  }
}

const availabilityStatuses = {
  live_or_upcoming: 'deferred_live',
  unavailable: 'unavailable',
  restricted: 'restricted',
  metadata_error: 'needs_review',
} as const;

export function catalogOutcome(availability: Exclude<Video['availability'], 'available'>): ItemOutcome {
  return {
    status: availabilityStatuses[availability],
    retryAt: null,
    error: availability === 'metadata_error' ? { code: 'malformed_response', detail: null } : null,
  };
}

function newItem(jobId: string, video: Video, now: string): JobItem {
  return {
    jobId,
    videoId: video.videoId,
    ...(video.availability === 'available' ? { status: 'pending' as const, retryAt: null, error: null }
      : catalogOutcome(video.availability)),
    attempts: 0,
    lease: null,
    generation: 0,
    trackKey: null,
    updatedAt: now,
  };
}
