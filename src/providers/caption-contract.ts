import { decodeHTMLStrict } from 'entities';
import { parseCues, type Cue } from '../domain/cue';
import { isLanguageTag } from '../domain/language';
import type { CaptionType, TranscriptTrackInput, Video, VideoMetadata } from '../domain/records';
import { check } from '../domain/validation';

export type CaptionVideo = Pick<Video, 'videoId'> & { metadata?: Pick<VideoMetadata, 'language'> | null };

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
    | 'cancelled' | 'malformed' | 'identity_mismatch' | 'incomplete' | 'ambiguous' | 'unavailable';
  retryAfterMs?: number;
}

export type CaptionResult = CaptionFailure | {
  status: 'success';
  track: TranscriptTrackInput;
  selection: CaptionSelection;
  evidence: 'authorized_import' | 'serving_track_download';
};

export interface CaptionProvider {
  acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult>;
}

interface Selected<T> {
  status: 'selected';
  candidate: T;
  selection: CaptionSelection;
}

const typeRank: Record<CaptionType, number> = { manual: 0, automatic: 1, asr: 1, unknown: 2 };

/** Candidates must have unique, stable keys and represent eligible tracks of one video. */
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
    || typeRank[a.captionType] - typeRank[b.captionType] || (a.trackKey < b.trackKey ? -1 : 1));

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
      || typeRank[a.captionType] - typeRank[b.captionType]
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

/** Decode only complete character references in sources whose syntax declares them. */
export function normalizeCaptionCues(raw: unknown, encoding: 'plain' | 'html'): Cue[] {
  return parseCues(raw).map(cue => {
    const decoded = encoding === 'html' ? decodeHTMLStrict(cue.text) : cue.text;
    // A lone surrogate cannot round-trip through UTF-8 export.
    check(!/\p{Cs}/u.test(decoded), 'cues.text', 'must be well-formed Unicode');
    const text = decoded.normalize('NFC').replace(/[\s\u0085]+/gu, ' ').trim();
    check(text.length > 0, 'cues.text', 'must contain text after normalization');
    return { ...cue, text };
  });
}
