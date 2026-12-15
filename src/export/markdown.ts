import { chaptersFitDuration, fitsVideo, parseTranscriptTrack, parseVideo, type TranscriptTrack, type TranscriptTrackInput, type Video } from '../domain/records';
import { check, isUtcTimestamp, ValidationError } from '../domain/validation';
import { cueLine, cueText, parseBody, renderBody } from './body';
import { documentIdentity, normalize, sourceHashes } from './canonical';
import { parseHeader, yamlHeader, type FrontMatter } from './front-matter';

export interface ExportOptions {
  additionalTrack?: boolean;
  includeMetadataHash?: boolean;
  includeWordCount?: boolean;
}

/** All and only video-level source inputs, also used to invalidate cached track hashes. */
export function videoSource(video: Video) {
  const { metadata, channel } = video;
  check(metadata, 'metadata', 'is required for export');
  const { durationMs, authors, speakers } = metadata;
  return {
    fields: {
      video_id: video.videoId,
      title: normalize(metadata.title),
      url: video.url,
      published_at: metadata.publishedAt?.value ?? null,
      duration_seconds: durationMs === null ? null : Math.floor(durationMs / 1000),
      language: metadata.language,
      channel: {
        id: channel.channelId, name: normalize(channel.name),
        ...(channel.handle === null ? {} : { handle: normalize(channel.handle) }), url: channel.url,
      },
      ...(authors.length ? { authors: authors.map(({ name }) => ({ name: normalize(name) })) } : {}),
      ...(speakers.length ? { speakers: speakers.map(({ id, name }) => ({ id: normalize(id), name: normalize(name) })) } : {}),
    },
    description: metadata.description.status === 'available' ? normalize(metadata.description.text) : '',
    chapters: (metadata.chapters ?? []).map(({ startMs, title }) =>
      ({ start_seconds: Math.floor(startMs / 1000), title: normalize(title) })),
  };
}

function wordCount(texts: string[]) {
  return texts.reduce((total, text) => total + text.split(' ').length, 0);
}

function format(seconds: number): FrontMatter['transcript']['format'] {
  return seconds >= 3600 ? 'H:MM:SS' : 'M:SS';
}

/** Parse untrusted bytes. The expected path and additional key come from the caller. */
export async function validateMarkdown(bytes: Uint8Array, path: string, additionalTrackKey?: string) {
  let data: string;
  try {
    data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ValidationError('document', 'requires valid UTF-8');
  }
  check(data.startsWith('---\n') && !data.includes('\r') && data.endsWith('\n') && !data.endsWith('\n\n'),
    'document', 'requires UTF-8 without BOM, LF and exactly one final LF');
  const end = data.indexOf('\n---\n\n', 4);
  check(end > 4, 'front matter', 'requires closing delimiter');
  const frontMatter = parseHeader(data.slice(4, end + 1));
  const { ingestion, ...source } = frontMatter;
  const identity = await documentIdentity(source.channel.id, source.video_id, source.published_at, additionalTrackKey);
  check(identity.documentId === source.document_id && identity.path === path, 'identity', 'must match the expected path and track');
  const { description, chapters, cues, lines } = parseBody(data.slice(end + 6), source.title, source.duration_seconds);
  const { segment_count, word_count, format: declared } = source.transcript;
  check(segment_count === cues.length, 'transcript.segment_count', 'does not match the cue count');
  check(declared === format(cues[cues.length - 1].seconds), 'transcript.format', 'does not match the timestamps');
  check(word_count === undefined || word_count === wordCount(cues.map(cue => cue.text)), 'transcript.word_count', 'does not match the text');
  const hashes = await sourceHashes(source, description, chapters, lines);
  check(ingestion.transcript_hash === hashes.transcript, 'transcript_hash', 'does not match the cue lines');
  check(ingestion.metadata_hash === undefined || ingestion.metadata_hash === hashes.metadata, 'metadata_hash', 'does not match the source');
  check(ingestion.content_hash === hashes.content, 'content_hash', 'does not match the source');
  return { frontMatter, description, chapters, cues, hashes };
}

export async function renderMarkdown(input: Video, persisted: TranscriptTrack, options: ExportOptions = {}) {
  const video = parseVideo(input);
  const track = parseTranscriptTrack(persisted);
  const updatedAt = persisted.updatedAt;
  check(isUtcTimestamp(updatedAt), 'updatedAt', 'requires a UTC timestamp');
  check(track.complete, 'track.complete', 'must be true for export');
  check(fitsVideo(track, video), 'track', 'must match the video and fit its duration');
  check(chaptersFitDuration(video), 'chapter', 'must fit the known duration');
  const { fields, description, chapters } = videoSource(video);
  const additionalKey = options.additionalTrack ? track.trackKey : undefined;
  const { path, documentId } = await documentIdentity(fields.channel.id, video.videoId, fields.published_at, additionalKey);
  const { extractor } = track;
  const { transcript, lines } = trackSource(track, options.includeWordCount);
  const source: Omit<FrontMatter, 'ingestion'> = {
    schema_version: '1.0.0', document_id: documentId, source_type: 'youtube', ...fields, transcript,
  };
  const hashes = await sourceHashes(source, description, chapters, lines);
  const header = yamlHeader({
    ...source,
    ingestion: {
      extracted_at: track.extractedAt, updated_at: updatedAt, extractor: normalize(extractor.name),
      ...(extractor.version === null ? {} : { extractor_version: normalize(extractor.version) }),
      content_hash: hashes.content, transcript_hash: hashes.transcript,
      ...(options.includeMetadataHash === false ? {} : { metadata_hash: hashes.metadata }),
    },
  });
  const body = renderBody(fields.title, description, chapters, lines);
  const bytes = new TextEncoder().encode(`---\n${header}---\n\n${body}`);
  await validateMarkdown(bytes, path, additionalKey);
  return { path, documentId, bytes, hashes };
}

export function trackSource(track: TranscriptTrackInput, includeWordCount = false) {
  const { cues } = track;
  return {
    transcript: {
      language: track.language, original_language: track.originalLanguage, type: track.captionType,
      format: format(Math.floor(cues[cues.length - 1].startMs / 1000)),
      complete: track.complete, translated: track.translated, segment_count: cues.length,
      ...(includeWordCount ? { word_count: wordCount(cues.map(cue => cueText(cue.text))) } : {}),
    },
    lines: cues.map(cue => cueLine(cue.startMs, cue.text)).join('\\\n'),
  };
}
