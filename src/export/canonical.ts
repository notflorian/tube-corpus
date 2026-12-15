import { isChannelId, isVideoId } from '../domain/identity';
import { isTrackKey } from '../domain/records';
import { check, isIsoDate, isRecord, isUtcTimestamp, isWellFormedUnicode } from '../domain/validation';

export function normalize(value: string): string {
  check(isWellFormedUnicode(value), 'text', 'must be well-formed Unicode');
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}

/** The schema contains only strings, booleans, safe integers, arrays, objects and null. */
export function canonicalJson(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(normalize(value));
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  check(value === null || typeof value === 'boolean' || Number.isSafeInteger(value), 'JSON', 'contains an invalid value');
  return JSON.stringify(value);
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return 'sha256:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export interface ChapterLine {
  start_seconds: number;
  title: string;
}

export async function sourceHashes(front_matter: object, description: string, chapters: ChapterLine[], lines: string) {
  const [metadata, transcript] = await Promise.all([
    sha256(canonicalJson({ front_matter, description, chapters })), sha256(lines),
  ]);
  const content = await sha256(canonicalJson({ metadata_hash: metadata, transcript_hash: transcript }));
  return { metadata, transcript, content };
}

export async function documentIdentity(channelId: string, videoId: string, published: string | null, additionalTrackKey?: string) {
  check(isChannelId(channelId) && isVideoId(videoId), 'identity', 'requires valid channel and video IDs');
  check(published === null || isIsoDate(published) || isUtcTimestamp(published), 'published_at', 'must be a date or null');
  check(additionalTrackKey === undefined || isTrackKey(additionalTrackKey), 'trackKey', 'must be a valid additional track key');
  const suffix = additionalTrackKey === undefined ? '' : (await sha256(additionalTrackKey)).slice(7);
  const date = published?.slice(0, 10) ?? 'unknown';
  return {
    path: `youtube/${channelId}/${date}_${videoId}${suffix ? '-' + suffix : ''}.md`,
    documentId: `youtube:${videoId}${suffix ? ':' + suffix : ''}`,
  };
}
