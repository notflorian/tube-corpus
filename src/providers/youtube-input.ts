import { canonicalWatchUrl, isChannelId, isVideoId } from '../domain/identity';
import { CatalogError } from './catalog-error';

const origins = new Set(['https://www.youtube.com', 'https://youtube.com', 'https://m.youtube.com']);
const channelTabs = new Set(['featured', 'videos', 'shorts', 'streams', 'playlists', 'community', 'posts', 'about']);
const handlePattern = /^@(?:[\p{Script=Han}\p{Script=Hangul}]|[\p{L}\p{N}][\p{L}\p{N}\p{M}_.·-]{0,28}[\p{L}\p{N}\p{M}])$/u;

export type ChannelSelector = { id: string } | { forHandle: string };

export function isYoutubeHandle(value: unknown): value is string {
  return typeof value === 'string' && handlePattern.test(value);
}

function youtubeUrl(input: string): { url: URL; parts: string[] } {
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(input);
  if (!match || /[\s\\\p{Cc}]/u.test(input)) throw new CatalogError('invalid_input');

  try {
    const url = new URL(input);
    if (!origins.has(url.origin) || match[1].includes('@')) throw new CatalogError('invalid_input');
    const parts = (match[2] ?? '').replace(/^\//, '').replace(/\/$/, '').split('/').map(decodeURIComponent);
    if (parts.some((part) => part === '.' || part === '..' || /[/\\\p{Cc}]/u.test(part))) {
      throw new CatalogError('invalid_input');
    }
    return { url, parts };
  } catch {
    throw new CatalogError('invalid_input');
  }
}

export function parseChannelInput(input: string): ChannelSelector {
  if (typeof input !== 'string') throw new CatalogError('invalid_input');
  const value = input.trim();
  if (isChannelId(value)) return { id: value };
  if (isYoutubeHandle(value)) return { forHandle: value };

  const { parts } = youtubeUrl(value);
  const [first, second, third] = parts;
  if (isYoutubeHandle(first) && (parts.length === 1 || (parts.length === 2 && channelTabs.has(second)))) {
    return { forHandle: first };
  }
  if (first === 'channel' && isChannelId(second) && (parts.length === 2 || (parts.length === 3 && channelTabs.has(third)))) {
    return { id: second };
  }
  if (first === 'user' || first === 'c' || (first && !first.startsWith('@') && parts.length === 1 && first !== 'channel' && first !== 'watch')) {
    throw new CatalogError('unsupported_channel_url');
  }
  throw new CatalogError('invalid_input');
}

export function parseVideoInput(input: string): { videoId: string; url: string } {
  if (typeof input !== 'string') throw new CatalogError('invalid_input');
  const { url, parts } = youtubeUrl(input.trim());
  const ids = url.searchParams.getAll('v');
  let videoId: unknown;
  if (parts.length === 1 && parts[0] === 'watch' && ids.length === 1) videoId = ids[0];
  if (parts.length === 2 && (parts[0] === 'shorts' || parts[0] === 'live') && ids.length === 0) videoId = parts[1];
  if (!isVideoId(videoId)) throw new CatalogError('invalid_input');
  return { videoId, url: canonicalWatchUrl(videoId) };
}
