import { parseCues, type Cue } from './cue';
import { canonicalChannelUrl, canonicalWatchUrl, isChannelId, isVideoId } from './identity';
import { isLanguageTag } from './language';
import {
  check,
  isIsoDate,
  isNonBlankString,
  isNonNegativeSafeInteger,
  isRecord,
  isSlug,
  isUtcTimestamp,
  isWellFormedUnicode,
} from './validation';

export interface Channel {
  channelId: string;
  name: string;
  handle: string | null;
  url: string;
}

/** Publication date with the precision the source actually provided. */
export interface PublicationDate {
  value: string;
  precision: 'date' | 'timestamp';
}

/** An empty available description is a real, intentionally empty source value. */
export type Description =
  | { status: 'available'; text: string }
  | { status: 'unavailable' };

export interface Chapter {
  startMs: number;
  title: string;
}

export interface Author {
  name: string;
}

export interface Speaker {
  id: string;
  name: string;
}

export type VideoAvailability = 'available' | 'restricted' | 'live_or_upcoming' | 'unavailable' | 'metadata_error';
export type VideoLiveState = 'live' | 'upcoming' | 'archived';

/** Source metadata exactly as provided; unknown values are null or `und`, never guessed. */
export interface VideoMetadata {
  title: string;
  description: Description;
  publishedAt: PublicationDate | null;
  durationMs: number | null;
  language: string;
  chapters: Chapter[] | null;
  authors: Author[];
  speakers: Speaker[];
}

/**
 * A catalog entry. `metadata` is required for available videos and may be null for entries
 * whose metadata the catalog does not expose (for example deleted or private uploads).
 */
export interface Video {
  videoId: string;
  channel: Channel;
  url: string;
  availability: VideoAvailability;
  /** Present only when the source provides evidence of a live-stream state. */
  liveState?: VideoLiveState;
  metadata: VideoMetadata | null;
}

export type CaptionType = 'manual' | 'automatic' | 'asr' | 'unknown';

export type TranscriptSource = 'captions_api' | 'local_import' | 'transcript_panel' | 'synthetic';

/**
 * Canonical hashes owned by the Markdown renderer, each `sha256:` followed by 64 lowercase
 * hexadecimal digits, or null until the renderer has computed them.
 */
export interface SourceHashes {
  content: string | null;
  transcript: string | null;
  metadata: string | null;
}

/** A transcript track as produced by an acquisition adapter. */
export interface TranscriptTrackInput {
  videoId: string;
  trackKey: string;
  language: string;
  originalLanguage: string | null;
  captionType: CaptionType;
  translated: boolean;
  complete: boolean;
  source: TranscriptSource;
  extractor: { name: string; version: string | null };
  extractedAt: string;
  qualityFlags: string[];
  sourceRevision: string | null;
  hashes: SourceHashes;
  cues: Cue[];
}

/**
 * A persisted transcript track, identified by `videoId` and `trackKey`.
 *
 * `updatedAt` tracks the last canonical content change, and `contentRevision` counts
 * stored content changes, including millisecond offset changes that rendering would hide.
 */
export interface TranscriptTrack extends TranscriptTrackInput {
  updatedAt: string;
  contentRevision: number;
}

const availabilities: readonly VideoAvailability[] = ['available', 'restricted', 'live_or_upcoming', 'unavailable', 'metadata_error'];
const captionTypes: readonly CaptionType[] = ['manual', 'automatic', 'asr', 'unknown'];
const sources: readonly TranscriptSource[] = ['captions_api', 'local_import', 'transcript_panel', 'synthetic'];
const trackKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hashPattern = /^sha256:[0-9a-f]{64}$/;

export function isTrackKey(value: unknown): value is string {
  return typeof value === 'string' && trackKeyPattern.test(value);
}

function nullableString(value: unknown, field: string): string | null {
  check(value === null || isNonBlankString(value), field, 'must be null or nonblank text');
  return value;
}

export function parseChannel(value: unknown, field = 'channel'): Channel {
  check(isRecord(value), field, 'must be an object');
  const { channelId, name, handle, url } = value;
  check(isChannelId(channelId), `${field}.channelId`, 'must be a YouTube channel ID');
  check(isNonBlankString(name), `${field}.name`, 'must be nonblank text');
  check(handle === null || (typeof handle === 'string' && /^@\S{1,100}$/u.test(handle)), `${field}.handle`, 'must be null or an @handle');
  check(url === canonicalChannelUrl(channelId), `${field}.url`, 'must be the canonical channel URL');
  return { channelId, name, handle, url };
}

function parseDescription(value: unknown, field: string): Description {
  check(isRecord(value), field, 'must be an object');
  if (value.status === 'unavailable') return { status: 'unavailable' };
  check(value.status === 'available', `${field}.status`, 'must be available or unavailable');
  check(typeof value.text === 'string', `${field}.text`, 'must be text');
  return { status: 'available', text: value.text };
}

function parsePublicationDate(value: unknown, field: string): PublicationDate | null {
  if (value === null) return null;
  check(isRecord(value), field, 'must be null or an object');
  const { value: date, precision } = value;
  if (precision === 'date') {
    check(isIsoDate(date), `${field}.value`, 'must be an ISO 8601 date');
  } else {
    check(precision === 'timestamp', `${field}.precision`, 'must be date or timestamp');
    check(isUtcTimestamp(date), `${field}.value`, 'must be a UTC ISO 8601 timestamp');
  }
  return { value: date, precision };
}

function parseArray<T>(value: unknown, field: string, parseItem: (item: unknown, path: string) => T): T[] {
  check(Array.isArray(value), field, 'must be an array');
  return Array.from(value, (item: unknown, index) => parseItem(item, `${field}[${index}]`));
}

function parseChapters(value: unknown, field: string): Chapter[] | null {
  if (value === null) return null;
  let previousStart = -1;
  return parseArray(value, field, (chapter, path) => {
    check(isRecord(chapter), path, 'must be an object');
    const { startMs, title } = chapter;
    check(isNonNegativeSafeInteger(startMs) && startMs > previousStart, `${path}.startMs`, 'must be an increasing nonnegative safe integer');
    check(isNonBlankString(title), `${path}.title`, 'must be nonblank text');
    previousStart = startMs;
    return { startMs, title };
  });
}

function parseMetadata(value: unknown, field: string): VideoMetadata {
  check(isRecord(value), field, 'must be an object');
  const { title, durationMs, language } = value;
  check(isNonBlankString(title), `${field}.title`, 'must be nonblank text');
  check(durationMs === null || isNonNegativeSafeInteger(durationMs), `${field}.durationMs`, 'must be null or a nonnegative safe integer');
  check(isLanguageTag(language), `${field}.language`, 'must be a canonical BCP 47 tag or und');
  return {
    title,
    description: parseDescription(value.description, `${field}.description`),
    publishedAt: parsePublicationDate(value.publishedAt, `${field}.publishedAt`),
    durationMs,
    language,
    chapters: parseChapters(value.chapters, `${field}.chapters`),
    authors: parseArray(value.authors, `${field}.authors`, (author, path) => {
      check(isRecord(author) && isNonBlankString(author.name), `${path}.name`, 'must be nonblank text');
      return { name: author.name };
    }),
    speakers: parseArray(value.speakers, `${field}.speakers`, (speaker, path) => {
      check(isRecord(speaker) && isNonBlankString(speaker.id), `${path}.id`, 'must be nonblank text');
      check(isNonBlankString(speaker.name), `${path}.name`, 'must be nonblank text');
      return { id: speaker.id, name: speaker.name };
    }),
  };
}

/** Validates an untrusted video record and returns a copy containing only contract fields. */
export function parseVideo(value: unknown, field = 'video'): Video {
  check(isRecord(value), field, 'must be an object');
  const { videoId, url, availability, liveState, metadata } = value;
  check(isVideoId(videoId), `${field}.videoId`, 'must be a YouTube video ID');
  check(url === canonicalWatchUrl(videoId), `${field}.url`, 'must be the canonical watch URL');
  check(availabilities.includes(availability as VideoAvailability), `${field}.availability`, 'must be a known availability');
  check(liveState === undefined || liveState === 'live' || liveState === 'upcoming' || liveState === 'archived',
    `${field}.liveState`, 'must be a known live-stream state when present');
  check(
    metadata !== null || availability !== 'available',
    `${field}.metadata`,
    'is required for an available video',
  );
  return {
    videoId,
    channel: parseChannel(value.channel, `${field}.channel`),
    url,
    availability: availability as VideoAvailability,
    ...(liveState === undefined ? {} : { liveState }),
    metadata: metadata === null ? null : parseMetadata(metadata, `${field}.metadata`),
  };
}

function parseHash(value: unknown, field: string): string | null {
  check(value === null || (typeof value === 'string' && hashPattern.test(value)), field, 'must be null or a sha256: hash');
  return value;
}

/** Validates an untrusted transcript track and returns a copy containing only contract fields. */
export function parseTranscriptTrack(value: unknown, field = 'track'): TranscriptTrackInput {
  check(isRecord(value), field, 'must be an object');
  const { videoId, trackKey, language, originalLanguage, captionType, translated, complete, source, extractor, extractedAt, qualityFlags, hashes } = value;
  check(isVideoId(videoId), `${field}.videoId`, 'must be a YouTube video ID');
  check(isTrackKey(trackKey), `${field}.trackKey`, 'must be a stable track key');
  check(isLanguageTag(language), `${field}.language`, 'must be a canonical BCP 47 tag or und');
  check(originalLanguage === null || isLanguageTag(originalLanguage), `${field}.originalLanguage`, 'must be null or a canonical BCP 47 tag');
  check(captionTypes.includes(captionType as CaptionType), `${field}.captionType`, 'must be manual, automatic, asr or unknown');
  check(typeof translated === 'boolean', `${field}.translated`, 'must be a boolean');
  check(typeof complete === 'boolean', `${field}.complete`, 'must be a boolean');
  check(sources.includes(source as TranscriptSource), `${field}.source`, 'must be a known transcript source');
  check(isRecord(extractor) && isNonBlankString(extractor.name), `${field}.extractor.name`, 'must be nonblank text');
  check(isUtcTimestamp(extractedAt), `${field}.extractedAt`, 'must be a UTC ISO 8601 timestamp');
  check(
    Array.isArray(qualityFlags) && qualityFlags.every(isSlug) && new Set(qualityFlags).size === qualityFlags.length,
    `${field}.qualityFlags`,
    'must be unique lowercase tokens',
  );
  check(isRecord(hashes), `${field}.hashes`, 'must be an object');
  return {
    videoId,
    trackKey,
    language,
    originalLanguage,
    captionType: captionType as CaptionType,
    translated,
    complete,
    source: source as TranscriptSource,
    extractor: { name: extractor.name, version: nullableString(extractor.version, `${field}.extractor.version`) },
    extractedAt,
    // Flags form a set; sorting keeps equal sets equal for content comparison.
    qualityFlags: [...qualityFlags].sort(),
    sourceRevision: nullableString(value.sourceRevision, `${field}.sourceRevision`),
    hashes: {
      content: parseHash(hashes.content, `${field}.hashes.content`),
      transcript: parseHash(hashes.transcript, `${field}.hashes.transcript`),
      metadata: parseHash(hashes.metadata, `${field}.hashes.metadata`),
    },
    cues: parseCues(value.cues, `${field}.cues`),
  };
}

/**
 * Serializes source content for equality checks. Extraction details and renderer hashes
 * are excluded, while every cue offset and character is retained.
 */
export function serializeTrackContent(track: TranscriptTrackInput): string {
  return JSON.stringify([
    track.language,
    track.originalLanguage,
    track.captionType,
    track.translated,
    track.complete,
    track.source,
    track.qualityFlags,
    track.sourceRevision,
    track.cues.map(({ text, startMs, endMs }) => [text, startMs, endMs]),
  ]);
}

export function hasWellFormedChannelText(channel: Channel): boolean {
  return isWellFormedUnicode(channel.name) && isWellFormedUnicode(channel.handle ?? '');
}

/** Check free text after structural parsing, including snapshots from older databases. */
export function hasWellFormedVideoText({ channel, metadata }: Video): boolean {
  if (!hasWellFormedChannelText(channel)) return false;
  return !metadata || (isWellFormedUnicode(metadata.title)
    && (metadata.description.status === 'unavailable' || isWellFormedUnicode(metadata.description.text))
    && !metadata.chapters?.some(chapter => !isWellFormedUnicode(chapter.title))
    && metadata.authors.every(author => isWellFormedUnicode(author.name))
    && metadata.speakers.every(speaker => isWellFormedUnicode(speaker.id) && isWellFormedUnicode(speaker.name)));
}

export function fitsVideo(track: TranscriptTrackInput, video: Video) {
  const duration = video.metadata?.durationMs;
  return track.videoId === video.videoId && (duration == null || track.cues.every(cue => (cue.endMs ?? cue.startMs) <= duration));
}

export function chaptersFitDuration({ metadata }: Video) {
  const duration = metadata?.durationMs;
  return duration == null || !metadata?.chapters?.some(chapter => chapter.startMs > duration);
}
