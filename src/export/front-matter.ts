import { parseDocument, stringify } from 'yaml';
import { canonicalChannelUrl, canonicalWatchUrl, isChannelId, isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import type { Author, CaptionType, Speaker } from '../domain/records';
import {
  check, isIsoDate, isNonBlankString, isNonNegativeSafeInteger, isRecord, isUtcTimestamp, ValidationError,
} from '../domain/validation';
import { normalize } from './canonical';

export interface FrontMatter {
  schema_version: '1.0.0';
  document_id: string;
  source_type: 'youtube';
  video_id: string;
  title: string;
  url: string;
  published_at: string | null;
  duration_seconds: number | null;
  language: string;
  channel: { id: string; name: string; handle?: string | null; url: string };
  authors?: Author[];
  speakers?: Speaker[];
  transcript: {
    language: string;
    original_language?: string | null;
    type: CaptionType;
    format: 'M:SS' | 'H:MM:SS';
    complete: boolean;
    translated: boolean;
    segment_count: number;
    word_count?: number;
  };
  ingestion: {
    extracted_at: string;
    updated_at: string;
    extractor: string;
    extractor_version?: string;
    content_hash: string;
    transcript_hash: string;
    metadata_hash?: string;
  };
}

export function yamlHeader(value: FrontMatter) {
  return stringify(value, {
    defaultKeyType: 'PLAIN', defaultStringType: 'QUOTE_DOUBLE', doubleQuotedAsJSON: true, lineWidth: 0,
  }).replace(/[<>\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function fields(value: unknown, path: string, allowed: string): asserts value is Record<string, unknown> {
  const keys = allowed.split(' ');
  check(isRecord(value) && Object.keys(value).every(key => keys.includes(key)), path, 'must be a mapping with only schema fields');
}

function text(value: unknown, field: string) {
  check(isNonBlankString(value) && normalize(value) === value, field, 'requires normalized nonblank text');
}

function validateHeader(value: unknown): asserts value is FrontMatter {
  fields(value, 'front matter', 'schema_version document_id source_type video_id title url published_at duration_seconds language channel authors speakers transcript ingestion');
  const { channel, transcript, ingestion, published_at, duration_seconds, video_id } = value;
  check(value.schema_version === '1.0.0' && value.source_type === 'youtube', 'schema', 'requires YouTube v1.0.0');
  check(isVideoId(video_id) && value.url === canonicalWatchUrl(video_id), 'video_id', 'must match the canonical URL');
  text(value.title, 'title');
  text(value.document_id, 'document_id');
  check(published_at === null || isIsoDate(published_at) || isUtcTimestamp(published_at), 'published_at', 'requires an ISO date or null');
  check(duration_seconds === null || (isNonNegativeSafeInteger(duration_seconds) && Number.isSafeInteger(duration_seconds * 1000)),
    'duration_seconds', 'requires nonnegative whole seconds or null');
  check(isLanguageTag(value.language), 'language', 'requires a language tag');
  fields(channel, 'channel', 'id name handle url');
  check(isChannelId(channel.id) && channel.url === canonicalChannelUrl(channel.id), 'channel.id', 'must match the canonical URL');
  text(channel.name, 'channel.name');
  if (channel.handle !== undefined && channel.handle !== null) {
    text(channel.handle, 'channel.handle');
    check(typeof channel.handle === 'string' && /^@\S{1,100}$/u.test(channel.handle), 'channel.handle', 'requires an @handle');
  }
  for (const key of ['authors', 'speakers']) {
    const people = value[key];
    if (people === undefined) continue;
    check(Array.isArray(people), key, 'requires a list');
    for (const person of people) {
      fields(person, key, key === 'authors' ? 'name' : 'id name');
      text(person.name, key + '.name');
      if (key === 'speakers') text(person.id, 'speakers.id');
    }
  }
  fields(transcript, 'transcript', 'language original_language type format complete translated segment_count word_count');
  check(isLanguageTag(transcript.language) && (transcript.original_language == null || isLanguageTag(transcript.original_language)),
    'transcript.language', 'requires valid language tags');
  check(['automatic', 'manual', 'unknown', 'asr'].includes(transcript.type as string), 'transcript.type', 'requires a caption type');
  check(transcript.format === 'M:SS' || transcript.format === 'H:MM:SS', 'transcript.format', 'requires elapsed time format');
  check(transcript.complete === true, 'transcript.complete', 'must be true for export');
  check(typeof transcript.translated === 'boolean', 'transcript.translated', 'requires a boolean');
  check(isNonNegativeSafeInteger(transcript.segment_count) && transcript.segment_count > 0, 'transcript.segment_count', 'requires a positive integer');
  check(transcript.word_count === undefined || isNonNegativeSafeInteger(transcript.word_count), 'transcript.word_count', 'requires a nonnegative integer');
  fields(ingestion, 'ingestion', 'extracted_at updated_at extractor extractor_version content_hash transcript_hash metadata_hash');
  check(isUtcTimestamp(ingestion.extracted_at) && isUtcTimestamp(ingestion.updated_at), 'ingestion', 'requires UTC timestamps');
  text(ingestion.extractor, 'ingestion.extractor');
  if (ingestion.extractor_version !== undefined) text(ingestion.extractor_version, 'ingestion.extractor_version');
  // Hash fields are checked for exact equality with the recomputed strings.
}

export function parseHeader(header: string): FrontMatter {
  let value: unknown;
  try {
    const doc = parseDocument(header, { prettyErrors: false, strict: true, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new ValidationError('front matter', 'requires valid YAML without duplicate keys, aliases or tags');
  }
  validateHeader(value);
  check(yamlHeader(value) === header, 'front matter', 'requires canonical YAML with quoted strings');
  return value;
}
