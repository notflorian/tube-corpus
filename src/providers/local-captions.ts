import { isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import { isTrackKey, parseTranscriptTrack, type CaptionType } from '../domain/records';
import { check, isRecord } from '../domain/validation';
import {
  captionQualityFlags, normalizeCaptionCues, selectCaptionTrack,
  type CaptionProvider, type CaptionResult, type CaptionVideo, type LanguagePolicy,
} from './caption-contract';
import { AmbiguousCaptionFile, parseTimedText } from './caption-files';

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
  const objects: Set<string>[] = [];
  // JSON.parse already checked the grammar. Inspect the original tokens, including escaped key spellings.
  const tokens = /"(?:\\[\s\S]|[^"\\])*"(?:\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token] of source.matchAll(tokens)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new AmbiguousCaptionFile();
      keys.add(key);
    } else if (token[0] !== '"') {
      check(/^\d+$/.test(token), 'offset', 'must use unsigned decimal integer milliseconds');
    }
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
      const file = this.file;
      const json = file.format === 'json' ? readJson(file.text) : null;
      const metadata = readMetadata(file.format === 'json' ? json : file.metadata, file.format === 'json');
      if (metadata.videoId !== video.videoId || (file.expectedTrackKey !== undefined && file.expectedTrackKey !== metadata.trackKey)) {
        return { status: 'identity_mismatch' };
      }
      if (!metadata.complete) return { status: 'incomplete' };
      const audioLanguage = video.metadata?.language === 'und' ? null : video.metadata?.language;
      const declaredOriginal = metadata.originalLanguage === 'und' ? null : metadata.originalLanguage;
      if (audioLanguage && declaredOriginal && audioLanguage !== declaredOriginal) return { status: 'ambiguous' };
      const originalLanguage = declaredOriginal ?? audioLanguage ?? null;
      const selected = selectCaptionTrack([metadata], originalLanguage, policy);
      if (selected.status !== 'selected') return selected;

      if (file.format === 'vtt' && metadata.textEncoding === 'plain') return { status: 'ambiguous' };
      const encoding = file.format === 'vtt' ? 'plain' : metadata.textEncoding ?? 'plain';
      const raw = file.format === 'json' ? json?.cues : parseTimedText(file.format, file.text, metadata.language);
      if (Array.isArray(raw) && raw.length === 0) return { status: 'incomplete' };
      const track = parseTranscriptTrack({
        ...metadata, originalLanguage, source: 'local_import', extractor: { name: 'local-' + file.format, version: '1' },
        extractedAt: this.now().toISOString(), qualityFlags: captionQualityFlags(metadata, selected.selection), sourceRevision: null,
        hashes: { content: null, transcript: null, metadata: null }, cues: normalizeCaptionCues(raw, encoding),
      });
      return { status: 'success', track, selection: selected.selection, evidence: 'authorized_import' };
    } catch (error) {
      return { status: error instanceof AmbiguousCaptionFile ? 'ambiguous' : 'malformed' };
    }
  }
}
