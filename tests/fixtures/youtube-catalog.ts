import { channel, channelId } from './records';

export const catalogHandle = '@synthetic';
export const uploadsPlaylistId = 'UUSYNTHETIC0000000000001';
export const catalogTitle = '  Long upload — 東京 & café  ';
export const catalogDescription = 'First line — déjà vu.\n\n00:00 A timestamp in the description\n東京 🧪 & *source text*. '.repeat(45);
export const catalogPublishedAt = '2026-03-04T05:06:07Z';
const playlistInsertedAt = '2026-09-10T01:02:03Z';

export function catalogVideoId(number: number): string {
  return `CATALOG${String(number).padStart(4, '0')}`;
}

interface FixtureOptions {
  includeNewUpload?: boolean;
  omitted?: readonly string[];
}

interface CatalogRequest {
  endpoint: string;
  pageToken: string | null;
  playlistId: string | null;
  maxResults: number | null;
  ids: string[];
}

function videoResource(videoId: string) {
  const title = videoId === catalogVideoId(1) ? catalogTitle : 'Synthetic upload';
  const liveBroadcastContent = videoId === catalogVideoId(4) ? 'live' : videoId === catalogVideoId(5) ? 'upcoming' : 'none';
  const unknownFields = videoId === catalogVideoId(7);
  const duration = videoId === catalogVideoId(1) ? 'PT1H2M3S' : videoId === catalogVideoId(2) ? 'PT30S' : 'PT10M';
  const actualStartTime = '2026-04-20T09:00:00Z';
  const actualEndTime = '2026-04-20T09:10:00Z';
  const scheduledStartTime = '2027-01-15T12:00:00Z';
  const liveStreamingDetails =
    videoId === catalogVideoId(3) ? { actualStartTime, actualEndTime } :
    videoId === catalogVideoId(4) ? { actualStartTime } :
    videoId === catalogVideoId(5) ? { scheduledStartTime } : undefined;
  return {
    kind: 'youtube#video',
    id: videoId,
    snippet: {
      channelId,
      channelTitle: channel.name,
      title,
      liveBroadcastContent,
      defaultLanguage: 'en',
      defaultAudioLanguage: videoId === catalogVideoId(1) ? 'fr-ca' : undefined,
      publishedAt: unknownFields ? undefined : catalogPublishedAt,
      description: unknownFields ? undefined : videoId === catalogVideoId(1) ? catalogDescription : '',
    },
    contentDetails: { duration: unknownFields ? undefined : duration },
    status: { privacyStatus: 'public', uploadStatus: 'processed' },
    liveStreamingDetails,
  };
}

function listResponse(kind: string, items: unknown[], nextPageToken?: string): Response {
  return Response.json({ kind, items, nextPageToken, pageInfo: { totalResults: items.length, resultsPerPage: items.length } });
}

export function youtubeCatalogFixture({ includeNewUpload = false, omitted = [] }: FixtureOptions = {}) {
  const uniqueIds = Array.from({ length: 123 }, (_, index) => catalogVideoId(index + 1));
  // Three pages of up to 50 entries, with duplicates within and across pages.
  const second = [uniqueIds[49], ...uniqueIds.slice(50, 99)];
  const third = [uniqueIds[98], uniqueIds[98], ...uniqueIds.slice(99)];
  const first = uniqueIds.slice(0, 50);
  if (includeNewUpload) {
    first.unshift(catalogVideoId(124));
    second[0] = first.pop()!;
  }
  const pages = new Map([
    [null, { ids: first, next: 'page-2' }],
    ['page-2', { ids: second, next: 'page-3' }],
    ['page-3', { ids: third, next: undefined }],
  ]);
  const knownIds = new Set([...uniqueIds, ...(includeNewUpload ? [catalogVideoId(124)] : [])]);
  const omittedIds = new Set([catalogVideoId(6), catalogVideoId(123), ...omitted]);
  const requests: CatalogRequest[] = [];

  const fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://www.googleapis.com' || !url.pathname.startsWith('/youtube/v3/')) {
      throw new Error('Unexpected API location in the synthetic catalog test.');
    }
    const endpoint = url.pathname.slice('/youtube/v3/'.length);
    const pageToken = url.searchParams.get('pageToken');
    const playlistId = url.searchParams.get('playlistId');
    const maxResults = url.searchParams.get('maxResults');
    const ids = url.searchParams.get('id')?.split(',') ?? [];
    requests.push({ endpoint, pageToken, playlistId, maxResults: maxResults === null ? null : Number(maxResults), ids });

    switch (endpoint) {
      case 'channels': {
        const handle = url.searchParams.get('forHandle');
        const matches = handle === catalogHandle || handle === catalogHandle.slice(1) || ids[0] === channelId;
        return listResponse('youtube#channelListResponse', matches ? [{
          kind: 'youtube#channel',
          id: channelId,
          snippet: { title: channel.name, customUrl: catalogHandle },
          contentDetails: { relatedPlaylists: { uploads: uploadsPlaylistId } },
        }] : []);
      }
      case 'playlistItems': {
        const page = pages.get(pageToken);
        if (!page || playlistId !== uploadsPlaylistId) throw new Error('Unexpected uploads request in the synthetic catalog test.');
        return listResponse('youtube#playlistItemListResponse', page.ids.map((videoId) => ({
          kind: 'youtube#playlistItem',
          snippet: { publishedAt: playlistInsertedAt, playlistId, resourceId: { kind: 'youtube#video', videoId } },
          contentDetails: { videoId, videoPublishedAt: catalogPublishedAt },
        })), page.next);
      }
      case 'videos':
        return listResponse('youtube#videoListResponse', ids.filter((id) => knownIds.has(id) && !omittedIds.has(id)).map(videoResource));
      default:
        throw new Error('Unexpected endpoint in the synthetic catalog test.');
    }
  };

  return { fetch, requests };
}
