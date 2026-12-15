import { isChannelId } from '../domain/identity';
import {
  changedSelection, countItems, hasCompleteCoverage, isOpaqueId, parseJobOptions, type Claim, type Job, type JobOptions,
} from '../domain/jobs';
import { fitsVideo, hasWellFormedVideoText, parseTranscriptTrack, type TranscriptSource, type Video } from '../domain/records';
import { check } from '../domain/validation';
import { readCatalogPage } from '../providers/catalog-discovery';
import { CatalogError } from '../providers/catalog-error';
import {
  selectCaptionTrack, type CaptionFailure, type CaptionProvider, type CaptionResult,
} from '../providers/caption-contract';
import type { CatalogProvider } from '../providers/youtube-catalog';
import { catalogOutcome, isRestriction, selectionRejection, type CorpusStore, type StepFailure } from '../storage/corpus-store';
import { StorageError } from '../storage/errors';

export type RunnerOptions = JobOptions & { provider: TranscriptSource };

interface Dependencies {
  store: CorpusStore;
  catalog?: CatalogProvider;
  providers: Partial<Record<TranscriptSource, CaptionProvider>>;
  now?: () => number;
  timeoutMs?: number;
}

interface RunnerStep extends StepFailure {
  target: Claim | { revision: number };
  cleanup?: (settled: boolean) => Promise<void>;
}

const defaultLeaseMs = 60_000;
const cleanupMs = 1_000;
const settlementMarginMs = 5_000;
const error = (code: string) => ({ code, detail: null });
const backoff = (failures: number) => 1_000 * 2 ** failures;

export class JobRunner {
  private readonly now: () => number;
  private readonly store: CorpusStore;
  private readonly timeout: number;
  private readonly leaseMs: number;
  // Only for immediate cancellation. IndexedDB decides whether any write can commit.
  private readonly active = new Map<string, AbortController>();
  private cleanup: Promise<void> = Promise.resolve();

  constructor(private readonly deps: Dependencies) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.timeout = deps.timeoutMs ?? 40_000;
    check(Number.isSafeInteger(this.timeout) && this.timeout > 0 && this.timeout < defaultLeaseMs,
      'timeoutMs', 'must be positive and shorter than 60 seconds');
    this.leaseMs = Math.max(defaultLeaseMs, this.timeout + cleanupMs + settlementMarginMs);
  }

  async start(jobId: string, channelId: string, input: RunnerOptions): Promise<Job> {
    const options = parseJobOptions(input);
    check(isOpaqueId(jobId) && isChannelId(channelId) && options.provider, 'job', 'requires valid IDs and a provider');
    const existing = await this.store.getJob(jobId);
    if (!existing) {
      try {
        return await this.store.createJob({ jobId, channelId, options, status: 'running' });
      } catch (cause) {
        if (!(cause instanceof StorageError && cause.code === 'conflict')) throw cause;
      }
    }
    const job = existing ?? await this.store.getJob(jobId);
    if (job?.channelId !== channelId || JSON.stringify(job.options) !== JSON.stringify(options)) {
      throw new StorageError('conflict', 'This job ID already identifies a different request.');
    }
    return job;
  }

  pause(jobId: string) { return this.stop(jobId, 'paused'); }
  cancel(jobId: string) { return this.stop(jobId, 'cancelled'); }
  resume(jobId: string) { return this.store.setJobStatus(jobId, 'running'); }

  private async stop(jobId: string, status: 'paused' | 'cancelled') {
    const job = await this.store.setJobStatus(jobId, status);
    this.active.get(jobId)?.abort();
    return job;
  }

  async retry(jobId: string, videoId: string, newJobId?: string) {
    if (newJobId !== undefined) return this.store.createRetry(jobId, videoId, newJobId);
    return this.store.requeueItem(jobId, videoId, true);
  }

  listJobs() { return this.store.listRunnerJobs(); }

  async dashboard(jobId?: string) {
    const history = (await this.store.listRunnerJobs()).map(({ jobId, channelId, status, createdAt }) =>
      ({ jobId, channelId, status, createdAt }));
    const selected = jobId ?? history.find(j => j.status === 'running')?.jobId ?? history[0]?.jobId;
    if (!selected) return { history, current: null };
    const { job, items, retryAt } = await this.store.snapshot(selected);
    check(job.options.provider, 'job', 'requires a runner job');
    const rows = [];
    for (const [index, item] of items.entries()) {
      const { videoId, trackKey } = item;
      let track = null;
      if (item.status === 'completed') {
        if (!trackKey) {
          items[index] = changedSelection(item, 'missing_selection');
        } else {
          try {
            const source = await this.store.readExportSource(videoId, trackKey, { job, primary: item });
            track = { language: source.track.language, source: source.track.source };
          } catch (cause) {
            items[index] = changedSelection(item, selectionRejection(cause));
          }
        }
      }
      const { status, error, fallbackLanguage } = items[index];
      rows.push({
        status, videoId, reason: error?.code, fallback: !!fallbackLanguage,
        reused: status === 'completed' && !item.completion,
        track, retryable: ['failed', 'no_captions', 'needs_review', 'language_unavailable'].includes(item.status),
      });
    }
    return { history, current: {
      ...this.summarize({ job, items, retryAt }), error: job.error?.code,
      jobId: selected, channelId: job.channelId, options: job.options, rows,
    } };
  }

  async launch(jobId: string, input: string, individual: boolean, options: RunnerOptions) {
    const catalog = this.deps.catalog;
    if (!catalog) throw new CatalogError('invalid_configuration');
    const deadline = await this.store.catalogDeadline();
    if (deadline > this.now()) throw new CatalogError('rate_limited', deadline);
    try {
      if (individual) {
        await this.store.importJob(jobId, await catalog.resolveVideo(input), options);
      } else {
        const { channel } = await catalog.resolveChannel(input);
        await this.start(jobId, channel.channelId, options);
      }
    } catch (cause) {
      // Resolution can be throttled before there is a job to own the cooldown.
      if (cause instanceof CatalogError && cause.retryAt !== null) await this.store.extendCatalogDeadline(cause.retryAt);
      throw cause;
    }
  }

  async progress(jobId: string) {
    return this.summarize(await this.store.snapshot(jobId));
  }

  private summarize({ job, items, retryAt }: Awaited<ReturnType<CorpusStore['snapshot']>>) {
    const { counts, settled } = countItems(items);
    return {
      status: job.status, retryAt, discovered: items.length, counts, settled, discoveryComplete: job.discovery.complete,
      languageFallbacks: items.filter(item => item.fallbackLanguage).length,
      limited: job.discovery.limited ?? false, error: job.error,
      allSuccessful: hasCompleteCoverage(job, counts.completed, items.length),
    };
  }

  /** Process at most one page or video. The returned epoch is a hint, never a grant of ownership. */
  async step(): Promise<number | null> {
    const work = await this.store.reserveStep(crypto.randomUUID(), this.leaseMs);
    if ('wakeAt' in work) return work.wakeAt;
    const { job, lease, claim, failures } = work;
    // Keep the scope and deadline for the storage pause if the first settlement rolls back.
    const step: RunnerStep = { lease, target: claim ?? { revision: job.discovery.revision ?? 0 }, catalog: claim === null };
    const controller = new AbortController();
    this.active.set(job.jobId, controller);
    let settled = false;
    try {
      if (claim) await this.process(job, step, claim, failures, controller);
      else await this.discover(job, step, controller);
      settled = true;
    } catch (cause) {
      if (!stale(cause)) await this.pauseStep(step, 'paused', 'storage');
    } finally {
      if (this.active.get(job.jobId) === controller) this.active.delete(job.jobId);
      // Start late settlement only once the ordinary timeout has committed or failed.
      this.cleanup = step.cleanup?.(settled) ?? Promise.resolve();
      await this.store.releaseStep(lease);
    }
    return this.now();
  }

  /** The coordinator retains its Web Lock even when a timed-out step has already settled. */
  waitForCleanup() { return this.cleanup; }

  private async pauseStep(step: StepFailure, status: 'auth_required' | 'paused', code: string) {
    try {
      await this.store.setJobStatus(step.lease.jobId, status, error(code), step);
    } catch (cause) {
      if (!stale(cause)) throw cause;
    }
  }

  private async bounded<T>(controller: AbortController, step: RunnerStep, run: (signal: AbortSignal) => Promise<T>,
    captionFailure?: (result: T) => { code: string; until?: number } | undefined) {
    const { signal } = controller;
    const { timeout } = this;
    signal.throwIfAborted();
    const timer = setTimeout(() => controller.abort(new DOMException('Deadline reached', 'TimeoutError')), timeout);
    // Allow a bounded interval for the adapter to report HTTP restrictions before settling the step.
    let grace: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    let onAbort!: () => void;
    const stalled = new Promise<never>((_, reject) => {
      onAbort = () => {
        grace = setTimeout(() => {
          expired = true;
          reject(signal.reason);
        }, cleanupMs);
      };
    });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const operation = run(signal);
      step.cleanup = async settled => {
        if (!expired) return;
        const late = await operation.then(result => captionFailure?.(result), cause =>
          step.catalog && cause instanceof CatalogError ? { code: cause.code, until: cause.retryAt ?? undefined } : undefined);
        if (!late) return;
        const { code, until } = late;
        if (timedOut(signal) && isRestriction(code)) {
          const status = code === 'authorization' || code === 'auth_required' ? 'auth_required' : 'paused';
          // An expired lease can prevent the timeout itself from committing. There is then no retry to undo.
          const pause = (state: 'auth_required' | 'paused', reason: string) => settled
            ? this.store.pauseAfterTimeout(step.lease, step.target, state, error(reason), until)
            : this.pauseStep({ ...step, providerError: code, cooldownUntil: until }, state, reason);
          try {
            await pause(status, code);
          } catch (cause) {
            if (!(cause instanceof StorageError)) throw cause;
            await pause('paused', 'storage');
          }
        } else if (until !== undefined) {
          await this.store.extendCooldown(step.lease.jobId, until, step.catalog);
        }
      };
      return await Promise.race([stalled, operation]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      clearTimeout(grace);
    }
  }

  private async discover(job: Job, step: RunnerStep, controller: AbortController) {
    const { lease } = step;
    const catalog = this.deps.catalog;
    try {
      if (!catalog) throw new CatalogError('invalid_configuration');
      const known = job.options.limit ? new Set((await this.store.listJobItems(job.jobId)).map(i => i.videoId)) : undefined;
      const checkOwnership = () => this.store.checkStep(lease);
      const { page, channel } = await this.bounded(controller, step, async signal => {
        await checkOwnership();
        signal.throwIfAborted();
        const source = await catalog.resolveChannel(job.channelId, signal);
        return { page: await readCatalogPage(catalog, job, source, signal, known, checkOwnership), channel: source.channel };
      });
      controller.signal.throwIfAborted();
      await this.store.recordDiscoveryPage(job.jobId, page, lease, channel);
    } catch (cause) {
      const failure = timedOut(controller.signal) && (!(cause instanceof CatalogError) || cause.code === 'cancelled')
        ? new CatalogError('timeout') : cause;
      if (!(failure instanceof CatalogError)) throw failure;
      const { code, retryAt } = failure;
      step.cooldownUntil = retryAt ?? undefined;
      step.providerError = code;
      const failures = job.discovery.failures ?? 0;
      const retry = (code === 'network' || code === 'timeout') && failures < 2;
      await this.store.setJobStatus(job.jobId, retry ? 'running' : code === 'authorization' ? 'auth_required' : 'paused',
        error(code), { ...step,
          retryAt: retry ? Math.max(this.now() + backoff(failures), retryAt ?? 0) : undefined });
    }
  }

  private async process(job: Job, step: RunnerStep, claim: Claim, failures: number, controller: AbortController) {
    const { videoId } = claim;
    const video = await this.store.getVideo(videoId);
    if (!video || video.videoId !== videoId || video.channel.channelId !== job.channelId) {
      return this.failure(claim, step, failures, { status: 'identity_mismatch' });
    }
    if (video.availability !== 'available') return this.store.recordItemOutcome(claim, catalogOutcome(video.availability));
    // A legacy job may have admitted malformed text before canonical validation existed.
    if (!hasWellFormedVideoText(video)) return this.store.recordItemOutcome(claim, catalogOutcome('metadata_error'));
    const { provider, refreshCompleted, refreshVideoIds, requestedLanguage, allowFallback, preferredLanguages } = job.options;
    const policy = { requestedLanguage, allowFallback, preferredLanguages };
    const handleInvalidTrack = (cause: unknown) => {
      if (!(cause instanceof StorageError && cause.code === 'invalid_input')) throw cause;
      return this.failure(claim, step, failures, { status: 'malformed' });
    };
    if (!refreshCompleted && !refreshVideoIds?.includes(videoId)) {
      const tracks = (await this.store.listTracksByVideo(videoId)).filter(track => track.complete);
      if (tracks.length) {
        const compatible = tracks.filter(track => track.source === provider && fitsVideo(track, video));
        const choice = selectCaptionTrack(compatible, video.metadata?.language ?? null, policy);
        if (choice.status === 'selected') {
          return this.store.reuseTrack(claim, choice.candidate, choice.selection.fallback).catch(handleInvalidTrack);
        }
        return this.store.recordItemOutcome(claim, { status: 'needs_review', retryAt: null, error: error('incompatible_track') });
      }
    }
    const adapter = provider && this.deps.providers[provider];
    if (!adapter) return this.failure(claim, step, failures, { status: 'disabled' });
    // Recheck after the asynchronous reads and before contacting the provider.
    await this.store.renewLease(claim, this.leaseMs);
    let result: CaptionResult;
    try {
      result = await this.bounded(controller, step, signal => adapter.acquire(video, policy, signal),
        late => late.status === 'success' ? undefined : { code: late.status, until: this.captionDeadline(late, adapter) });
    } catch {
      result = { status: timedOut(controller.signal) ? 'timeout' : 'transient' };
    }
    if (controller.signal.aborted && result.status === 'success') {
      if (!timedOut(controller.signal)) return;
      result = { status: 'timeout' };
    }
    if (result.status === 'cancelled' && timedOut(controller.signal)) result = { ...result, status: 'timeout' };
    if (result.status !== 'success') {
      step.cooldownUntil = this.captionDeadline(result, adapter);
      return this.failure(claim, step, failures, result);
    }
    if (!result.track?.complete) return this.failure(claim, step, failures, { status: 'incomplete' });
    if (result.track.videoId !== videoId || result.track.source !== provider) {
      return this.failure(claim, step, failures, { status: 'identity_mismatch' });
    }
    const track = validatedTrack(result, video, job.options);
    if (!track) return this.failure(claim, step, failures, { status: 'malformed' });
    return this.store.saveTranscriptResult(claim, track, requestedLanguage !== undefined && requestedLanguage !== track.language)
      .catch(handleInvalidTrack);
  }

  private captionDeadline({ status, retryAfterMs }: CaptionFailure, adapter: CaptionProvider) {
    const cooldown = status === 'cancelled' || status === 'timeout' ? adapter.cooldownUntil : undefined;
    if (retryAfterMs && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0) {
      return Math.max(cooldown ?? 0, Math.min(Number.MAX_SAFE_INTEGER, this.now() + retryAfterMs));
    }
    return cooldown;
  }

  private async failure(claim: Claim, step: StepFailure, failures: number, { status }: CaptionFailure) {
    const { cooldownUntil: cooldown } = step;
    const outcome = async (state: 'retryable_error' | 'failed' | 'needs_review' | 'no_captions' | 'language_unavailable' | 'unavailable',
      retryAt: number | null = null) => {
      if (cooldown !== undefined) await this.store.extendCooldown(claim.jobId, cooldown);
      return this.store.recordItemOutcome(claim, { status: state, retryAt, error: error(status) });
    };
    switch (status) {
      case 'transient': case 'timeout':
        return failures >= 2 ? outcome('failed') : outcome('retryable_error', Math.max(this.now() + backoff(failures), cooldown ?? 0));
      case 'no_captions': case 'language_unavailable': case 'unavailable':
        return outcome(status);
      case 'malformed': case 'identity_mismatch': case 'incomplete': case 'ambiguous': case 'local_input_missing':
        return outcome('needs_review');
      case 'auth_required': case 'consent_refused': case 'restricted': case 'disabled':
      case 'quota_exhausted': case 'rate_limited': case 'cancelled':
        step.providerError = status;
        return this.store.setJobStatus(claim.jobId, status === 'auth_required' ? 'auth_required' : 'paused',
          error(status), step);
    }
  }
}

function stale(cause: unknown) {
  return cause instanceof StorageError && (cause.code === 'stale_claim' || cause.code === 'lease_expired');
}

function validatedTrack(result: Extract<CaptionResult, { status: 'success' }>, video: Video, options: JobOptions) {
  try {
    const track = parseTranscriptTrack(result.track);
    if (track.language !== result.selection.actualLanguage
      || selectCaptionTrack([track], video.metadata?.language ?? null, options).status !== 'selected') return;
    if (!fitsVideo(track, video)) return;
    return track;
  } catch {
    return undefined;
  }
}

function timedOut(signal: AbortSignal) {
  return signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError';
}
