import { isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import { parseTranscriptTrack } from '../domain/records';
import { isRecord, isUtcTimestamp } from '../domain/validation';
import type { CaptionAuthorization } from './caption-authorization';
import { type CaptionCandidate, type CaptionFailure, type CaptionProvider, type CaptionResult, type CaptionVideo, type LanguagePolicy,
  captionQualityFlags, normalizeCaptionCues, selectCaptionTrack } from './caption-contract';
import { AmbiguousCaptionFile, parseTimedText } from './caption-files';
import { CaptionRequestError, CaptionTransport } from './caption-transport';

interface ApiCandidate extends CaptionCandidate {
  id: string;
  complete: boolean;
  revision: string | null;
}

function malformed(): never { throw new CaptionRequestError({ status: 'malformed' }); }

async function candidates(text: string, videoId: string): Promise<ApiCandidate[]> {
  const list: unknown = JSON.parse(text);
  if (!isRecord(list) || list.kind !== 'youtube#captionListResponse' || !Array.isArray(list.items)
    || list.error !== undefined || list.nextPageToken !== undefined) return malformed();
  const ids = new Set<string>();
  return Promise.all(list.items.map(async (item: unknown) => {
    if (!isRecord(item) || item.kind !== 'youtube#caption' || !isRecord(item.snippet)) return malformed();
    const { id, snippet } = item;
    if (typeof id !== 'string' || !id || /[^\x21-\x7e]/.test(id) || id === '.' || id === '..') return malformed();
    if (ids.has(id) || snippet.videoId !== videoId) throw new CaptionRequestError({ status: 'identity_mismatch' });
    ids.add(id);
    const { trackKind, audioTrackType, status, lastUpdated, isDraft } = snippet;
    if (typeof isDraft !== 'boolean' || !['serving', 'syncing', 'failed'].includes(String(status))
      || (lastUpdated !== undefined && !isUtcTimestamp(lastUpdated))
      || (audioTrackType !== undefined && typeof audioTrackType !== 'string')
      || (trackKind !== undefined && typeof trackKind !== 'string')) return malformed();
    if (snippet.language !== undefined && typeof snippet.language !== 'string') return malformed();
    const language = Intl.getCanonicalLocales(snippet.language ?? 'und')[0];
    if (!isLanguageTag(language)) return malformed();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
    return {
      id, trackKey: 'youtube:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
      language, translated: false, captionType: trackKind === 'ASR' ? 'asr' : trackKind === 'standard' ? 'manual' : 'unknown',
      complete: status === 'serving' && !isDraft && trackKind !== 'forced'
        && (audioTrackType === undefined || audioTrackType === 'unknown' || audioTrackType === 'primary'),
      revision: lastUpdated ?? null,
    };
  }));
}

interface Options {
  authorization: CaptionAuthorization;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export class YoutubeCaptionProvider implements CaptionProvider {
  private readonly transport: CaptionTransport;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly authorization: CaptionAuthorization;

  constructor({ authorization, fetch: fetcher = globalThis.fetch.bind(globalThis), now = Date.now, timeoutMs = 30_000 }: Options) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError('Invalid caption acquisition timeout');
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.authorization = authorization;
    this.transport = new CaptionTransport(fetcher, now);
  }

  async acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult> {
    if (signal.aborted) return { status: 'cancelled' };
    if (!isVideoId(video.videoId)) return { status: 'malformed' };
    const controller = new AbortController();
    const cancel = () => controller.abort('cancelled');
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort('timeout'), this.timeoutMs);
    let forbiddenFallback: (() => CaptionFailure) | undefined;
    const interrupted = new Promise<CaptionResult>(resolve => controller.signal.addEventListener('abort', () => {
      resolve(controller.signal.reason === 'timeout' ? forbiddenFallback?.() ?? { status: 'timeout' } : { status: 'cancelled' });
    }, { once: true }));
    try {
      return await Promise.race([
        this.acquireAuthorized(video.videoId, video.metadata?.language ?? null, policy, controller.signal,
          fallback => { forbiddenFallback = fallback; }),
        interrupted,
      ]);
    } catch (error) {
      if (error instanceof CaptionRequestError) return error.outcome;
      return { status: error instanceof AmbiguousCaptionFile ? 'ambiguous' : 'malformed' };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  private async acquireAuthorized(videoId: string, original: string | null, policy: LanguagePolicy, signal: AbortSignal,
    onForbidden: (fallback: () => CaptionFailure) => void): Promise<CaptionResult> {
    let token: string | null;
    try { token = await this.authorization.currentToken(); } catch { token = null; }
    if (!token) return { status: 'auth_required' };
    try {
      const tracks = await candidates(await this.transport.read(videoId, false, token, signal, onForbidden), videoId);
      const ready = tracks.filter(track => track.complete);
      const selected = selectCaptionTrack(ready, original, policy);
      if (selected.status !== 'selected') {
        if (ready.length < tracks.length && selectCaptionTrack(tracks, original, policy).status === 'selected') return { status: 'incomplete' };
        if (selected.status === 'no_captions' && tracks.length > 0) return { status: 'language_unavailable' };
        return selected;
      }
      const { candidate, selection } = selected;
      const text = await this.transport.read(candidate.id, true, token, signal, onForbidden);
      const raw = parseTimedText('vtt', text, candidate.language);
      if (!raw.length) return { status: 'incomplete' };
      const track = parseTranscriptTrack({
        videoId, trackKey: candidate.trackKey, language: candidate.language, originalLanguage: original === 'und' ? null : original,
        captionType: candidate.captionType, translated: false, complete: true, source: 'captions_api',
        extractor: { name: 'youtube-captions-v3', version: '1' }, extractedAt: new Date(this.now()).toISOString(),
        qualityFlags: captionQualityFlags(candidate, selection), sourceRevision: candidate.revision, hashes: { content: null, transcript: null, metadata: null },
        cues: normalizeCaptionCues(raw, 'plain'),
      });
      return { status: 'success', track, selection, evidence: 'serving_track_download' };
    } catch (error) {
      if (error instanceof CaptionRequestError && error.outcome.status === 'auth_required') {
        // Eviction is best-effort; a pending cache removal must not delay the authorization outcome.
        this.authorization.expired(token).catch(() => {});
      }
      throw error;
    }
  }
}
