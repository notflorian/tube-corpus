const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const channelIdPattern = /^UC[A-Za-z0-9_-]{22}$/;

export function isVideoId(value: unknown): value is string {
  return typeof value === 'string' && videoIdPattern.test(value);
}

export function isChannelId(value: unknown): value is string {
  return typeof value === 'string' && channelIdPattern.test(value);
}

export function canonicalWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function canonicalChannelUrl(channelId: string): string {
  return `https://www.youtube.com/channel/${channelId}`;
}
