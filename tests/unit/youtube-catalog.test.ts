import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogError } from '../../src/providers/catalog-error';
import { YoutubeApi } from '../../src/providers/youtube-api';
import { YoutubeCatalog } from '../../src/providers/youtube-catalog';
import { parseChannelInput, parseVideoInput } from '../../src/providers/youtube-input';
import { channel, channelId, otherChannelId } from '../fixtures/records';

const playlistId = 'UUSYNTHETIC0000000000001';
const videoId = 'EXAMPLE0001';
const otherVideoId = 'EXAMPLE0002';
const fixtureKey = 'synthetic-key-for-http-tests';
const epochMs = Date.parse('2026-12-10T14:00:00Z');

function channelItem(snippet = { title: channel.name, customUrl: '@synthetic' }) {
  return { id: channelId, snippet, contentDetails: { relatedPlaylists: { uploads: playlistId } } };
}

function videoItem() {
  return {
    id: videoId,
    snippet: {
      channelId,
      channelTitle: 'Video owner display name',
      title: ' Original title · 東京 ',
      description: 'First line\n\nSecond line — café 🌱',
      publishedAt: '2026-12-10T15:00:00.123456+01:00',
      liveBroadcastContent: 'none',
      defaultAudioLanguage: 'fr-ca',
      defaultLanguage: 'en',
    },
    contentDetails: { duration: 'P1DT2H3M4S' },
    status: { privacyStatus: 'public', uploadStatus: 'processed' },
  };
}

function harness() {
  const fetcher = vi.fn<typeof fetch>();
  const catalog = new YoutubeCatalog({ apiKey: fixtureKey, fetch: fetcher, now: () => epochMs });
  return { catalog, fetcher };
}

describe('YouTube inputs', () => {
  it.each([
    ['@Synthetic', { forHandle: '@Synthetic' }],
    ['@東', { forHandle: '@東' }],
    ['https://www.youtube.com/@Synthetic/videos?view=0', { forHandle: '@Synthetic' }],
    ['https://youtube.com/%40%E6%9D%B1%E4%BA%AC/', { forHandle: '@東京' }],
    [channelId, { id: channelId }],
    [`https://m.youtube.com/channel/${channelId}`, { id: channelId }],
  ])('normalizes channel input %s', (input, expected) => {
    expect(parseChannelInput(input)).toEqual(expected);
  });

  it.each([
    `https://www.youtube.com/watch?v=${videoId}&t=20`,
    `https://youtube.com/shorts/${videoId}`,
    `https://m.youtube.com/live/${videoId}#info`,
  ])('normalizes explicit video input %s', (input) => {
    expect(parseVideoInput(input)).toEqual({ videoId, url: `https://www.youtube.com/watch?v=${videoId}` });
  });

  it.each([
    'https://www.youtube.com/user/example',
    'https://youtube.com/c/Example/',
    'https://m.youtube.com/OldCustomUrl',
  ])('explains how to replace a legacy channel URL %s', async (input) => {
    const { catalog, fetcher } = harness();
    await expect(catalog.resolveChannel(input)).rejects.toMatchObject({
      code: 'unsupported_channel_url',
      message: expect.stringMatching(/handle.*channel ID/i),
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'http://www.youtube.com/@synthetic',
    'https://www.youtube.com:444/@synthetic',
    'https://attacker.example/@synthetic',
    'https://www.youtube.com.attacker.example/@synthetic',
    'https://attacker.example@youtube.com/@synthetic',
    'https://youtube.com@attacker.example/@synthetic',
    'https://www.youtube.com\\@synthetic',
    'https://www.youtube.com/@synthetic%2Fvideos',
    'https://www.youtube.com/ignored/%2E%2E/@synthetic',
    'https:///www.youtube.com/@synthetic',
    'https://www.youtube.com/@syn\n thetic',
    '@unescaped?x=1',
    'UCtooShort',
  ])('rejects malformed or malicious channel input %s without fetching', async (input) => {
    const { catalog, fetcher } = harness();
    await expect(catalog.resolveChannel(input)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    `https://www.youtube.com/watch?v=${videoId}&v=${otherVideoId}`,
    `https://www.youtube.com/live/${videoId}?v=${otherVideoId}`,
    'https://www.youtube.com/watch?v=short',
    `https://www.youtube.com.attacker.example/shorts/${videoId}`,
    `https://www.youtube.com/shorts/${videoId}/extra`,
    videoId,
  ])('rejects ambiguous or invalid video input %s', async (input) => {
    const { catalog, fetcher } = harness();
    await expect(catalog.resolveVideo(input)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('YouTube catalog adapter', () => {
  afterEach(() => vi.useRealTimers());

  it('rejects a non-catalog API resource without forwarding the key', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = new YoutubeApi({ apiKey: fixtureKey, fetch: fetcher });
    const invalidResource = 'https://example.invalid/' as Parameters<YoutubeApi['list']>[0];
    await expect(api.list(invalidResource, {})).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses the fixed documented channel endpoint and keeps the key out of the URL', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockResolvedValue(Response.json({ items: [channelItem()] }));
    expect(await catalog.resolveChannel('https://www.youtube.com/@Synthetic')).toEqual({ channel, uploadsPlaylistId: playlistId });
    const [input, init] = fetcher.mock.calls[0];
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/channels');
    expect(url.searchParams.get('forHandle')).toBe('@Synthetic');
    expect(url.searchParams.get('id')).toBeNull();
    expect(url.searchParams.get('key')).toBeNull();
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(fixtureKey);
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
  });

  it('leaves legacy custom URLs out of channel handles', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockResolvedValue(Response.json({ items: [channelItem({ title: channel.name, customUrl: 'LegacyName' })] }));
    expect(await catalog.resolveChannel(channelId)).toMatchObject({ channel: { handle: null } });
  });

  it('rejects identity conflicts and empty results for channels selected by ID or handle', async () => {
    const { catalog, fetcher } = harness();
    fetcher
      .mockResolvedValueOnce(Response.json({ items: [{ ...channelItem(), id: otherChannelId }] }))
      .mockResolvedValueOnce(Response.json({ items: [channelItem({ title: channel.name, customUrl: '@other' })] }))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    await expect(catalog.resolveChannel(channelId)).rejects.toMatchObject({ code: 'identity_mismatch' });
    await expect(catalog.resolveChannel('@synthetic')).rejects.toMatchObject({ code: 'identity_mismatch' });
    await expect(catalog.resolveChannel(channelId)).rejects.toMatchObject({ code: 'channel_not_found' });
  });

  it('rejects malformed page metadata and conflicting playlist video identities', async () => {
    const { catalog, fetcher } = harness();
    fetcher
      .mockResolvedValueOnce(Response.json({ items: [], nextPageToken: '' }))
      .mockResolvedValueOnce(Response.json({ pageInfo: { totalResults: 99 } }))
      .mockResolvedValueOnce(Response.json({ items: [{ contentDetails: { videoId }, snippet: { resourceId: { videoId: otherVideoId } } }] }));
    await expect(catalog.listUploads(playlistId, null)).rejects.toMatchObject({ code: 'invalid_page_token' });
    await expect(catalog.listUploads(playlistId, null)).rejects.toMatchObject({ code: 'malformed_response' });
    await expect(catalog.listUploads(playlistId, null)).rejects.toMatchObject({ code: 'identity_mismatch' });
  });

  it('rejects unrequested, wrong-channel, and duplicated video response IDs', async () => {
    const { catalog, fetcher } = harness();
    const item = videoItem();
    fetcher
      .mockResolvedValueOnce(Response.json({ items: [{ ...item, id: otherVideoId }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...item, snippet: { ...item.snippet, channelId: otherChannelId } }] }))
      .mockResolvedValueOnce(Response.json({ items: [item, item] }));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(catalog.getVideos(channel, [videoId])).rejects.toMatchObject({ code: 'identity_mismatch' });
    }
  });

  it('batches a longer explicit ID list and retains one omission per unique ID', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockImplementation(async () => Response.json({ items: [] }));
    const ids = Array.from({ length: 123 }, (_, i) => `BATCH${String(i).padStart(6, '0')}`);
    const inventory = await catalog.getVideos(channel, [...ids, ids[0]]);
    const batches = fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('id')?.split(',') ?? []);
    expect(batches.map((batch) => batch.length)).toEqual([50, 50, 23]);
    expect(batches.flat()).toEqual(ids);
    expect(inventory.map((entry) => entry.videoId)).toEqual(ids);
    expect(inventory.every((entry) => entry.availability === 'unavailable')).toBe(true);
  });

  it('resolves explicit imports by video ID and verifies their channel before returning canonical source metadata', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockResolvedValueOnce(Response.json({ items: [videoItem()] })).mockResolvedValueOnce(
      Response.json({ items: [{ id: channelId, snippet: { title: channel.name, customUrl: channel.handle } }] }),
    );
    expect(await catalog.resolveVideo(`https://youtube.com/shorts/${videoId}`)).toEqual({
      videoId,
      channel: { ...channel, name: 'Video owner display name' },
      url: `https://www.youtube.com/watch?v=${videoId}`,
      availability: 'available',
      metadata: {
        title: ' Original title · 東京 ',
        description: { status: 'available', text: 'First line\n\nSecond line — café 🌱' },
        publishedAt: { value: '2026-12-10T14:00:00.123456Z', precision: 'timestamp' },
        durationMs: 93_784_000,
        language: 'fr-CA',
        chapters: null,
        authors: [],
        speakers: [],
      },
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('id'))).toEqual([videoId, channelId]);
  });

  it('rejects explicit video imports when the API returns another video or no video', async () => {
    const { catalog, fetcher } = harness();
    fetcher
      .mockResolvedValueOnce(Response.json({ items: [{ ...videoItem(), id: otherVideoId }] }))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    const input = `https://youtube.com/watch?v=${videoId}`;
    await expect(catalog.resolveVideo(input)).rejects.toMatchObject({ code: 'identity_mismatch' });
    await expect(catalog.resolveVideo(input)).rejects.toMatchObject({ code: 'video_not_found' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['P', 'PT', 'P2YT5M', 'PT-1S', 'P9007199254740991D', 24])('keeps a metadata error entry for a malformed duration (%s)', async (duration) => {
    const { catalog, fetcher } = harness();
    fetcher.mockResolvedValue(Response.json({ items: [{ ...videoItem(), contentDetails: { duration } }] }));
    expect(await catalog.getVideos(channel, [videoId])).toEqual([
      { videoId, channel, url: `https://www.youtube.com/watch?v=${videoId}`, availability: 'metadata_error', metadata: null },
    ]);
  });

  it('does not use title and description languages as evidence for the original audio language', async () => {
    const { catalog, fetcher } = harness();
    const item = videoItem();
    fetcher.mockResolvedValue(Response.json({ items: [
      { ...item, snippet: { ...item.snippet, defaultAudioLanguage: undefined, publishedAt: '2026-12-10', description: '' } },
    ] }));
    expect(await catalog.getVideos(channel, [videoId])).toMatchObject([{ metadata: {
      language: 'und',
      description: { status: 'available', text: '' },
      publishedAt: { value: '2026-12-10', precision: 'date' },
    } }]);
  });

  it.each([
    [400, 'invalidPageToken', 'invalid_page_token'],
    [400, 'keyInvalid', 'authorization'],
    [401, 'authError', 'authorization'],
    [403, 'quotaExceeded', 'quota_exceeded'],
    [403, 'userRateLimitExceeded', 'rate_limited'],
    [429, 'rateLimitExceeded', 'rate_limited'],
    [503, 'backendError', 'network'],
  ])('classifies HTTP %s / %s without retaining raw response content', async (status, reason, code) => {
    const { catalog, fetcher } = harness();
    const raw = 'Unpublished synthetic payload: https://example.invalid/?key=secret-fixture';
    fetcher.mockResolvedValue(Response.json({ error: { errors: [{ reason, message: raw }], message: fixtureKey } }, { status }));
    const error = await catalog.listUploads(playlistId, 'test-cursor').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error).toMatchObject({ code, retryAt: null });
    expect(String(error)).not.toContain(raw);
    expect(JSON.stringify(error)).not.toContain(fixtureKey);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('enforces a Retry-After pause on the same client with its injected clock', async () => {
    let now = epochMs;
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '60' } }))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    const catalog = new YoutubeCatalog({ apiKey: fixtureKey, fetch: fetcher, now: () => now });
    const delayed = { code: 'rate_limited', retryAt: epochMs + 60_000 };
    await expect(catalog.resolveChannel(channelId)).rejects.toMatchObject(delayed);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 59_999;
    await expect(catalog.resolveChannel(channelId)).rejects.toMatchObject(delayed);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now++;
    await expect(catalog.resolveChannel(channelId)).rejects.toMatchObject({ code: 'channel_not_found' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not surface transport messages that expose a key or URL', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockRejectedValue(new Error(`Request failed for https://example.invalid/?key=${fixtureKey}`));
    const error = await catalog.resolveChannel(channelId).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'network' });
    expect(String(error)).not.toContain(fixtureKey);
    expect(error).not.toHaveProperty('cause');
  });

  it('bounds time spent waiting for the response body and aborts the request', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream()));
    const catalog = new YoutubeCatalog({ apiKey: fixtureKey, fetch: fetcher, timeoutMs: 250 });
    const run = expect(catalog.resolveChannel(channelId)).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(250);
    await run;
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors cancellation despite an injected transport that ignores abort', async () => {
    const { catalog, fetcher } = harness();
    fetcher.mockImplementation(() => new Promise(() => {}));
    const alreadyAborted = AbortSignal.abort('synthetic reason');
    await expect(catalog.resolveChannel(channelId, alreadyAborted)).rejects.toMatchObject({ code: 'cancelled' });
    expect(fetcher).not.toHaveBeenCalled();
    const controller = new AbortController();
    const run = expect(catalog.resolveChannel(channelId, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
    controller.abort('synthetic reason');
    await run;
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
