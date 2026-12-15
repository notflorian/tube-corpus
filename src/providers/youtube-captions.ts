import { isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import { parseTranscriptTrack } from '../domain/records';
import { isRecord, isUtcTimestamp } from '../domain/validation';
import { type CaptionAuthorization, TransientAuthorizationFailure } from './caption-authorization';
import { type CaptionCandidate, type CaptionFailure, type CaptionProvider, type CaptionResult, type CaptionVideo, type LanguagePolicy,
  captionQualityFlags, normalizeCaptionCues, pacer, selectCaptionTrack } from './caption-contract';
import { AmbiguousCaptionFile, hasDuplicateMembers, parseTimedText } from './caption-files';
import { CaptionRequestError, CaptionTransport, type RecordFailure } from './caption-transport';

interface ApiCandidate extends CaptionCandidate {
  id: string;
  /** A serving or syncing primary-audio track that is neither forced nor a draft. */
  eligible: boolean;
  revision: string | null;
}

function malformed(): never { throw new CaptionRequestError({ status: 'malformed' }); }

function outcome(error: unknown): CaptionFailure {
  if (error instanceof CaptionRequestError) return error.outcome;
  return { status: error instanceof AmbiguousCaptionFile ? 'ambiguous' : 'malformed' };
}

/** Canonical form of an explicit listed language, or null when the label is not a known BCP 47 tag. */
function listedLanguage(label: string): string | null {
  try {
    const language = Intl.getCanonicalLocales(label)[0];
    return isLanguageTag(language) ? language : null;
  } catch {
    return null;
  }
}

async function candidates(text: string, videoId: string): Promise<ApiCandidate[]> {
  const list: unknown = JSON.parse(text);
  // A repeated member, such as a second snippet videoId, would hide conflicting identity evidence.
  if (hasDuplicateMembers(text) || !isRecord(list) || list.kind !== 'youtube#captionListResponse' || !Array.isArray(list.items)
    || list.error !== undefined || list.nextPageToken !== undefined) return malformed();
  const ids = new Set<string>();
  const tracks = await Promise.all(list.items.map(async (item: unknown): Promise<ApiCandidate | null> => {
    if (!isRecord(item) || item.kind !== 'youtube#caption' || !isRecord(item.snippet)) return malformed();
    const { id, snippet } = item;
    if (typeof id !== 'string' || !id || /[^\x21-\x7e]/.test(id) || id === '.' || id === '..') return malformed();
    if (ids.has(id) || snippet.videoId !== videoId) throw new CaptionRequestError({ status: 'identity_mismatch' });
    ids.add(id);
    const { trackKind, audioTrackType, status, lastUpdated, isDraft } = snippet;
    if (typeof isDraft !== 'boolean' || typeof status !== 'string' || !['serving', 'syncing', 'failed'].includes(status)
      || (lastUpdated !== undefined && !isUtcTimestamp(lastUpdated))
      || (audioTrackType !== undefined && typeof audioTrackType !== 'string')
      || (trackKind !== undefined && typeof trackKind !== 'string')) return malformed();
    if (snippet.language !== undefined && typeof snippet.language !== 'string') return malformed();
    // A track whose explicit label is unusable leaves selection only after every structural and identity check passed.
    const language = snippet.language === undefined ? 'und' : listedLanguage(snippet.language);
    if (language === null) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
    return {
      id, trackKey: 'youtube:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
      language, translated: false, captionType: trackKind === 'ASR' ? 'asr' : trackKind === 'standard' ? 'manual' : 'unknown',
      eligible: status !== 'failed' && !isDraft && trackKind !== 'forced'
        && (audioTrackType === undefined || audioTrackType === 'unknown' || audioTrackType === 'primary'),
      pending: status === 'syncing',
      revision: lastUpdated ?? null,
    };
  }));
  const usable = tracks.filter(track => track !== null);
  // A nonempty list without a single usable language label stays malformed rather than empty.
  if (tracks.length > 0 && usable.length === 0) return malformed();
  return usable;
}

interface Options {
  authorization: CaptionAuthorization;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Monotonic milliseconds for the acquisition deadline, unaffected by wall-clock corrections. */
  monotonic?: () => number;
}

export class YoutubeCaptionProvider implements CaptionProvider {
  private readonly transport: CaptionTransport;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly authorization: CaptionAuthorization;

  constructor({ authorization, fetch: fetcher = globalThis.fetch.bind(globalThis), now = Date.now,
    monotonic = () => performance.now(), timeoutMs = 30_000 }: Options) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError('Invalid caption acquisition timeout');
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.monotonic = monotonic;
    this.authorization = authorization;
    this.transport = new CaptionTransport(fetcher, now);
  }

  get cooldownUntil() { return this.transport.cooldownUntil; }

  async acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult> {
    if (signal.aborted) return { status: 'cancelled' };
    if (!isVideoId(video.videoId)) return { status: 'malformed' };
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
      ? 'timeout' : 'cancelled');
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort('timeout'), this.timeoutMs);
    // Synchronous processing can delay the timer past the deadline, so each processing phase also reads the clock.
    const deadline = this.monotonic() + this.timeoutMs;
    const checkpoint = () => {
      if (!controller.signal.aborted && this.monotonic() >= deadline) controller.abort('timeout');
      if (controller.signal.aborted) {
        throw new CaptionRequestError({ status: controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled' });
      }
    };
    let errorBodyFallback: (() => CaptionFailure) | undefined;
    const interrupted = new Promise<CaptionResult>(resolve => controller.signal.addEventListener('abort', () => {
      resolve(controller.signal.reason === 'timeout' ? errorBodyFallback?.() ?? { status: 'timeout' } : { status: 'cancelled' });
    }, { once: true }));
    try {
      return await Promise.race([
        this.acquireAuthorized(video, policy, controller.signal, checkpoint, fallback => { errorBodyFallback = fallback; }),
        interrupted,
      ]);
    } catch (error) {
      return outcome(error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  private async acquireAuthorized(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal, checkpoint: () => void,
    onErrorBody: (fallback: () => CaptionFailure) => void): Promise<CaptionResult> {
    const { videoId } = video;
    // Metadata is captured before the first asynchronous boundary, so a caller mutating the video cannot change it.
    const original = video.metadata?.language ?? null;
    const durationMs = video.metadata?.durationMs ?? null;
    // Both selection passes use this copy, so a caller mutating the policy or its preferences cannot change the choice.
    // A value that is not an array is kept as is, so selection still rejects it as malformed.
    const { requestedLanguage, allowFallback, preferredLanguages } = policy;
    const frozenPolicy: LanguagePolicy = { requestedLanguage, allowFallback,
      preferredLanguages: Array.isArray(preferredLanguages) ? [...preferredLanguages] : preferredLanguages };
    // An active cooldown keeps its outcome and delay even when the token lookup stalls or the rejected token was evicted.
    this.transport.throwIfCoolingDown(videoId);
    let token: string | null;
    try {
      token = await this.authorization.currentToken();
    } catch (error) {
      // A failed lookup that withdrew no consent keeps the grant, so a later attempt resumes without a new decision.
      if (error instanceof TransientAuthorizationFailure) return { status: 'transient' };
      token = null;
    } finally {
      // A lookup settling once the deadline is reached reports a timeout instead.
      checkpoint();
    }
    if (!token) return { status: 'auth_required' };
    const read = async <T>(trackId: string | null, process: (text: string, failure: RecordFailure) => Promise<T>) => {
      checkpoint();
      // A concurrent cooldown takes priority over a revoked grant.
      this.transport.throwIfCoolingDown(videoId);
      if (!this.authorization.isCurrent(token)) throw new CaptionRequestError({ status: 'auth_required' }, true);
      const { bytes, failure, release } = await this.transport.read(videoId, trackId, token, signal, checkpoint, onErrorBody);
      try {
        checkpoint();
        return await process(new TextDecoder('utf-8', { fatal: true }).decode(bytes), failure);
      } catch (error) {
        // A classified failure replaces the interruption's outcome, so it must not be overwritten when the checkpoint aborts.
        release();
        const { status } = outcome(error);
        if (status === 'timeout' || status === 'cancelled') throw error;
        const recorded = failure(status);
        checkpoint();
        throw new CaptionRequestError(recorded);
      } finally {
        release();
      }
    };
    try {
      const selected = await read(null, async (text, failure) => {
        const tracks = await candidates(text, videoId);
        checkpoint();
        const eligible = tracks.filter(track => track.eligible);
        const choice = selectCaptionTrack(eligible, original, frozenPolicy);
        checkpoint();
        if (choice.status === 'selected') return choice.candidate.pending ? failure('incomplete') : choice;
        const ineligible = eligible.length < tracks.length && selectCaptionTrack(tracks, original, frozenPolicy).status === 'selected';
        checkpoint();
        if (ineligible) return failure('incomplete');
        if (choice.status === 'no_captions' && tracks.length > 0) return { status: 'language_unavailable' } as const;
        return choice.status === 'malformed' || choice.status === 'identity_mismatch' ? failure(choice.status) : choice;
      });
      if (selected.status !== 'selected') return selected;
      const { candidate, selection } = selected;
      return await read<CaptionResult>(candidate.id, async (text, failure) => {
        // Large downloads yield between batches so the deadline and cancellation can interrupt processing.
        const pace = pacer(checkpoint);
        const raw = await parseTimedText('vtt', text, candidate.language, pace);
        checkpoint();
        if (!raw.length) return failure('incomplete');
        const cues = await normalizeCaptionCues(raw, 'plain', durationMs, pace);
        const track = parseTranscriptTrack({
          videoId, trackKey: candidate.trackKey, language: candidate.language, originalLanguage: original === 'und' ? null : original,
          captionType: candidate.captionType, translated: false, complete: true, source: 'captions_api',
          extractor: { name: 'youtube-captions-v3', version: '1' }, extractedAt: new Date(this.now()).toISOString(),
          qualityFlags: captionQualityFlags(candidate, selection), sourceRevision: candidate.revision,
          hashes: { content: null, transcript: null, metadata: null }, cues,
        });
        checkpoint();
        return { status: 'success', track, selection, evidence: 'serving_track_download' };
      });
    } catch (error) {
      if (error instanceof CaptionRequestError && error.outcome.status === 'auth_required' && !error.deferred) {
        // Evict only a token the server rejected; a replayed cooldown must keep any fresh operator grant.
        // Eviction is best-effort; a pending cache removal must not delay the authorization outcome.
        this.authorization.expired(token).catch(() => {});
      }
      throw error;
    }
  }
}
