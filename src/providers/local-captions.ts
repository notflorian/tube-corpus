import { isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import { isTrackKey, parseTranscriptTrack, type CaptionType } from '../domain/records';
import { check, isRecord } from '../domain/validation';
import {
  captionQualityFlags, normalizeCaptionCues, pacer, selectCaptionTrack,
  type CaptionProvider, type CaptionResult, type CaptionVideo, type LanguagePolicy,
} from './caption-contract';
import { AmbiguousCaptionFile, hasDuplicateMembers, parseTimedText } from './caption-files';

interface ImportMetadata {
  videoId: string;
  trackKey: string;
  language: string;
  originalLanguage?: string | null;
  captionType: CaptionType;
  translated: boolean;
  complete: boolean;
  textEncoding?: 'html' | 'plain';
}

export type LocalCaptionFile = (
  | { format: 'json'; text: string }
  | { format: 'srt' | 'vtt'; text: string; metadata: ImportMetadata }
) & { expectedTrackKey?: string };

const metadataKeys = ['videoId', 'trackKey', 'language', 'originalLanguage', 'captionType', 'translated', 'complete', 'textEncoding'];

function readMetadata(input: unknown, json: boolean): ImportMetadata {
  check(isRecord(input), 'metadata', 'must be an object');
  if (Object.keys(input).some(key => !metadataKeys.includes(key) && !(json && key === 'cues'))) {
    throw new AmbiguousCaptionFile();
  }
  const { videoId, trackKey, language, originalLanguage, captionType, translated, complete, textEncoding } = input;
  check(isVideoId(videoId) && isTrackKey(trackKey) && trackKey.startsWith('local.') && trackKey.length > 6, 'identity', 'must identify a video and a stable track');
  check(isLanguageTag(language) && (originalLanguage == null || isLanguageTag(originalLanguage)), 'language', 'must use canonical tags');
  check(captionType === 'manual' || captionType === 'asr' || captionType === 'automatic' || captionType === 'unknown', 'captionType', 'must be declared');
  check(typeof translated === 'boolean', 'translated', 'must be declared');
  if (complete === undefined) throw new AmbiguousCaptionFile();
  check(typeof complete === 'boolean', 'complete', 'must be a boolean');
  check(textEncoding === undefined || textEncoding === 'plain' || textEncoding === 'html', 'textEncoding', 'must describe the payload encoding');
  return { videoId, trackKey, language, originalLanguage, captionType, translated, complete, textEncoding };
}

/** JSON.parse accepts duplicate members and rounds fractional numbers. Neither is safe for cue imports. */
function readJson(text: string): Record<string, unknown> {
  const source = text.replace(/^\uFEFF/, '');
  const value: unknown = JSON.parse(source);
  check(isRecord(value), 'file', 'must be an object');
  if (hasDuplicateMembers(source, token => check(/^\d+$/.test(token), 'offset', 'must use unsigned decimal integer milliseconds'))) {
    throw new AmbiguousCaptionFile();
  }
  check(Array.isArray(value.cues), 'cues', 'must be an array');
  for (const cue of value.cues) {
    check(isRecord(cue), 'cue', 'must be an object');
    if (Object.keys(cue).some(key => !['startMs', 'endMs', 'text'].includes(key))) throw new AmbiguousCaptionFile();
  }
  return value;
}

export class LocalCaptionProvider implements CaptionProvider {
  constructor(private readonly file: LocalCaptionFile, private readonly now = () => new Date()) {}

  async acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult> {
    if (signal.aborted) return { status: 'cancelled' };
    try {
      // A shallow copy taken before parsing yields, so a caller mutating the descriptor cannot change its format or text.
      const file = { ...this.file };
      const json = file.format === 'json' ? readJson(file.text) : null;
      const metadata = readMetadata(file.format === 'json' ? json : file.metadata, file.format === 'json');
      if (metadata.videoId !== video.videoId || (file.expectedTrackKey !== undefined && file.expectedTrackKey !== metadata.trackKey)) {
        return { status: 'identity_mismatch' };
      }
      if (!metadata.complete) return { status: 'incomplete' };
      const audioLanguage = video.metadata?.language === 'und' ? null : video.metadata?.language;
      // Captured before parsing yields, so a caller mutating the video cannot change the bound.
      const durationMs = video.metadata?.durationMs ?? null;
      const declaredOriginal = metadata.originalLanguage === 'und' ? null : metadata.originalLanguage;
      let originalLanguage = declaredOriginal ?? audioLanguage ?? null;
      if (audioLanguage && declaredOriginal && audioLanguage !== declaredOriginal) {
        // A bare primary tag agrees with its variants; the more precise tag is kept.
        const [bare, variant] = audioLanguage.includes('-') ? [declaredOriginal, audioLanguage] : [audioLanguage, declaredOriginal];
        if (bare.includes('-') || variant.split('-')[0] !== bare) return { status: 'ambiguous' };
        originalLanguage = variant;
      }
      const selected = selectCaptionTrack([metadata], originalLanguage, policy);
      if (selected.status !== 'selected') return selected;

      if (file.format === 'vtt' && metadata.textEncoding === 'plain') return { status: 'ambiguous' };
      const encoding = file.format === 'vtt' ? 'plain' : metadata.textEncoding ?? 'plain';
      // Large files yield between batches so a cancellation can interrupt them.
      const pace = pacer(() => signal.throwIfAborted());
      const raw = file.format === 'json' ? json?.cues : await parseTimedText(file.format, file.text, metadata.language, pace);
      if (signal.aborted) return { status: 'cancelled' };
      if (Array.isArray(raw) && raw.length === 0) return { status: 'incomplete' };
      const cues = await normalizeCaptionCues(raw, encoding, durationMs, pace);
      const track = parseTranscriptTrack({
        ...metadata, originalLanguage, source: 'local_import', extractor: { name: 'local-' + file.format, version: '1' },
        extractedAt: this.now().toISOString(), qualityFlags: captionQualityFlags(metadata, selected.selection), sourceRevision: null,
        hashes: { content: null, transcript: null, metadata: null }, cues,
      });
      if (signal.aborted) return { status: 'cancelled' };
      return { status: 'success', track, selection: selected.selection, evidence: 'authorized_import' };
    } catch (error) {
      if (signal.aborted) return { status: 'cancelled' };
      return { status: error instanceof AmbiguousCaptionFile ? 'ambiguous' : 'malformed' };
    }
  }
}
