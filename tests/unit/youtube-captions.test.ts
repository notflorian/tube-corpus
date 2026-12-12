import { afterEach, describe, expect, it, vi } from 'vitest';
import { captionScope, ChromeCaptionAuthorization } from '../../src/providers/caption-authorization';
import { YoutubeCaptionProvider } from '../../src/providers/youtube-captions';
import { video } from '../fixtures/records';

const target = video('SYNTH000001');
const signal = new AbortController().signal;
const token = 'synthetic-access-marker';
const privateDetail = 'synthetic-private-detail';
const cueFile = 'WEBVTT\n\n01:02:03.456 --> 01:02:05.001\n<v Léa>Cafe\u0301 &amp;amp;\nbonjour';
const resource = (id = 'synthetic-caption', overrides = {}) => ({
  kind: 'youtube#caption', id, snippet: { videoId: target.videoId, language: 'fr-ca', trackKind: 'standard', isDraft: false,
    status: 'serving', lastUpdated: '2026-03-01T00:00:00Z', name: privateDetail, ...overrides },
});
const listed = (...items: unknown[]) => Response.json({ kind: 'youtube#captionListResponse', items });
function setup(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error(privateDetail);
    return next;
  });
  const auth = { currentToken: vi.fn(async (): Promise<string | null> => token), expired: vi.fn(async () => {}) };
  const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => 0, timeoutMs: 1000 });
  return { provider, fetcher, auth };
}

afterEach(() => vi.useRealTimers());

describe('Chrome caption consent', () => {
  it('requires an operator grant for the caption scope before silently using the Chrome cache', async () => {
    const getAuthToken = vi.fn().mockResolvedValue({ token, grantedScopes: [captionScope] });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const auth = new ChromeCaptionAuthorization({ getAuthToken, removeCachedAuthToken });
    expect(await auth.currentToken()).toBeNull();
    expect(getAuthToken).not.toHaveBeenCalled();
    expect(await auth.authorize()).toBe('authorized');
    expect(getAuthToken).toHaveBeenCalledWith({ interactive: true, scopes: [captionScope], enableGranularPermissions: true });
    expect(await auth.currentToken()).toBe(token);
    expect(getAuthToken).toHaveBeenLastCalledWith({ interactive: false, scopes: [captionScope] });
    await auth.expired(token);
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token });
    expect(await auth.currentToken()).toBeNull();
  });

  it('returns fixed refusal codes and keeps the provider unauthorized after refusal', async () => {
    const getAuthToken = vi.fn().mockRejectedValueOnce(new Error('The user did not approve access. ' + privateDetail))
      .mockResolvedValueOnce({ token, grantedScopes: [] }).mockRejectedValueOnce(new Error(privateDetail));
    const auth = new ChromeCaptionAuthorization({ getAuthToken, removeCachedAuthToken: vi.fn() });
    expect(await auth.authorize()).toBe('consent_refused');
    expect(await auth.authorize()).toBe('consent_refused');
    expect(await auth.authorize()).toBe('auth_required');
    expect(await auth.currentToken()).toBeNull();
  });
});

describe('official caption provider', () => {
  it('binds the selected listed identity to an original-language VTT download', async () => {
    const { provider, fetcher } = setup(listed(resource('fr-auto', { trackKind: 'ASR' }), resource('id/+=')), new Response(cueFile));
    const result = await provider.acquire(target, { requestedLanguage: 'fr' }, signal);
    expect(result).toMatchObject({ status: 'success', evidence: 'serving_track_download',
      selection: { actualLanguage: 'fr-CA', fallback: true },
      track: { videoId: target.videoId, trackKey: expect.stringMatching(/^youtube:[a-f0-9]{64}$/), language: 'fr-CA',
        originalLanguage: 'fr', translated: false, captionType: 'manual', complete: true, sourceRevision: '2026-03-01T00:00:00Z',
        cues: [{ startMs: 3723456, endMs: 3725001, text: 'Léa: Café &amp; bonjour' }] } });
    expect(JSON.stringify(result)).not.toContain(privateDetail);
    expect(JSON.stringify(result)).not.toContain(token);
    const [[list, listOptions], [download, downloadOptions]] = fetcher.mock.calls;
    expect(String(list)).toBe('https://youtube.googleapis.com/youtube/v3/captions?videoId=SYNTH000001&part=snippet');
    expect(String(download)).toBe('https://youtube.googleapis.com/youtube/v3/captions/id%2F%2B%3D?tfmt=vtt');
    for (const options of [listOptions, downloadOptions]) expect(options).toMatchObject({
      credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer ' + token },
    });
  });
  it('selects primary audio ahead of manual commentary or descriptive tracks', async () => {
    const { provider, fetcher } = setup(listed(resource('commentary', { audioTrackType: 'commentary' }),
      resource('descriptions', { audioTrackType: 'descriptive' }), resource('original', { audioTrackType: 'primary', trackKind: 'ASR' })),
    new Response(cueFile));
    expect(await provider.acquire(target, {}, signal)).toMatchObject({ status: 'success', track: { captionType: 'asr' } });
    expect(String(fetcher.mock.calls[1][0])).toContain('/original?');
  });
  it.each([['ASR', 'asr'], ['other', 'unknown']])('maps %s without guessing', async (trackKind, captionType) => {
    const { provider } = setup(listed(resource('id', { trackKind, language: undefined })), new Response(cueFile));
    expect(await provider.acquire(target, {}, signal)).toMatchObject({ status: 'success', track: { captionType, language: 'und' } });
  });

  it.each([
    [listed(), 'no_captions'],
    [listed(resource('id', { status: 'syncing' })), 'incomplete'],
    [listed(resource('id', { isDraft: true })), 'incomplete'],
    [listed(resource('id', { trackKind: 'forced' })), 'incomplete'],
    [listed(resource('id', { audioTrackType: 'commentary' })), 'incomplete'],
    [listed(resource('id', { audioTrackType: 'descriptive' })), 'incomplete'],
    [listed(resource('id', { videoId: 'SYNTH000002' })), 'identity_mismatch'],
    [listed(resource(), resource()), 'identity_mismatch'],
    [listed(resource('..')), 'malformed'],
    [listed(resource('id', { language: 'not_a_tag' })), 'malformed'],
    [Response.json({ items: [privateDetail] }), 'malformed'],
    [new Response(privateDetail), 'malformed'],
  ] as const)('returns %s list outcomes before download (%s)', async (response, status) => {
    const { provider, fetcher } = setup(response);
    expect(await provider.acquire(target, {}, signal)).toEqual({ status });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'unauthorized', 'auth_required'], [403, 'forbidden', 'restricted'],
    [403, 'quotaExceeded', 'quota_exhausted'], [429, 'rateLimitExceeded', 'rate_limited'],
    [503, 'backendError', 'transient'], [404, 'captionNotFound', 'ambiguous'], [400, 'couldNotConvert', 'incomplete'],
  ] as const)('classifies download %i %s without retrying', async (http, reason, status) => {
    const response = Response.json({ error: { errors: [{ reason }], message: privateDetail } },
      { status: http, headers: { 'Retry-After': '15' } });
    const { provider, auth, fetcher } = setup(listed(resource()), response);
    const delayed = ['restricted', 'transient', 'rate_limited', 'quota_exhausted'].includes(status);
    const outcome = { status, ...(delayed ? { retryAfterMs: 15000 } : {}) };
    expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
    if (delayed) expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
    expect(auth.expired).toHaveBeenCalledTimes(http === 401 ? 1 : 0);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('selects the same track whatever the list order and prefers a manual regional variant', async () => {
    for (const items of [[resource('auto', { trackKind: 'ASR', language: 'fr' }), resource('regional')],
      [resource('regional'), resource('auto', { trackKind: 'ASR', language: 'fr' })]]) {
      const { provider, fetcher } = setup(listed(...items), new Response(cueFile));
      expect(await provider.acquire(target, {}, signal)).toMatchObject({ status: 'success',
        selection: { reason: 'original_language', match: 'primary', actualLanguage: 'fr-CA' }, track: { captionType: 'manual' } });
      expect(String(fetcher.mock.calls[1][0])).toContain('/regional?');
    }
  });

  it('accepts a WebVTT download with descriptive headers and cue settings', async () => {
    const body = 'WEBVTT\nKind: captions\nLanguage: fr-CA\n\n00:00:01.000 --> 00:00:02.000 align:start position:0%\n<i>Bonjour</i>';
    const { provider } = setup(listed(resource()), new Response(body));
    expect(await provider.acquire(target, {}, signal)).toMatchObject({ status: 'success',
      track: { cues: [{ startMs: 1000, endMs: 2000, text: 'Bonjour' }] } });
  });

  it('rejects a WebVTT language header that conflicts with the listed track', async () => {
    const body = 'WEBVTT\nLanguage: en\n\n00:01.000 --> 00:02.000\nHello.';
    const { provider } = setup(listed(resource()), new Response(body));
    expect(await provider.acquire(target, { requestedLanguage: 'fr-CA' }, signal)).toEqual({ status: 'ambiguous' });
  });

  it('honors an HTTP-date Retry-After cooldown until it expires', async () => {
    let clock = 0;
    const responses = [listed(resource()), Response.json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } },
      { status: 429, headers: { 'Retry-After': new Date(30_000).toUTCString() } }), listed(), listed()];
    const fetcher = vi.fn<typeof fetch>(async () => responses.shift() ?? Promise.reject(new Error(privateDetail)));
    const authorization = { currentToken: async () => token, expired: async () => {} };
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization, now: () => clock, timeoutMs: 1000 });
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
    clock = 29_000;
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'rate_limited', retryAfterMs: 1000 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    clock = 30_000;
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('honors Retry-After from a 429 with a stalled body', async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream(), { status: 429, headers: { 'Retry-After': '60' } });
    const { provider, fetcher } = setup(response, listed());
    const pending = provider.acquire(target, {}, signal);
    await vi.advanceTimersByTimeAsync(1001);
    const outcome = { status: 'rate_limited', retryAfterMs: 60_000 };
    expect(await pending).toEqual(outcome);
    expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([50, 1000])('preserves a 403 with a stalled body under a %i ms acquisition deadline', async timeoutMs => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 403, headers: { 'Retry-After': '60' } });
    const { fetcher, auth } = setup(response, listed());
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => 0, timeoutMs });
    const pending = provider.acquire(target, {}, signal);
    await vi.advanceTimersByTimeAsync(Math.min(timeoutMs, 250));
    const outcome = { status: 'restricted', retryAfterMs: 60_000 };
    expect(await pending).toEqual(outcome);
    expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([[false, 'unavailable'], [true, 'ambiguous']] as const)(
    'classifies a 404 with a stalled body from its headers (download %s)', async (download, status) => {
      // Frozen timers keep the acquisition deadline from firing, so waiting on the body would hang the test.
      vi.useFakeTimers();
      const cancel = vi.fn();
      const missing = new Response(new ReadableStream({ cancel }), { status: 404 });
      const { provider } = setup(...(download ? [listed(resource()), missing] : [missing]));
      expect(await provider.acquire(target, {}, signal)).toEqual({ status });
      expect(cancel).toHaveBeenCalledOnce();
    });

  it('keeps a zero Retry-After on a 403 whose body stalls', async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream(), { status: 403, headers: { 'Retry-After': '0' } });
    const { fetcher, auth } = setup(response);
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => Date.now(), timeoutMs: 1000 });
    const pending = provider.acquire(target, {}, signal);
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toEqual({ status: 'restricted', retryAfterMs: 0 });
  });

  it('keeps an elapsed HTTP-date Retry-After as a zero delay on a 403 whose body stalls', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:01Z'));
    const response = new Response(new ReadableStream(), { status: 403,
      headers: { 'Retry-After': 'Wed, 01 Jan 2025 00:00:00 GMT' } });
    const { fetcher, auth } = setup(response);
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => Date.now(), timeoutMs: 1000 });
    const pending = provider.acquire(target, {}, signal);
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toEqual({ status: 'restricted', retryAfterMs: 0 });
  });

  it('classifies 401 and Retry-After on 503 from headers when the error body stalls', async () => {
    vi.useFakeTimers();
    for (const [http, outcome] of [[401, { status: 'auth_required' }], [503, { status: 'transient', retryAfterMs: 60_000 }]] as const) {
      const response = new Response(new ReadableStream(), { status: http, headers: { 'Retry-After': '60' } });
      const { provider, fetcher, auth } = setup(response, listed());
      const pending = provider.acquire(target, {}, signal);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await pending).toEqual(outcome);
      expect(auth.expired).toHaveBeenCalledTimes(http === 401 ? 1 : 0);
      if (http === 503) {
        expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
        expect(fetcher).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('reports auth_required even when token cache eviction never settles', async () => {
    vi.useFakeTimers();
    const { provider, auth } = setup(Response.json({}, { status: 401 }));
    auth.expired.mockImplementation(() => new Promise<void>(() => {}));
    const pending = provider.acquire(target, {}, signal);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await pending).toEqual({ status: 'auth_required' });
    expect(auth.expired).toHaveBeenCalledWith(token);
  });

  it('reports quota exhaustion without inventing a retry delay', async () => {
    const response = Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 });
    const { provider, fetcher } = setup(response, listed());
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'quota_exhausted' });
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('preserves a refusal or rate limit when its error body cannot be read', async () => {
    for (const [http, outcome] of [[403, { status: 'restricted', retryAfterMs: 2000 }],
      [429, { status: 'rate_limited', retryAfterMs: 2000 }]] as const) {
      const response = new Response(null, { status: http, headers: { 'Retry-After': '2' } });
      vi.spyOn(response, 'json').mockRejectedValue(new Error(privateDetail));
      const { provider } = setup(response);
      expect(await provider.acquire(target, {}, signal)).toEqual(outcome);
    }
  });

  it('binds the default fetch to the browser global', async () => {
    const native = vi.spyOn(globalThis, 'fetch').mockImplementation(function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(listed());
    });
    try {
      const { auth } = setup();
      expect(await new YoutubeCaptionProvider({ authorization: auth }).acquire(target, {}, signal)).toEqual({ status: 'no_captions' });
    } finally { native.mockRestore(); }
  });

  it('requires authorization and stops before transport', async () => {
    const { provider, auth, fetcher } = setup();
    auth.currentToken.mockResolvedValue(null);
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'auth_required' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [new Response('WEBVTT'), 'incomplete'],
    [new Response(cueFile, { status: 206 }), 'incomplete'],
    [new Response(cueFile.replace('<v Léa>', '<ruby>')), 'ambiguous'],
    [new Response(new Uint8Array([0xff, 0x80])), 'malformed'],
    [new Response(privateDetail), 'malformed'],
  ] as const)('rejects invalid or incomplete downloads', async (response, status) => {
    const { provider } = setup(listed(resource()), response);
    expect(await provider.acquire(target, {}, signal)).toEqual({ status });
  });

  it('sanitizes network failures', async () => {
    const { provider } = setup();
    expect(await provider.acquire(target, {}, signal)).toEqual({ status: 'transient' });
  });

  it.each(['timeout', 'cancelled'] as const)('enforces %s during body consumption', async status => {
    vi.useFakeTimers();
    const stalled = new Response();
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    vi.spyOn(stalled, 'arrayBuffer').mockImplementation(() => { reading(); return new Promise(() => {}); });
    const { provider, fetcher } = setup(listed(resource()), stalled);
    const controller = new AbortController();
    const pending = provider.acquire(target, {}, controller.signal);
    await started;
    if (status === 'timeout') await vi.advanceTimersByTimeAsync(1001);
    else controller.abort(privateDetail);
    expect(await pending).toEqual({ status });
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

  it('blocks further requests when cancelled during fetch', async () => {
    const { provider, fetcher } = setup();
    const controller = new AbortController();
    fetcher.mockImplementation(async () => { controller.abort(); return listed(resource()); });
    expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
