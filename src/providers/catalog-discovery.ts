import { isOpaqueId, type Job } from '../domain/jobs';
import type { Video, VideoAvailability } from '../domain/records';
import type { CorpusStore } from '../storage/corpus-store';
import { StorageError } from '../storage/errors';
import { CatalogError, checkCancellation, type CatalogErrorCode } from './catalog-error';
import type { CatalogProvider, ResolvedChannel } from './youtube-catalog';

const maxPagesPerRun = 1_000;
const limitations = Object.freeze([
  'The inventory covers entries returned by the channel uploads playlist during this scan. The playlist can change while it is being scanned.',
  'Unlisted, private, removed, and otherwise inaccessible videos may be absent from the playlist or metadata response.',
  'The catalog describes Data API metadata access. Playback and caption access are separate.',
]);

export interface DiscoveryResult {
  jobId: string;
  /** True when a successful scan has durably processed the last uploads page. */
  complete: boolean;
  videos: Video[];
  counts: Record<VideoAvailability | 'total', number>;
  error: CatalogError | null;
  limitations: readonly string[];
}

interface DiscoveryOptions {
  signal?: AbortSignal;
}

interface ResumeOptions extends DiscoveryOptions {
  /** Restart an incomplete scan from page one without clearing its inventory. */
  restart?: boolean;
}

const storageErrors: Partial<Record<StorageError['code'], CatalogErrorCode>> = {
  identity_mismatch: 'identity_mismatch',
  stale_discovery: 'stale_discovery',
  illegal_transition: 'discovery_closed',
};

function catalogFailure(error: unknown): CatalogError {
  if (error instanceof CatalogError) return error;
  return new CatalogError(error instanceof StorageError ? storageErrors[error.code] ?? 'storage' : 'storage');
}

function summarize(jobId: string, videos: Video[], committed: boolean, error: CatalogError | null): DiscoveryResult {
  const counts = { total: videos.length, available: 0, restricted: 0, live_or_upcoming: 0, unavailable: 0, metadata_error: 0 };
  for (const video of videos) counts[video.availability]++;
  return { jobId, complete: committed && error === null, videos, counts, error, limitations };
}

/** Connects catalog reads to durable discovery checkpoints. Network I/O finishes before page writes. */
export class CatalogDiscovery {
  constructor(private readonly provider: CatalogProvider, private readonly store: CorpusStore) {}

  async start(input: string, jobId: string, { signal }: DiscoveryOptions = {}): Promise<DiscoveryResult> {
    let source: ResolvedChannel;
    let job: Job;
    try {
      if (!isOpaqueId(jobId)) throw new CatalogError('invalid_input');
      checkCancellation(signal);
      source = await this.provider.resolveChannel(input, signal);
      checkCancellation(signal);
      await this.store.putChannel(source.channel);
      checkCancellation(signal);
      job = await this.store.createJob({
        jobId,
        channelId: source.channel.channelId,
        status: 'paused',
        options: { preferredLanguages: [], refreshCompleted: false },
      });
    } catch (error) {
      const failure = error instanceof StorageError && error.code === 'conflict'
        ? new CatalogError('discovery_conflict')
        : catalogFailure(error);
      return summarize(jobId, [], false, failure);
    }
    return this.scan(job, source, signal);
  }

  async resume(jobId: string, { restart = false, signal }: ResumeOptions = {}): Promise<DiscoveryResult> {
    if (!isOpaqueId(jobId)) return summarize(jobId, [], false, new CatalogError('invalid_input'));
    let job: Job | undefined;
    try {
      job = await this.store.getJob(jobId);
      if (!job) throw new CatalogError('discovery_not_found');
      checkCancellation(signal);
      if (job.discovery.complete && !restart) return this.readResult(jobId, null);
      if (job.discovery.complete || job.status === 'finished' || job.status === 'cancelled') throw new CatalogError('discovery_closed');

      // Resume by stable identity even if the user's original handle has since changed.
      const source = await this.provider.resolveChannel(job.channelId, signal);
      if (source.channel.channelId !== job.channelId) throw new CatalogError('identity_mismatch');
      checkCancellation(signal);
      await this.store.putChannel(source.channel);
      checkCancellation(signal);
      if (restart) job = await this.store.restartDiscovery(jobId, job.discovery);
      return this.scan(job, source, signal);
    } catch (error) {
      const failure = catalogFailure(error);
      return job ? this.readResult(jobId, failure) : summarize(jobId, [], false, failure);
    }
  }

  /** Adds one verified video without creating a channel scan job. */
  async importVideo(input: string, signal?: AbortSignal): Promise<Video> {
    try {
      const video = await this.provider.resolveVideo(input, signal);
      checkCancellation(signal);
      await this.store.putChannel(video.channel);
      checkCancellation(signal);
      return await this.store.putVideo(video);
    } catch (error) {
      throw catalogFailure(error);
    }
  }

  private async scan(job: Job, { channel, uploadsPlaylistId }: ResolvedChannel, signal?: AbortSignal): Promise<DiscoveryResult> {
    let error: CatalogError | null = null;
    const seen = new Set(job.discovery.previousCursors);
    try {
      for (let pages = 0; !job.discovery.complete; pages++) {
        checkCancellation(signal);
        if (pages >= maxPagesPerRun) throw new CatalogError('pagination_limit');

        const { cursor, revision = 0 } = job.discovery;
        if (cursor !== null) seen.add(cursor);
        const { videoIds, nextCursor } = await this.provider.listUploads(uploadsPlaylistId, cursor, signal);
        if (nextCursor !== null && seen.has(nextCursor)) throw new CatalogError('repeated_page_token');

        const videos = await this.provider.getVideos(channel, videoIds, signal);
        checkCancellation(signal);
        job = await this.store.recordDiscoveryPage(job.jobId, {
          videos,
          expectedCursor: cursor,
          expectedRevision: revision,
          cursor: nextCursor,
          complete: nextCursor === null,
        });
      }
    } catch (cause) {
      error = catalogFailure(cause);
    }
    return this.readResult(job.jobId, error);
  }

  private async readResult(jobId: string, error: CatalogError | null): Promise<DiscoveryResult> {
    try {
      const { job, videos } = await this.store.getDiscoveryInventory(jobId);
      return summarize(jobId, videos, job.discovery.complete, error);
    } catch (cause) {
      return summarize(jobId, [], false, error ?? catalogFailure(cause));
    }
  }
}
