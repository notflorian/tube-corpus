import { decodeHTMLStrict } from 'entities';
import { parseCues, type Cue } from '../domain/cue';
import { isLanguageTag } from '../domain/language';
import type { CaptionType, TranscriptTrackInput, Video, VideoMetadata } from '../domain/records';
import { check } from '../domain/validation';

export type CaptionVideo = Pick<Video, 'videoId'> & {
  metadata?: Pick<VideoMetadata, 'language'> & Partial<Pick<VideoMetadata, 'durationMs'>> | null;
};

export interface LanguagePolicy {
  requestedLanguage?: string;
  /** When false or absent, an unmatched explicit request returns language_unavailable. */
  allowFallback?: boolean;
  preferredLanguages?: readonly string[];
}

export interface CaptionCandidate {
  trackKey: string;
  language: string;
  captionType: CaptionType;
  translated: boolean;
  /** An eligible track that is not ready yet. It ranks after a ready track of otherwise equal priority. */
  pending?: boolean;
}

export interface CaptionSelection {
  requestedLanguage: string | null;
  actualLanguage: string;
  reason: 'requested' | 'original_language' | 'preference' | 'original_track';
  match: 'exact' | 'primary' | 'any';
  /** True even for a compatible regional variant of an explicitly requested tag. */
  fallback: boolean;
}

export interface CaptionFailure {
  status: 'no_captions' | 'language_unavailable' | 'auth_required' | 'consent_refused'
    | 'restricted' | 'rate_limited' | 'quota_exhausted' | 'transient' | 'timeout'
    | 'cancelled' | 'malformed' | 'identity_mismatch' | 'incomplete' | 'ambiguous' | 'unavailable'
    /** No authorized local file was supplied for this video. It says nothing about access to other videos. */
    | 'local_input_missing'
    /** The provider's acquisition method is not enabled for live use; no source was contacted. */
    | 'disabled';
  retryAfterMs?: number;
}

export type CaptionResult = CaptionFailure | {
  status: 'success';
  track: TranscriptTrackInput;
  selection: CaptionSelection;
  evidence: 'authorized_import' | 'serving_track_download' | 'visible_panel_read';
};

export interface CaptionProvider {
  /** Latest provider-wide Retry-After deadline in epoch milliseconds, including interrupted reads. */
  readonly cooldownUntil?: number;
  acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult>;
}

interface Selected<T> {
  status: 'selected';
  candidate: T;
  selection: CaptionSelection;
}

const typeRank: Record<CaptionType, number> = { manual: 0, automatic: 1, asr: 1, unknown: 2 };

/** Candidates must have unique, stable keys and represent eligible, possibly pending, tracks of one video. */
export function selectCaptionTrack<T extends CaptionCandidate>(
  candidates: readonly T[], originalLanguage: string | null, policy: LanguagePolicy,
): Selected<T> | CaptionFailure {
  const { requestedLanguage, preferredLanguages = ['fr', 'en'] } = policy;
  if ((requestedLanguage !== undefined && !isLanguageTag(requestedLanguage))
    || (originalLanguage !== null && !isLanguageTag(originalLanguage))
    || !preferredLanguages.every(isLanguageTag)
    || candidates.some(track => !isLanguageTag(track.language))) return { status: 'malformed' };
  if (!candidates.length) return { status: 'no_captions' };
  if (new Set(candidates.map(track => track.trackKey)).size !== candidates.length) {
    return { status: 'identity_mismatch' };
  }

  const sorted = [...candidates].sort((a, b) => Number(a.translated) - Number(b.translated)
    || typeRank[a.captionType] - typeRank[b.captionType] || Number(a.pending ?? false) - Number(b.pending ?? false)
    || (a.trackKey < b.trackKey ? -1 : 1));

  function selected(candidate: T, reason: CaptionSelection['reason'], match: CaptionSelection['match']): Selected<T> {
    return {
      status: 'selected',
      candidate,
      selection: {
        requestedLanguage: requestedLanguage ?? null,
        actualLanguage: candidate.language,
        reason, match,
        fallback: requestedLanguage !== undefined && candidate.language !== requestedLanguage,
      },
    };
  }

  const primaryOf = (language: string) => language.split('-')[0];

  /** An explicit request ranks exact tags first. Other tiers treat every regional variant as equal priority. */
  function matchLanguage(language: string, reason: CaptionSelection['reason'], pool: readonly T[]): Selected<T> | undefined {
    const exact = pool.find(track => track.language === language);
    if (reason === 'requested' && exact) return selected(exact, reason, 'exact');
    const compatible = pool.filter(track => primaryOf(track.language) === primaryOf(language));
    // The sort is stable, so the pool's track key order remains the final tie-breaker.
    const choice = compatible.sort((a, b) => Number(a.translated) - Number(b.translated)
      || typeRank[a.captionType] - typeRank[b.captionType] || Number(a.pending ?? false) - Number(b.pending ?? false)
      || Number(b.language === language) - Number(a.language === language))[0];
    if (choice) return selected(choice, reason, choice.language === language ? 'exact' : 'primary');
  }

  if (requestedLanguage !== undefined) {
    const choice = matchLanguage(requestedLanguage, 'requested', sorted);
    if (choice) return choice;
    if (!policy.allowFallback) return { status: 'language_unavailable' };
  }
  if (originalLanguage !== null && originalLanguage !== 'und') {
    const choice = matchLanguage(originalLanguage, 'original_language', sorted.filter(track => !track.translated));
    if (choice) return choice;
  }
  for (const language of preferredLanguages) {
    const choice = matchLanguage(language, 'preference', sorted);
    if (choice) return choice;
  }
  const original = sorted.find(track => !track.translated);
  return original ? selected(original, 'original_track', 'any') : { status: 'language_unavailable' };
}

export function captionQualityFlags(candidate: CaptionCandidate, selection: CaptionSelection): string[] {
  const flags: string[] = [];
  if (candidate.language === 'und') flags.push('unknown_language');
  if (candidate.captionType === 'unknown') flags.push('unknown_caption_type');
  if (selection.fallback) flags.push('language_fallback');
  return flags;
}

/**
 * Collapses caption whitespace to single spaces and trims it. Caption whitespace is the ECMAScript white space and
 * line terminator set plus NEL (U+0085), which the \s class omits.
 */
export function collapseCaptionWhitespace(text: string): string {
  return text.replace(/[\s\u0085]+/gu, ' ').trim();
}

/** Counts one unit of synchronous caption work and, after each batch, returns a pause that must be awaited. */
export type Pace = () => Promise<void> | undefined;

const paceBatch = 1000;

/**
 * Splits long synchronous caption processing into batches. After each batch the returned pace yields to the event
 * loop, so timers and cancellation can run, and then calls check, which throws when processing must stop.
 */
export function pacer(check: () => void): Pace {
  let units = 0;
  return () => {
    if (++units % paceBatch === 0) return new Promise<void>(resolve => setTimeout(resolve, 0)).then(check);
  };
}

/**
 * Decodes only complete character references in sources whose syntax declares them. A known video duration bounds
 * every known start and end offset inclusively; an unknown duration or end offset imposes no bound.
 */
export async function normalizeCaptionCues(raw: unknown, encoding: 'plain' | 'html',
  durationMs: number | null = null, pace: Pace = () => undefined): Promise<Cue[]> {
  const cues: Cue[] = [];
  for (const cue of parseCues(raw)) {
    await pace();
    check(durationMs === null || (cue.startMs <= durationMs && (cue.endMs === null || cue.endMs <= durationMs)),
      'cues', 'must lie within the known video duration');
    const decoded = encoding === 'html' ? decodeHTMLStrict(cue.text) : cue.text;
    // A lone surrogate cannot round-trip through UTF-8 export.
    check(!/\p{Cs}/u.test(decoded), 'cues.text', 'must be well-formed Unicode');
    const text = collapseCaptionWhitespace(decoded.normalize('NFC'));
    check(text.length > 0, 'cues.text', 'must contain text after normalization');
    cues.push({ ...cue, text });
  }
  return cues;
}
