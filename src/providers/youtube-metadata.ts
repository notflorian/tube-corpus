import { canonicalWatchUrl } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import type { Channel, PublicationDate, Video, VideoAvailability, VideoLiveState } from '../domain/records';
import { isIsoDate, isNonBlankString, isNonNegativeSafeInteger, isRecord, isUtcTimestamp } from '../domain/validation';
import { CatalogError } from './catalog-error';

function malformed(): never {
  throw new CatalogError('malformed_response');
}

function publicationDate(value: unknown): PublicationDate | null {
  if (value === undefined || value === null) return null;
  if (isIsoDate(value)) return { value, precision: 'date' };
  if (isUtcTimestamp(value)) return { value, precision: 'timestamp' };
  if (typeof value !== 'string') return malformed();
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?([+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isUtcTimestamp(`${match[1]}Z`)) return malformed();
  const instant = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(instant)) return malformed();
  const timestamp = new Date(instant).toISOString().replace(/\.000Z$/, `${match[2] ?? ''}Z`);
  if (!isUtcTimestamp(timestamp)) return malformed();
  return { value: timestamp, precision: 'timestamp' };
}

function durationMs(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const parts = typeof value === 'string'
    ? /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,3}))?S)?)?$/.exec(value)
    : null;
  if (!parts || !parts.slice(1).some(Boolean) || (String(value).endsWith('T'))) return malformed();
  const [, days = '0', hours = '0', minutes = '0', seconds = '0', fraction = ''] = parts;
  const milliseconds = ((Number(days) * 24 + Number(hours)) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000
    + Number(fraction.padEnd(3, '0'));
  if (!isNonNegativeSafeInteger(milliseconds)) return malformed();
  return milliseconds;
}

function sourceLanguage(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const language = Intl.getCanonicalLocales(value)[0];
      if (isLanguageTag(language)) return language;
    } catch {
      // The API can return language labels outside the domain contract.
    }
  }
  return 'und';
}

function optionalObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) return malformed();
  return value;
}

function streamState(signal: unknown, details: Record<string, unknown>): VideoLiveState | undefined {
  for (const field of ['actualStartTime', 'actualEndTime', 'scheduledStartTime'] as const) {
    if (details[field] !== undefined && publicationDate(details[field])?.precision !== 'timestamp') return malformed();
  }
  if (signal === 'live' || signal === 'upcoming') {
    if (details.actualEndTime !== undefined || (signal === 'upcoming' && details.actualStartTime !== undefined)) return malformed();
    return signal;
  }
  if (signal !== 'none' && signal !== undefined) return malformed();
  if (details.actualEndTime !== undefined) return 'archived';
  if (details.actualStartTime !== undefined) {
    if (signal === 'none') return malformed();
    return 'live';
  }
  if (signal === undefined && details.scheduledStartTime !== undefined) return 'upcoming';
  return undefined;
}

function videoAvailability(privacy: unknown, uploadStatus: unknown, state: VideoLiveState | undefined): VideoAvailability {
  if (privacy !== undefined && privacy !== 'public' && privacy !== 'private' && privacy !== 'unlisted') return malformed();
  switch (uploadStatus) {
    case 'deleted':
    case 'failed':
    case 'rejected':
      return 'unavailable';
    case 'processed':
    case 'uploaded':
    case undefined:
      break;
    default:
      return malformed();
  }
  if (privacy === 'private') return 'restricted';
  if (state === 'live' || state === 'upcoming') return 'live_or_upcoming';
  return uploadStatus === 'uploaded' ? 'unavailable' : 'available';
}

export function videoPlaceholder(channel: Channel, videoId: string, availability: 'unavailable' | 'metadata_error'): Video {
  return { videoId, channel, url: canonicalWatchUrl(videoId), availability, metadata: null };
}

/** The caller verifies the video and channel identities before mapping any source data. */
export function mapVideo(resource: Record<string, unknown>, channel: Channel, videoId: string): Video {
  const snippet = optionalObject(resource.snippet);
  const { title, description, channelTitle, publishedAt } = snippet;
  if (!isNonBlankString(title) || !isNonBlankString(channelTitle)
    || (description != null && typeof description !== 'string')) return malformed();

  const content = optionalObject(resource.contentDetails);
  const status = optionalObject(resource.status);
  const liveState = streamState(snippet.liveBroadcastContent, optionalObject(resource.liveStreamingDetails));
  const availability = videoAvailability(status.privacyStatus, status.uploadStatus, liveState);
  const date = publicationDate(publishedAt);
  return {
    videoId,
    channel: { ...channel, name: channelTitle },
    url: canonicalWatchUrl(videoId),
    availability,
    ...(liveState === undefined ? {} : { liveState }),
    metadata: {
      title,
      description: typeof description === 'string' ? { status: 'available', text: description } : { status: 'unavailable' },
      // The API may report upload time for a video that has never been published.
      publishedAt: status.privacyStatus === 'private' || status.privacyStatus === 'unlisted' ? null : date,
      durationMs: durationMs(content.duration),
      language: sourceLanguage(snippet.defaultAudioLanguage),
      chapters: null,
      authors: [],
      speakers: [],
    },
  };
}
