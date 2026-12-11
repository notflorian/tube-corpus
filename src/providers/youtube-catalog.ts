import { canonicalChannelUrl, isChannelId, isVideoId } from '../domain/identity';
import { parseChannel, type Channel, type Video } from '../domain/records';
import { isNonBlankString, isRecord } from '../domain/validation';
import { CatalogError, checkCancellation } from './catalog-error';
import { YoutubeApi, type YoutubeApiOptions } from './youtube-api';
import { isYoutubeHandle, parseChannelInput, parseVideoInput } from './youtube-input';
import { mapVideo, videoPlaceholder } from './youtube-metadata';

export interface ResolvedChannel {
  channel: Channel;
  uploadsPlaylistId: string;
}

export interface UploadPage {
  videoIds: string[];
  nextCursor: string | null;
}

export interface CatalogProvider {
  resolveChannel(input: string, signal?: AbortSignal): Promise<ResolvedChannel>;
  listUploads(uploadsPlaylistId: string, cursor: string | null, signal?: AbortSignal): Promise<UploadPage>;
  getVideos(channel: Channel, videoIds: readonly string[], signal?: AbortSignal): Promise<Video[]>;
  resolveVideo(input: string, signal?: AbortSignal): Promise<Video>;
}

const batchSize = 50;
const playlistIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

function isCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && /^[!-~]+$/.test(value);
}

function asResource(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new CatalogError('malformed_response');
  return value;
}

function videoOwner(resource: Record<string, unknown>): string | undefined {
  const id = isRecord(resource.snippet) ? resource.snippet.channelId : undefined;
  return isChannelId(id) ? id : undefined;
}

export class YoutubeCatalog implements CatalogProvider {
  private readonly api: YoutubeApi;

  constructor(options: YoutubeApiOptions) {
    this.api = new YoutubeApi(options);
  }

  async resolveChannel(input: string, signal?: AbortSignal): Promise<ResolvedChannel> {
    const { channel, rawDetails } = await this.requestChannel(input, 'snippet,contentDetails', signal);
    const uploads = asResource(asResource(rawDetails).relatedPlaylists).uploads;
    if (typeof uploads !== 'string' || !playlistIdPattern.test(uploads)) throw new CatalogError('malformed_response');
    return { channel, uploadsPlaylistId: uploads };
  }

  private async requestChannel(input: string, part: string, signal?: AbortSignal): Promise<{ channel: Channel; rawDetails: unknown }> {
    const selector = parseChannelInput(input);
    const { items, nextPageToken } = await this.api.list('channels', { ...selector, part }, signal);
    if (items.length === 0 && nextPageToken === undefined) throw new CatalogError('channel_not_found');
    if (items.length !== 1 || nextPageToken !== undefined) throw new CatalogError('malformed_response');
    const { id, snippet: rawSnippet, contentDetails: rawDetails } = asResource(items[0]);
    const snippet = asResource(rawSnippet);
    if (!isChannelId(id) || !isNonBlankString(snippet.title)) throw new CatalogError('malformed_response');
    const handle = isYoutubeHandle(snippet.customUrl) ? snippet.customUrl : null;
    if (('id' in selector && selector.id !== id)
      || ('forHandle' in selector && handle !== null && handle.normalize().toLowerCase() !== selector.forHandle.normalize().toLowerCase())) {
      throw new CatalogError('identity_mismatch');
    }
    return {
      channel: {
        channelId: id,
        name: snippet.title,
        url: canonicalChannelUrl(id),
        handle: handle ?? ('forHandle' in selector ? selector.forHandle : null),
      },
      rawDetails,
    };
  }

  async listUploads(uploadsPlaylistId: string, cursor: string | null, signal?: AbortSignal): Promise<UploadPage> {
    if (typeof uploadsPlaylistId !== 'string' || !playlistIdPattern.test(uploadsPlaylistId)) throw new CatalogError('invalid_input');
    if (cursor !== null && !isCursor(cursor)) throw new CatalogError('invalid_page_token');

    const { items, nextPageToken } = await this.api.list('playlistItems', {
      playlistId: uploadsPlaylistId,
      part: 'contentDetails',
      maxResults: String(batchSize),
      ...(cursor === null ? {} : { pageToken: cursor }),
    }, signal);
    if (nextPageToken !== undefined && !isCursor(nextPageToken)) throw new CatalogError('invalid_page_token');
    if (items.length > batchSize) throw new CatalogError('malformed_response');
    const videoIds = items.map((item) => {
      const { contentDetails, snippet } = asResource(item);
      const id = asResource(contentDetails).videoId;
      if (!isVideoId(id)) throw new CatalogError('malformed_response');
      if (isRecord(snippet)) {
        const resourceId = snippet.resourceId;
        if ((snippet.playlistId !== undefined && snippet.playlistId !== uploadsPlaylistId)
          || (isRecord(resourceId) && resourceId.videoId !== undefined && resourceId.videoId !== id)) {
          throw new CatalogError('identity_mismatch');
        }
      }
      return id;
    });
    return { videoIds: [...new Set(videoIds)], nextCursor: nextPageToken ?? null };
  }

  private async requestVideos(ids: readonly string[], signal?: AbortSignal): Promise<Map<string, Record<string, unknown>>> {
    const { items, nextPageToken } = await this.api.list('videos', {
      id: ids.join(','),
      part: 'snippet,contentDetails,liveStreamingDetails,status',
    }, signal);
    if (nextPageToken !== undefined) throw new CatalogError('malformed_response');

    const resources = new Map<string, Record<string, unknown>>();
    const requestedIds = new Set(ids);
    for (const item of items) {
      const resource = asResource(item);
      if (!isVideoId(resource.id)) throw new CatalogError('malformed_response');
      if (!requestedIds.has(resource.id) || resources.has(resource.id)) throw new CatalogError('identity_mismatch');
      resources.set(resource.id, resource);
    }
    return resources;
  }

  async getVideos(channel: Channel, videoIds: readonly string[], signal?: AbortSignal): Promise<Video[]> {
    try {
      channel = parseChannel(channel);
    } catch {
      throw new CatalogError('invalid_input');
    }
    if (!videoIds.every(isVideoId)) throw new CatalogError('invalid_input');
    checkCancellation(signal);
    const ids = [...new Set(videoIds)];
    const videos: Video[] = [];
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);
      const resources = await this.requestVideos(batch, signal);
      for (const id of batch) {
        const resource = resources.get(id);
        if (!resource) {
          videos.push(videoPlaceholder(channel, id, 'unavailable'));
          continue;
        }
        const owner = videoOwner(resource);
        if (owner !== undefined && owner !== channel.channelId) throw new CatalogError('identity_mismatch');
        try {
          if (owner === undefined) throw new CatalogError('malformed_response');
          videos.push(mapVideo(resource, channel, id));
        } catch (error) {
          if (!(error instanceof CatalogError) || error.code !== 'malformed_response') throw error;
          videos.push(videoPlaceholder(channel, id, 'metadata_error'));
        }
      }
    }
    return videos;
  }

  async resolveVideo(input: string, signal?: AbortSignal): Promise<Video> {
    const { videoId } = parseVideoInput(input);
    const resource = (await this.requestVideos([videoId], signal)).get(videoId);
    if (resource === undefined) throw new CatalogError('video_not_found');
    const owner = videoOwner(resource);
    if (owner === undefined) throw new CatalogError('malformed_response');
    const { channel } = await this.requestChannel(owner, 'snippet', signal);
    return mapVideo(resource, channel, videoId);
  }
}
