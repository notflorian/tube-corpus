import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { type CaptionAuthorization, captionScope, ChromeCaptionAuthorization } from '../../src/providers/caption-authorization';
import { type LanguagePolicy, selectCaptionTrack } from '../../src/providers/caption-contract';
import { YoutubeCaptionProvider } from '../../src/providers/youtube-captions';
import { video } from '../fixtures/records';

// Selection keeps its behavior; deadline tests observe each selection pass through the spy.
vi.mock('../../src/providers/caption-contract', async importOriginal => {
  const contract = await importOriginal<typeof import('../../src/providers/caption-contract')>();
  return { ...contract, selectCaptionTrack: vi.fn(contract.selectCaptionTrack) };
});

// The known duration ends exactly with the last cue of the synthetic download, which stays within bounds.
const target = video('SYNTH000001', { metadata: { ...video('SYNTH000001').metadata!, durationMs: 3_725_001 } });
const other = video('SYNTH000002', { metadata: target.metadata });
const signal = new AbortController().signal;
const token = 'synthetic-access-marker';
const granted = { token, grantedScopes: [captionScope] };
const privateDetail = 'synthetic-private-detail';
const cueFile = 'WEBVTT\n\n01:02:03.456 --> 01:02:05.001\n<v Léa>Cafe\u0301 &amp;amp;\nbonjour';
const vtt = () => new Response(cueFile);
const resource = (id = 'synthetic-caption', overrides = {}) => ({
  kind: 'youtube#caption', id, snippet: { videoId: target.videoId, language: 'fr-ca', trackKind: 'standard', isDraft: false,
    status: 'serving', lastUpdated: '2026-03-01T00:00:00Z', name: privateDetail, ...overrides },
});
const chromeAuth = (getAuthToken: Mock, removeCachedAuthToken = vi.fn()) =>
  new ChromeCaptionAuthorization({ getAuthToken, removeCachedAuthToken });
const grantedAuth = async (...args: Parameters<typeof chromeAuth>) => {
  const auth = chromeAuth(...args);
  expect(await auth.authorize()).toBe('authorized');
  return auth;
};
const acquire = (provider: YoutubeCaptionProvider, policy: LanguagePolicy = {}) => provider.acquire(target, policy, signal);
const listed = (...items: unknown[]) => Response.json({ kind: 'youtube#captionListResponse', items });
// The wall clock of every provider built here; each test starts at zero.
let wallClock = 0;
const providerFor = (fetcher: typeof fetch, authorization: CaptionAuthorization, monotonic?: () => number) =>
  new YoutubeCaptionProvider({ fetch: fetcher, authorization, now: () => wallClock, monotonic, timeoutMs: 1000 });
function setup(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error(privateDetail);
    return next;
  });
  const auth = { currentToken: vi.fn(async (): Promise<string | null> => token), isCurrent: vi.fn(() => true), expired: vi.fn(async () => {}) };
  return { provider: providerFor(fetcher, auth), fetcher, auth };
}

interface Settlers { resolve: (value: object) => void; reject: (error: Error) => void }

afterEach(() => {
  wallClock = 0;
  vi.mocked(selectCaptionTrack).mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Chrome caption consent', () => {
  it('requires an operator grant for the caption scope before silently using the Chrome cache', async () => {
    const getAuthToken = vi.fn().mockResolvedValue(granted);
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const auth = chromeAuth(getAuthToken, removeCachedAuthToken);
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

  it.each([
    ['resolves without a token', (finish: Settlers) => finish.resolve({})],
    ['fails', (finish: Settlers) => finish.reject(new Error(privateDetail))],
    ['resolves with a valid token', (finish: Settlers) => finish.resolve({ token: 'synthetic-stale-marker', grantedScopes: [captionScope] })],
  ])('keeps a newer operator grant when an earlier silent lookup %s', async (_case, settle) => {
    let finish!: Settlers;
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve, reject }; }))
      .mockResolvedValue(granted);
    const auth = await grantedAuth(getAuthToken);
    const stale = auth.currentToken();
    expect(await auth.authorize()).toBe('authorized');
    settle(finish);
    expect(await stale).toBeNull();
    expect(auth.authorized).toBe(true);
    expect(await auth.currentToken()).toBe(token);
  });

  it('ignores a valid token from a silent lookup overtaken by a refused re-authorization', async () => {
    let finish!: Settlers;
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve, reject }; }))
      .mockRejectedValueOnce(new Error('The user did not approve access.'));
    const auth = await grantedAuth(getAuthToken);
    const stale = auth.currentToken();
    expect(await auth.authorize()).toBe('consent_refused');
    finish.resolve(granted);
    expect(await stale).toBeNull();
    expect(auth.authorized).toBe(false);
    expect(await auth.currentToken()).toBeNull();
    expect(getAuthToken).toHaveBeenCalledTimes(3);
  });

  it('ignores a valid token from a silent lookup overtaken by an eviction', async () => {
    let finish!: Settlers;
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve, reject }; }));
    const auth = await grantedAuth(getAuthToken);
    const stale = auth.currentToken();
    await auth.expired(token);
    finish.resolve(granted);
    expect(await stale).toBeNull();
    expect(auth.authorized).toBe(false);
  });

  it('sends no request with a token whose silent lookup a refused re-authorization overtook', async () => {
    let finish!: Settlers;
    let lookupStarted!: () => void;
    const started = new Promise<void>(resolve => { lookupStarted = resolve; });
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockImplementationOnce(() => { lookupStarted(); return new Promise((resolve, reject) => { finish = { resolve, reject }; }); })
      .mockRejectedValueOnce(new Error('The user denied access.'));
    const authorization = await grantedAuth(getAuthToken);
    const fetcher = vi.fn<typeof fetch>(async () => listed(resource()));
    const provider = providerFor(fetcher, authorization);
    const pending = acquire(provider);
    await started;
    expect(await authorization.authorize()).toBe('consent_refused');
    finish.resolve(granted);
    expect(await pending).toEqual({ status: 'auth_required' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'OAuth2 request failed: Connection failed (-106).',
    'OAuth2 request failed: Connection failed (-106). ' + privateDetail,
    privateDetail,
  ])('keeps the grant and resumes without new consent after a temporary silent lookup failure %j', async message => {
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockRejectedValueOnce(new Error(message)).mockResolvedValue(granted);
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const authorization = await grantedAuth(getAuthToken, removeCachedAuthToken);
    const { fetcher } = setup(listed(resource()), vtt());
    const provider = providerFor(fetcher, authorization);
    expect(await acquire(provider)).toEqual({ status: 'transient' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(removeCachedAuthToken).not.toHaveBeenCalled();
    expect(authorization.authorized).toBe(true);
    expect(await acquire(provider)).toMatchObject({ status: 'success', track: { videoId: target.videoId } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(getAuthToken.mock.calls.filter(([details]) => details.interactive)).toHaveLength(1);
  });

  it.each([
    'OAuth2 not granted or revoked.',
    'The user is not signed in.',
    'The user did not approve access.',
    'User interaction required.',
    'user interaction required ' + privateDetail,
    'OAuth2 request failed: Service responded with error: \'invalid_grant\'',
    'The user turned off browser signin',
  ])('revokes the grant without a request or a new prompt when a silent lookup reports %j', async message => {
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockRejectedValueOnce(new Error(message)).mockResolvedValue(granted);
    const authorization = await grantedAuth(getAuthToken);
    const fetcher = vi.fn<typeof fetch>(async () => listed(resource()));
    const provider = providerFor(fetcher, authorization);
    expect(await acquire(provider)).toEqual({ status: 'auth_required' });
    expect(authorization.authorized).toBe(false);
    expect(await acquire(provider)).toEqual({ status: 'auth_required' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(getAuthToken).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['without a token', {}],
    ['without the caption scope', { token, grantedScopes: [] }],
  ])('revokes the grant when a silent lookup resolves %s', async (_case, lookup) => {
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted).mockResolvedValueOnce(lookup);
    const auth = await grantedAuth(getAuthToken);
    expect(await auth.currentToken()).toBeNull();
    expect(auth.authorized).toBe(false);
  });

  it('returns fixed refusal codes and keeps the provider unauthorized after refusal', async () => {
    const getAuthToken = vi.fn().mockRejectedValueOnce(new Error('The user did not approve access. ' + privateDetail))
      .mockResolvedValueOnce({ token, grantedScopes: [] }).mockRejectedValueOnce(new Error(privateDetail));
    const auth = chromeAuth(getAuthToken);
    expect(await auth.authorize()).toBe('consent_refused');
    expect(await auth.authorize()).toBe('consent_refused');
    expect(await auth.authorize()).toBe('auth_required');
    expect(await auth.currentToken()).toBeNull();
  });
});

describe('caption grant generations', () => {
  const renewed = 'synthetic-renewed-marker';
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(settle => { resolve = settle; });
    return { promise, resolve };
  };

  it('ignores an earlier interactive grant that resolves after a newer refusal', async () => {
    let finish!: Settlers;
    const getAuthToken = vi.fn().mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve, reject }; }))
      .mockRejectedValueOnce(new Error('The user denied access.'));
    const auth = chromeAuth(getAuthToken);
    const earlier = auth.authorize();
    expect(await auth.authorize()).toBe('consent_refused');
    finish.resolve(granted);
    expect(await earlier).toBe('auth_required');
    expect(auth.authorized).toBe(false);
    expect(auth.isCurrent(token)).toBe(false);
    expect(await auth.currentToken()).toBeNull();
    expect(getAuthToken).toHaveBeenCalledTimes(2);
  });

  it('ignores an earlier interactive grant that resolves after a newer grant was evicted', async () => {
    let finish!: Settlers;
    const getAuthToken = vi.fn().mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve, reject }; }))
      .mockResolvedValueOnce({ token: renewed, grantedScopes: [captionScope] });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const auth = chromeAuth(getAuthToken, removeCachedAuthToken);
    const earlier = auth.authorize();
    expect(await auth.authorize()).toBe('authorized');
    await auth.expired(renewed);
    finish.resolve(granted);
    expect(await earlier).toBe('auth_required');
    expect(auth.authorized).toBe(false);
    expect(await auth.currentToken()).toBeNull();
    expect(removeCachedAuthToken).toHaveBeenCalledExactlyOnceWith({ token: renewed });
  });

  it('evicts a late-rejected earlier token without revoking a renewed grant with a distinct token', async () => {
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockResolvedValue({ token: renewed, grantedScopes: [captionScope] });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const auth = await grantedAuth(getAuthToken, removeCachedAuthToken);
    expect(await auth.authorize()).toBe('authorized');
    await auth.expired(token);
    expect(removeCachedAuthToken).toHaveBeenCalledExactlyOnceWith({ token });
    expect(auth.authorized).toBe(true);
    expect(auth.isCurrent(renewed)).toBe(true);
    expect(await auth.currentToken()).toBe(renewed);
  });

  it('keeps a renewed grant and the Retry-After cooldown when a request with the earlier token is rejected late', async () => {
    const getAuthToken = vi.fn().mockResolvedValueOnce(granted)
      .mockResolvedValueOnce(granted)
      .mockResolvedValue({ token: renewed, grantedScopes: [captionScope] });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const authorization = await grantedAuth(getAuthToken, removeCachedAuthToken);
    const rejection = deferred<Response>();
    const responses = [rejection.promise, Promise.resolve(listed())];
    const fetcher = vi.fn<typeof fetch>(() => responses.shift() ?? Promise.reject(new Error(privateDetail)));
    const provider = providerFor(fetcher, authorization);
    const pending = acquire(provider);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(await authorization.authorize()).toBe('authorized');
    rejection.resolve(Response.json({}, { status: 401, headers: { 'Retry-After': '60' } }));
    expect(await pending).toEqual({ status: 'auth_required', retryAfterMs: 60_000 });
    await vi.waitFor(() => expect(removeCachedAuthToken).toHaveBeenCalledExactlyOnceWith({ token }));
    expect(authorization.authorized).toBe(true);
    expect(authorization.isCurrent(renewed)).toBe(true);
    wallClock = 30_000;
    expect(await acquire(provider)).toEqual({ status: 'auth_required', retryAfterMs: 30_000 });
    wallClock = 60_000;
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
    expect(fetcher.mock.calls[1][1]?.headers).toEqual({ Authorization: 'Bearer ' + renewed });
  });

  it.each([
    ['a refused re-authorization', async (authorization: ChromeCaptionAuthorization) => {
      expect(await authorization.authorize()).toBe('consent_refused');
    }],
    ['a concurrent rejection of the same token', async (authorization: ChromeCaptionAuthorization, provider: YoutubeCaptionProvider) => {
      expect(await acquire(provider)).toEqual({ status: 'auth_required' });
    }],
  ])('sends no download with a token invalidated by %s while the list request is pending', async (_case, invalidate) => {
    let refuse = false;
    const getAuthToken = vi.fn(async ({ interactive }: chrome.identity.TokenDetails) => {
      if (interactive && refuse) throw new Error('The user denied access.');
      return granted;
    });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const authorization = await grantedAuth(getAuthToken, removeCachedAuthToken);
    const list = deferred<Response>();
    const responses = [list.promise, Promise.resolve(Response.json({}, { status: 401 }))];
    const fetcher = vi.fn<typeof fetch>(() => responses.shift() ?? Promise.resolve(vtt()));
    const provider = providerFor(fetcher, authorization);
    const pending = acquire(provider);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    refuse = true;
    await invalidate(authorization, provider);
    list.resolve(listed(resource()));
    expect(await pending).toEqual({ status: 'auth_required' });
    expect(fetcher.mock.calls.every(([url]) => !String(url).includes('tfmt='))).toBe(true);
    expect(authorization.authorized).toBe(false);
  });
});

describe('official caption provider', () => {
  it('binds the selected listed identity to an original-language VTT download', async () => {
    const { provider, fetcher } = setup(listed(resource('fr-auto', { trackKind: 'ASR' }), resource('id/+=')), vtt());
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
    vtt());
    expect(await acquire(provider)).toMatchObject({ status: 'success', track: { captionType: 'asr' } });
    expect(String(fetcher.mock.calls[1][0])).toContain('/original?');
  });
  it.each([['ASR', 'asr'], ['other', 'unknown']])('maps %s without guessing', async (trackKind, captionType) => {
    const { provider } = setup(listed(resource('id', { trackKind, language: undefined })), vtt());
    expect(await acquire(provider)).toMatchObject({ status: 'success', track: { captionType, language: 'und' } });
  });

  it.each([
    [listed(), 'no_captions'],
    [listed(resource('id', { status: 'syncing' })), 'incomplete'],
    [listed(resource('id', { status: 'failed' })), 'incomplete'],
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
    expect(await acquire(provider)).toEqual({ status });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([[['serving']], [1], [null], [true]])('rejects the non-string status %j before downloading a valid alternative', async status => {
    const { provider, fetcher } = setup(listed(resource('french', { status }), resource('english', { language: 'en' })), vtt());
    expect(await acquire(provider)).toEqual({ status: 'malformed' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  const unusableLabels = ['sgn', 'art', 'zh-yue', 'x-foo', 'not_a_tag', ''];
  const bothOrders = (first: unknown, second: unknown) => [[first, second], [second, first]];

  it.each(unusableLabels)('downloads the valid French track beside a sibling labeled %j in either order', async label => {
    for (const items of bothOrders(resource('french'), resource('sibling', { language: label }))) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider)).toMatchObject({ status: 'success',
        selection: { actualLanguage: 'fr-CA', reason: 'original_language' }, track: { language: 'fr-CA', qualityFlags: [] } });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(String(fetcher.mock.calls[1][0])).toContain('/french?');
    }
  });

  it('keeps an absent language as und beside a sibling with an unusable label', async () => {
    for (const items of bothOrders(resource('unknown', { language: undefined }), resource('sibling', { language: 'sgn' }))) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider)).toMatchObject({ status: 'success', track: { language: 'und' } });
      expect(String(fetcher.mock.calls[1][0])).toContain('/unknown?');
    }
  });

  it('returns malformed before download when no listed label is usable', async () => {
    const { provider, fetcher } = setup(listed(...unusableLabels.map((language, index) => resource('id' + index, { language }))));
    expect(await acquire(provider)).toEqual({ status: 'malformed' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    [{ requestedLanguage: 'de' }, 'language_unavailable'],
    [{ requestedLanguage: 'sgn' }, 'malformed'],
  ] as const)('honors the strict request %j without downloading beside an unusable label', async (policy, status) => {
    for (const items of bothOrders(resource('french'), resource('sibling', { language: 'sgn' }))) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider, policy)).toEqual({ status });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it('reports an incomplete French track beside an unusable label without downloading', async () => {
    for (const items of bothOrders(resource('french', { status: 'syncing' }), resource('sibling', { language: 'x-foo' }))) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider)).toEqual({ status: 'incomplete' });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  const syncingFrench = resource('french', { language: 'fr', status: 'syncing' });
  it.each([
    ['English', resource('english', { language: 'en' }), {}],
    ['English', resource('english', { language: 'en' }), { requestedLanguage: 'fr' }],
    ['English', resource('english', { language: 'en' }), { requestedLanguage: 'fr', allowFallback: true }],
    ['French ASR', resource('asr', { language: 'fr', trackKind: 'ASR' }), {}],
  ])('reports a preferred syncing track as incomplete instead of downloading a serving %s track with policy %j', async (_case, serving, policy) => {
    for (const items of bothOrders(syncingFrench, serving)) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider, policy)).toEqual({ status: 'incomplete' });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it('prefers a serving track over a syncing track of equal priority whatever their keys and order', async () => {
    for (const [syncing, serving] of bothOrders('one', 'two') as string[][]) {
      for (const items of bothOrders(resource(syncing, { status: 'syncing' }), resource(serving))) {
        const { provider, fetcher } = setup(listed(...items), vtt());
        expect(await acquire(provider)).toMatchObject({ status: 'success' });
        expect(String(fetcher.mock.calls[1][0])).toContain(`/${serving}?`);
      }
    }
  });

  type MutablePolicy = { requestedLanguage?: string; allowFallback?: boolean; preferredLanguages?: string[] };
  const english = resource('english', { language: 'en' });
  it.each<[string, object[], MutablePolicy, (policy: MutablePolicy) => void, object]>([
    ['allowing a refused fallback', [resource('french', { language: 'fr' })], { requestedLanguage: 'de' },
      policy => { policy.allowFallback = true; }, { status: 'language_unavailable' }],
    ['changing the requested language', [resource(), english], { requestedLanguage: 'fr' },
      policy => { policy.requestedLanguage = 'en'; }, { status: 'success', selection: { requestedLanguage: 'fr', actualLanguage: 'fr-CA' } }],
    ['reordering the preferences', [english, resource('german', { language: 'de' })], { preferredLanguages: ['en', 'de'] },
      policy => { policy.preferredLanguages?.reverse(); }, { status: 'success', selection: { reason: 'preference', actualLanguage: 'en' } }],
  ])('ignores a policy mutation %s once the acquisition started', async (_case, items, policy, mutate, outcome) => {
    const { provider } = setup(listed(...items), vtt());
    const pending = acquire(provider, policy);
    mutate(policy);
    expect(await pending).toMatchObject(outcome);
  });

  it.each([{ isDraft: true }, { trackKind: 'forced' }, { audioTrackType: 'commentary' }, { audioTrackType: 'descriptive' },
    { status: 'failed' }])('downloads a serving English track beside an ineligible French track with %j', async overrides => {
    const { provider, fetcher } = setup(listed(resource('french', { language: 'fr', ...overrides }),
      resource('english', { language: 'en' })), vtt());
    expect(await acquire(provider)).toMatchObject({ status: 'success', selection: { actualLanguage: 'en' } });
    expect(String(fetcher.mock.calls[1][0])).toContain('/english?');
  });

  it.each([
    ['another video', resource('sibling', { language: 'sgn', videoId: 'SYNTH000002' }), 'identity_mismatch'],
    ['a repeated identifier', resource('french', { language: 'zh-yue' }), 'identity_mismatch'],
    ['an unsafe identifier', resource('..', { language: 'x-foo' }), 'malformed'],
    ['a non-string status', resource('sibling', { language: 'art', status: 1 }), 'malformed'],
    ['an unknown status', resource('sibling', { language: 'art', status: 'pending' }), 'malformed'],
    ['a non-boolean draft flag', resource('sibling', { language: 'sgn', isDraft: 'false' }), 'malformed'],
    ['a non-string track kind', resource('sibling', { language: 'not_a_tag', trackKind: 1 }), 'malformed'],
    ['an invalid timestamp', resource('sibling', { language: 'sgn', lastUpdated: 'yesterday' }), 'malformed'],
    ['a non-string language', resource('sibling', { language: 1 }), 'malformed'],
  ])('blocks the valid French track for a sibling with %s and an unusable label', async (_case, sibling, status) => {
    for (const items of bothOrders(resource('french'), sibling)) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider)).toEqual({ status });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it('rejects a listed caption with a duplicated snippet member before download', async () => {
    const text = JSON.stringify({ kind: 'youtube#captionListResponse', items: [resource('id', { videoId: 'SYNTH000002' })] })
      .replace('"videoId":"SYNTH000002"', '"videoId":"SYNTH000002","videoId":"SYNTH000001"');
    const { provider, fetcher } = setup(new Response(text), vtt());
    expect(await acquire(provider)).toEqual({ status: 'malformed' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    [401, 'unauthorized', 'auth_required'], [403, 'forbidden', 'restricted'],
    [403, 'quotaExceeded', 'quota_exhausted'], [429, 'rateLimitExceeded', 'rate_limited'],
    [429, 'quotaExceeded', 'quota_exhausted'], [429, 'dailyLimitExceeded', 'quota_exhausted'], [429, 'QUOTA_EXCEEDED', 'quota_exhausted'],
    [503, 'backendError', 'transient'], [404, 'captionNotFound', 'ambiguous'], [400, 'couldNotConvert', 'incomplete'],
    [202, 'accepted', 'incomplete'], [206, 'partial', 'incomplete'], [200, 'Content-Range', 'incomplete'],
  ] as const)('classifies download %i %s and replays its Retry-After without retrying until it expires', async (http, reason, status) => {
    const response = Response.json({ error: { errors: [{ reason }], message: privateDetail } },
      { status: http, headers: { 'Retry-After': '15', ...http === 200 ? { 'Content-Range': 'bytes 0-9/20' } : {} } });
    const { provider, auth, fetcher } = setup(listed(resource()), response, listed());
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 15_000 });
    wallClock = 14_999;
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 1 });
    expect(auth.expired).toHaveBeenCalledTimes(http === 401 ? 1 : 0);
    expect(auth.currentToken).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
    wallClock = 15_000;
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
  });

  // Reading the body takes ten seconds of the delay, even when the stream fails.
  const late = (text?: string | Uint8Array) => new Response(new ReadableStream({ pull(stream) {
    wallClock += 10_000;
    if (text === undefined) return stream.error(new Error(privateDetail));
    stream.enqueue(typeof text === 'string' ? new TextEncoder().encode(text) : text);
    stream.close();
  } }, { highWaterMark: 0 }), { headers: { 'Retry-After': '60' } });
  const list = (status = 'serving') => late(JSON.stringify({ kind: 'youtube#captionListResponse', items: [resource('id', { status })] }));
  it.each([
    ['a download body that fails', 'transient', () => [list(), late()]],
    ['a malformed listing', 'malformed', () => [late('{')]],
    ['an ambiguous download', 'ambiguous', () => [list(), late(cueFile.replace('<v Léa>', '<ruby>'))]],
    ['a download with only a note', 'incomplete', () => [list(), late('WEBVTT\n\nNOTE synthetic')]],
    ['a listing that selects a syncing track', 'incomplete', () => [list('syncing')]],
    ['a malformed listing at timeout', 'malformed', () => [late('{')], 2],
    ['a malformed download at timeout', 'malformed', () => [list(), late(new Uint8Array([0xff]))], 2],
    ['a valid listing at the checkpoint before the read', 'transient', () => [list()], -1],
    ['a valid download at the checkpoint before the read', 'transient', () => [list(), late(cueFile)], -1],
    ['a valid listing at the checkpoint after the read', 'transient', () => [list()], 1],
    ['a valid download at the checkpoint after the read', 'transient', () => [list(), late(cueFile)], 1],
  ] as const)('keeps Retry-After for a 200 with %s as a %s cooldown', async (_case, status, responses, expireAt: number = 0) => {
    const replies = responses();
    const { fetcher, auth } = setup(...replies, listed());
    // A negative index expires on receipt of the final response; a positive one counts checkpoints after its body is read.
    let reads = 0;
    const response = replies.at(-1)!;
    const provider = providerFor(fetcher, auth, () => {
      const expired = expireAt < 0 ? fetcher.mock.calls.length === replies.length
        : expireAt > 0 && response.bodyUsed && ++reads >= expireAt;
      return expired ? 1001 : 0;
    });
    const retryAfterMs = expireAt < 0 ? 60_000 : 50_000;
    expect(await acquire(provider)).toEqual(expireAt ? { status: 'timeout' } : { status, retryAfterMs });
    const requests = fetcher.mock.calls.length;
    expect(requests).toBe(replies.length);
    expect(await acquire(provider)).toEqual({ status, retryAfterMs });
    wallClock += retryAfterMs - 1;
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 1 });
    expect(auth.currentToken).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(requests);
    wallClock++;
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
  });

  it('does not carry Retry-After from a valid listing into a failed download', async () => {
    const { provider } = setup(list(), new Response('WEBVTT'), listed());
    expect(await acquire(provider)).toEqual({ status: 'incomplete' });
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
  });

  it.each([
    ['a listing 404', false, 404, undefined, 'unavailable', 'transient'],
    ['a download 404', true, 404, undefined, 'ambiguous', 'transient'],
    ['a download conversion failure', true, 400, 'couldNotConvert', 'incomplete', 'transient'],
    ['a download refusal', true, 403, 'forbidden', 'restricted', 'transient'],
    ['a download quota exhaustion', true, 403, 'quotaExceeded', 'quota_exhausted', 'quota_exhausted'],
  ] as const)('confines the outcome of %s to its video while its Retry-After delays every video', async (
    _case, download, http, reason, status, otherStatus) => {
    const rejected = Response.json({ error: { errors: reason ? [{ reason }] : [] } }, { status: http, headers: { 'Retry-After': '60' } });
    const { provider, fetcher, auth } = setup(...(download ? [listed(resource())] : []), rejected,
      listed(resource('other', { videoId: other.videoId })), vtt());
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 60_000 });
    const requests = fetcher.mock.calls.length;
    wallClock = 15_000;
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 45_000 });
    expect(await provider.acquire(other, {}, signal)).toEqual({ status: otherStatus, retryAfterMs: 45_000 });
    expect(auth.currentToken).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(requests);
    wallClock = 60_000;
    expect(await provider.acquire(other, {}, signal)).toMatchObject({ status: 'success', track: { videoId: other.videoId } });
  });

  it.each([
    ['a rate limit', 'unavailable', 429, 'rateLimitExceeded', 'rate_limited', 404],
    ['a quota exhaustion', 'unavailable', 403, 'quotaExceeded', 'quota_exhausted', 404],
    ['a rate limit refined to a quota exhaustion', 'transient', 429, 'quotaExceeded', 'quota_exhausted', 503],
    ['a rate limit', 'transient', 429, 'rateLimitExceeded', 'rate_limited', 503],
  ] as const)('replays %s for every video until it ends, then a longer %s outcome, in either response order', async (
    _case, otherStatus, http, reason, pause, otherHttp) => {
    for (const order of [[target, other], [other, target]]) {
      wallClock = 0;
      const replies = new Map<string | null, (response: Response) => void>();
      const { provider, fetcher, auth } = setup();
      fetcher.mockImplementation(url => new Promise(resolve => replies.set(new URL(String(url)).searchParams.get('videoId'), resolve)));
      const [targetOutcome, otherOutcome] = [target, other].map(item => provider.acquire(item, {}, signal));
      await vi.waitFor(() => expect(replies.size).toBe(2));
      for (const { videoId } of order) {
        replies.get(videoId)!(videoId === target.videoId
          ? Response.json({ error: { errors: [{ reason }] } }, { status: http, headers: { 'Retry-After': '30' } })
          : new Response(null, { status: otherHttp, headers: { 'Retry-After': '60' } }));
        await (videoId === target.videoId ? targetOutcome : otherOutcome);
      }
      expect(await targetOutcome).toEqual({ status: pause, retryAfterMs: 30_000 });
      expect(await otherOutcome).toEqual({ status: otherStatus, retryAfterMs: 60_000 });
      // Replays never wait for a token lookup, even a stalled one.
      auth.currentToken.mockImplementation(() => new Promise(() => {}));
      for (const [at, targetStatus, waitingStatus] of [[10_000, pause, pause], [29_999, pause, pause],
        [30_000, 'transient', otherStatus], [59_999, 'transient', otherStatus]] as const) {
        wallClock = at;
        expect(await acquire(provider)).toEqual({ status: targetStatus, retryAfterMs: 60_000 - at });
        expect(await provider.acquire(other, {}, signal)).toEqual({ status: waitingStatus, retryAfterMs: 60_000 - at });
      }
      expect(auth.currentToken).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledTimes(2);
      wallClock = 60_000;
      auth.currentToken.mockResolvedValue(token);
      fetcher.mockImplementation(async () => listed());
      expect(await acquire(provider)).toEqual({ status: 'no_captions' });
    }
  });

  it('requires authorization and evicts the token for an insufficient-scope challenge whose body stalls', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 403, headers: {
      'WWW-Authenticate': 'Bearer realm="https://accounts.google.com/", error="insufficient_scope", scope="' + captionScope + '"',
    } });
    const { provider, fetcher, auth } = setup(response);
    expect(await acquire(provider)).toEqual({ status: 'auth_required' });
    expect(auth.expired).toHaveBeenCalledExactlyOnceWith(token);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    ['an insufficient-scope reason', [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com' }], 'auth_required'],
    ['only a user permission reason', [], 'restricted'],
  ] as const)('classifies a download 403 with %s', async (_case, details, status) => {
    const response = Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: privateDetail,
      errors: [{ reason: 'insufficientPermissions' }], details } },
    { status: 403, headers: { 'WWW-Authenticate': 'Bearer realm="https://accounts.google.com/"' } });
    const { provider, auth } = setup(listed(resource()), response);
    expect(await acquire(provider)).toEqual({ status });
    expect(auth.expired).toHaveBeenCalledTimes(status === 'auth_required' ? 1 : 0);
  });

  it.each([['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'auth_required'], ['quotaExceeded', 'quota_exhausted']] as const)(
    'classifies a 403 whose %s error body arrives within the acquisition deadline', async (reason, status) => {
      vi.useFakeTimers();
      const body = new ReadableStream({ async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 300));
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { errors: [{ reason }] } })));
        controller.close();
      } });
      const { provider, auth } = setup(new Response(body, { status: 403 }));
      const pending = acquire(provider);
      await vi.advanceTimersByTimeAsync(300);
      expect(await pending).toEqual({ status });
      expect(auth.expired).toHaveBeenCalledTimes(status === 'auth_required' ? 1 : 0);
    });

  it('selects the same track whatever the list order and prefers a manual regional variant', async () => {
    for (const items of [[resource('auto', { trackKind: 'ASR', language: 'fr' }), resource('regional')],
      [resource('regional'), resource('auto', { trackKind: 'ASR', language: 'fr' })]]) {
      const { provider, fetcher } = setup(listed(...items), vtt());
      expect(await acquire(provider)).toMatchObject({ status: 'success',
        selection: { reason: 'original_language', match: 'primary', actualLanguage: 'fr-CA' }, track: { captionType: 'manual' } });
      expect(String(fetcher.mock.calls[1][0])).toContain('/regional?');
    }
  });

  it('accepts a WebVTT download with descriptive headers and cue settings', async () => {
    const body = 'WEBVTT\nKind: captions\nLanguage: fr-CA\n\n00:00:01.000 --> 00:00:02.000 align:start position:0%\n<i>Bonjour</i>';
    const { provider } = setup(listed(resource()), new Response(body));
    expect(await acquire(provider)).toMatchObject({ status: 'success',
      track: { cues: [{ startMs: 1000, endMs: 2000, text: 'Bonjour' }] } });
  });

  it('keeps text and timing for legal downloaded WebVTT cue settings', async () => {
    const body = 'WEBVTT\n\n00:01.000 --> 00:02.000 line:-1,end position:100%,line-left size:33.5% region:fr\u00e9d:1\nBonjour';
    const { provider } = setup(listed(resource()), new Response(body));
    expect(await acquire(provider)).toMatchObject({ status: 'success',
      track: { cues: [{ startMs: 1000, endMs: 2000, text: 'Bonjour' }] } });
  });

  it.each([
    ['line:00:02.000-->00:03.000', 'malformed'],
    ['align:start --> 00:03.000', 'malformed'],
    ['align:startBonjour', 'ambiguous'],
    ['align:start align:end', 'ambiguous'],
    ['line:1.5', 'ambiguous'],
    ['size:101%', 'ambiguous'],
    ['position:50%,start', 'ambiguous'],
    ['vertical:ltr', 'ambiguous'],
  ])('rejects downloaded WebVTT cue settings %j as %s', async (settings, status) => {
    const { provider } = setup(listed(resource()), new Response('WEBVTT\n\n00:01.000 --> 00:02.000 ' + settings + '\nCafé'));
    expect(await acquire(provider)).toEqual({ status });
  });

  it('rejects a WebVTT language header that conflicts with the listed track', async () => {
    const body = 'WEBVTT\nLanguage: en\n\n00:01.000 --> 00:02.000\nHello.';
    const { provider } = setup(listed(resource()), new Response(body));
    expect(await acquire(provider, { requestedLanguage: 'fr-CA' })).toEqual({ status: 'ambiguous' });
  });

  const rateLimited = (retryAfter: string) => Response.json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    { status: 429, headers: { 'Retry-After': retryAfter } });

  it('honors an HTTP-date Retry-After cooldown until it expires', async () => {
    const { provider, fetcher } = setup(listed(resource()), rateLimited(new Date(30_000).toUTCString()), listed(), listed());
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
    wallClock = 29_000;
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 1000 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    wallClock = 30_000;
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(['Wed, 01 Jan 2025 00:00:00 GMT', 'Wednesday, 01-Jan-25 00:00:00 GMT', 'Wed Jan  1 00:00:00 2025'])(
    'reads the HTTP-date Retry-After %j as UTC in any local time zone', async header => {
      vi.stubEnv('TZ', 'Europe/Paris');
      wallClock = Date.parse('2024-12-31T23:59:30Z');
      const { provider } = setup(listed(resource()), rateLimited(header));
      expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
    });

  it.each([
    ['2025-01-01T00:00:00Z', 'Wednesday, 31-Dec-75 00:00:00 GMT', 0],
    ['2099-12-31T23:59:30Z', 'Friday, 01-Jan-00 00:00:00 GMT', 30_000],
  ])('resolves a two-digit Retry-After year received at %s from the full timestamp', async (receivedAt, header, retryAfterMs) => {
    wallClock = Date.parse(receivedAt);
    const { provider } = setup(listed(resource()), rateLimited(header));
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs });
  });

  it('keeps a Retry-After delay beyond the safe-integer range as a cooldown', async () => {
    const { provider, fetcher } = setup(listed(resource()), rateLimited('9999999999999'));
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: Number.MAX_SAFE_INTEGER });
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: Number.MAX_SAFE_INTEGER });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('accepts a leap second in an HTTP-date Retry-After', async () => {
    wallClock = Date.parse('2016-12-31T23:59:30Z');
    const { provider } = setup(listed(resource()), rateLimited('Sat, 31 Dec 2016 23:59:60 GMT'));
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
  });

  it.each(['-1', '1.5', 'tomorrow', 'Wed, 32 Jan 2025 00:00:00 GMT', 'Wed, 01 Jan 2025 00:00:00 UTC'])(
    'ignores the malformed Retry-After %j', async header => {
      const { provider } = setup(listed(resource()), rateLimited(header));
      expect(await acquire(provider)).toEqual({ status: 'rate_limited' });
    });

  it('never reports a negative delay when the cooldown ends during a check', async () => {
    let now = () => 0;
    const { fetcher, auth } = setup(listed(resource()), rateLimited('1'));
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => now(), timeoutMs: 1000 });
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 1000 });
    let clock = 999;
    now = () => (clock += 2) - 2;
    expect(await acquire(provider)).toEqual({ status: 'rate_limited', retryAfterMs: 1 });
  });

  it.each([[403, 'restricted', 50], [403, 'restricted', 1000], [401, 'auth_required', 1000], [429, 'rate_limited', 1000],
    [503, 'transient', 1000]] as const)('classifies a %i as %s from headers when its body stalls past a %i ms deadline', async (
    http, status, timeoutMs) => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: http, headers: { 'Retry-After': '60' } });
    const { fetcher, auth } = setup(response, listed());
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => 0, timeoutMs });
    const pending = acquire(provider);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    const outcome = { status, retryAfterMs: 60_000 };
    expect(await pending).toEqual(outcome);
    expect(await acquire(provider)).toEqual(outcome);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(auth.expired).toHaveBeenCalledTimes(http === 401 ? 1 : 0);
  });

  it.each([[false, 'unavailable'], [true, 'ambiguous']] as const)(
    'classifies a 404 with a stalled body from its headers (download %s)', async (download, status) => {
      // Frozen timers keep the acquisition deadline from firing, so waiting on the body would hang the test.
      vi.useFakeTimers();
      const cancel = vi.fn();
      const missing = new Response(new ReadableStream({ cancel }), { status: 404 });
      const { provider } = setup(...(download ? [listed(resource()), missing] : [missing]));
      expect(await acquire(provider)).toEqual({ status });
      expect(cancel).toHaveBeenCalledOnce();
    });

  it.each(['0', 'Wed, 01 Jan 2025 00:00:00 GMT'])('keeps the zero or elapsed Retry-After %j on a 403 whose body stalls', async header => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:01Z'));
    const response = new Response(new ReadableStream(), { status: 403, headers: { 'Retry-After': header } });
    const { fetcher, auth } = setup(response);
    const provider = new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now: () => Date.now(), timeoutMs: 1000 });
    const pending = acquire(provider);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ status: 'restricted', retryAfterMs: 0 });
  });

  it.each([[400, 'timeout'], [409, 'timeout'], [400, 'cancelled'], [409, 'cancelled'], [403, 'cancelled']] as const)(
    'classifies a %i whose error body stalls until %s from its status line with its Retry-After', async (http, interruption) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      const response = new Response(new ReadableStream({ cancel }), { status: http, headers: { 'Retry-After': '60' } });
      const { provider, fetcher } = setup(response);
      const controller = new AbortController();
      const pending = provider.acquire(target, {}, controller.signal);
      // A cancellation arrives after the response headers and before the acquisition deadline.
      await vi.advanceTimersByTimeAsync(interruption === 'timeout' ? 1000 : 10);
      controller.abort();
      const outcome = { status: http === 403 ? 'restricted' : 'malformed', retryAfterMs: 60_000 };
      expect(await pending).toEqual(interruption === 'timeout' ? outcome : { status: 'cancelled' });
      expect(await acquire(provider)).toEqual(outcome);
      expect(fetcher).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    });

  it('replays a 401 Retry-After after eviction and keeps a fresh operator grant during the cooldown', async () => {
    const getAuthToken = vi.fn().mockResolvedValue(granted);
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const authorization = await grantedAuth(getAuthToken, removeCachedAuthToken);
    const { fetcher } = setup(Response.json({}, { status: 401, headers: { 'Retry-After': '60' } }), listed());
    const provider = providerFor(fetcher, authorization);
    expect(await acquire(provider)).toEqual({ status: 'auth_required', retryAfterMs: 60_000 });
    expect(removeCachedAuthToken).toHaveBeenCalledOnce();
    expect(authorization.authorized).toBe(false);
    const lookups = getAuthToken.mock.calls.length;
    wallClock = 30_000;
    expect(await acquire(provider)).toEqual({ status: 'auth_required', retryAfterMs: 30_000 });
    expect(getAuthToken).toHaveBeenCalledTimes(lookups);
    expect(await authorization.authorize()).toBe('authorized');
    wallClock = 59_000;
    expect(await acquire(provider)).toEqual({ status: 'auth_required', retryAfterMs: 1000 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(removeCachedAuthToken).toHaveBeenCalledOnce();
    wallClock = 60_000;
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('evicts a token rejected by a 401 that arrives as the acquisition is cancelled', async () => {
    const getAuthToken = vi.fn().mockResolvedValue(granted);
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    const authorization = await grantedAuth(getAuthToken, removeCachedAuthToken);
    const controller = new AbortController();
    const responses = [Response.json({}, { status: 401, headers: { 'Retry-After': '60' } }), listed()];
    const fetcher = vi.fn<typeof fetch>(async () => {
      controller.abort();
      return responses.shift() ?? Promise.reject(new Error(privateDetail));
    });
    const provider = providerFor(fetcher, authorization);
    expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
    await vi.waitFor(() => expect(removeCachedAuthToken).toHaveBeenCalledExactlyOnceWith({ token }));
    wallClock = 60_000;
    expect(await acquire(provider)).toEqual({ status: 'auth_required' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(removeCachedAuthToken).toHaveBeenCalledOnce();
  });

  it.each([[429, target, 'rate_limited', 'rate_limited'], [404, other, 'unavailable', 'transient']] as const)(
    'blocks a request whose token lookup outlasted a %i cooldown recorded by another acquisition', async (http, waitingVideo, status, waitingStatus) => {
    const { provider, fetcher, auth } = setup(new Response(null, { status: http, headers: { 'Retry-After': '60' } }));
    let release!: (value: string) => void;
    auth.currentToken.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const waiting = provider.acquire(waitingVideo, {}, signal);
    await vi.waitFor(() => expect(auth.currentToken).toHaveBeenCalledOnce());
    expect(await acquire(provider)).toEqual({ status, retryAfterMs: 60_000 });
    release(token);
    expect(await waiting).toEqual({ status: waitingStatus, retryAfterMs: 60_000 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(auth.expired).not.toHaveBeenCalled();
  });

  it.each([
    ['a partial status', (body: ReadableStream) => new Response(body, { status: 206 }), 'incomplete'],
    ['a Content-Range header', (body: ReadableStream) => new Response(body, { headers: { 'Content-Range': 'bytes 0-9/20' } }),
      'incomplete'],
    ['a different final URL', (body: ReadableStream) => Object.defineProperty(new Response(body), 'url',
      { value: 'https://youtube.googleapis.com/youtube/v3/captions/other?tfmt=vtt' }), 'identity_mismatch'],
  ] as const)('discards a download rejected for %s before or after timeout', async (_case, respond, status) => {
    for (const [arrival, outcome] of [[999, status], [1001, 'timeout']] as const) {
      for (const cancel of [vi.fn(), vi.fn(() => Promise.reject(new Error(privateDetail))), vi.fn(() => new Promise<void>(() => {}))]) {
        let clock = 0;
        const { fetcher, auth } = setup(listed(resource()), respond(new ReadableStream({ cancel })));
        const timed: typeof fetch = (...args) => { if (fetcher.mock.calls.length === 1) clock = arrival; return fetcher(...args); };
        const provider = providerFor(timed, auth, () => clock);
        expect(await acquire(provider)).toEqual({ status: outcome });
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      }
    }
  });

  it.each([200, 404, 429])('cancels the unread body of a %i download response received as the acquisition is cancelled', async http => {
    const cancel = vi.fn();
    const controller = new AbortController();
    const responses = [listed(resource()), new Response(new ReadableStream({ cancel }), { status: http })];
    const { provider, fetcher } = setup();
    fetcher.mockImplementation(async () => {
      const next = responses.shift() ?? Promise.reject(new Error(privateDetail));
      if (!responses.length) controller.abort();
      return next;
    });
    expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reports auth_required even when token cache eviction never settles', async () => {
    vi.useFakeTimers();
    const { provider, auth } = setup(Response.json({}, { status: 401 }));
    auth.expired.mockImplementation(() => new Promise<void>(() => {}));
    const pending = acquire(provider);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await pending).toEqual({ status: 'auth_required' });
    expect(auth.expired).toHaveBeenCalledWith(token);
  });

  it('reports quota exhaustion without inventing a retry delay', async () => {
    const response = Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 });
    const { provider, fetcher } = setup(response, listed());
    expect(await acquire(provider)).toEqual({ status: 'quota_exhausted' });
    expect(await acquire(provider)).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('preserves a refusal or rate limit when its error body cannot be read', async () => {
    for (const [http, outcome] of [[403, { status: 'restricted', retryAfterMs: 2000 }],
      [429, { status: 'rate_limited', retryAfterMs: 2000 }]] as const) {
      const response = new Response(null, { status: http, headers: { 'Retry-After': '2' } });
      vi.spyOn(response, 'json').mockRejectedValue(new Error(privateDetail));
      const { provider } = setup(response);
      expect(await acquire(provider)).toEqual(outcome);
    }
  });

  it('binds the default fetch to the browser global', async () => {
    const native = vi.spyOn(globalThis, 'fetch').mockImplementation(function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(listed());
    });
    try {
      const { auth } = setup();
      expect(await acquire(new YoutubeCaptionProvider({ authorization: auth }))).toEqual({ status: 'no_captions' });
    } finally { native.mockRestore(); }
  });

  it('requires authorization and stops before transport', async () => {
    const { provider, auth, fetcher } = setup();
    auth.currentToken.mockResolvedValue(null);
    expect(await acquire(provider)).toEqual({ status: 'auth_required' });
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
    expect(await acquire(provider)).toEqual({ status });
  });

  it.each([
    ['a NEL-only voice name', '<v \u0085>Paroles'],
    ['a NEL-only voice body', '<v Alice>\u0085'],
    ['a NEL-only closed voice body', '<v Alice>\u0085</v>'],
  ])('rejects a download with %s', async (_case, payload) => {
    const { provider } = setup(listed(resource()), new Response('WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload));
    expect(await acquire(provider)).toEqual({ status: 'ambiguous' });
  });

  it.each([' ', '\t', '&nbsp;', '&#32;', '\u0085'])('ignores whitespace %j before a downloaded closed voice span', async leading => {
    const { provider } = setup(listed(resource()), new Response('WEBVTT\n\n00:01.000 --> 00:02.000\n' + leading + '<v Alice>Paroles</v>'));
    expect(await acquire(provider)).toMatchObject({ status: 'success', track: { cues: [{ text: 'Alice: Paroles' }] } });
  });

  it.each(['Bob <v Alice>Paroles</v>', '&amp;nbsp;<v Alice>Paroles</v>'])('rejects meaningful text before a downloaded voice span in %j', async payload => {
    const { provider } = setup(listed(resource()), new Response('WEBVTT\n\n00:01.000 --> 00:02.000\n' + payload));
    expect(await acquire(provider)).toEqual({ status: 'ambiguous' });
  });

  it('trims NEL around a downloaded voice name and after its closed span', async () => {
    const { provider } = setup(listed(resource()), new Response('WEBVTT\n\n00:01.000 --> 00:02.000\n<v Alice\u0085>Paroles</v>\u0085 \t'));
    expect(await acquire(provider)).toMatchObject({ status: 'success', track: { cues: [{ text: 'Alice: Paroles' }] } });
  });

  it.each([['timeout', 'listing'], ['cancelled', 'listing'], ['timeout', 'download'], ['cancelled', 'download']] as const)(
    'enforces %s during a 200 %s body read and immediately honors Retry-After', async (status, stage) => {
      vi.useFakeTimers();
      let reading!: (stream: ReadableStreamDefaultController<Uint8Array>) => void;
      const started = new Promise<ReadableStreamDefaultController<Uint8Array>>(resolve => { reading = resolve; });
      const body = new ReadableStream<Uint8Array>({ pull: reading }, { highWaterMark: 0 });
      const stalled = new Response(body, { headers: { 'Retry-After': '60' } });
      const replies = stage === 'download' ? [list(), stalled] : [stalled];
      const { provider, fetcher, auth } = setup(...replies, listed());
      const controller = new AbortController();
      const pending = provider.acquire(target, {}, controller.signal);
      const stream = await started;
      const elapsed = status === 'timeout' ? 1000 : 10;
      wallClock += elapsed;
      vi.advanceTimersByTime(elapsed);
      if (status === 'cancelled') controller.abort(privateDetail);
      expect(await pending).toEqual({ status });
      expect(fetcher.mock.calls.at(-1)![1]?.signal?.aborted).toBe(true);
      // The aborted read rejects only after the caller has retried.
      const retry = await acquire(provider);
      stream.error(new Error(privateDetail));
      expect(retry).toEqual({ status: 'transient', retryAfterMs: 60_000 - elapsed });
      expect(auth.currentToken).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledTimes(replies.length);
    });

  it.each([
    ['listing', 'as the response arrives'], ['download', 'as the response arrives'],
    ['listing', 'at the checkpoint after the body read'], ['download', 'at the checkpoint after the body read'],
  ] as const)(
    'honors Retry-After of a 200 %s cancelled %s', async (stage, timing) => {
      const controller = new AbortController();
      const response = stage === 'listing' ? list() : late(cueFile);
      const { fetcher, auth } = setup(listed());
      if (stage === 'download') fetcher.mockResolvedValueOnce(list());
      const onReceipt = timing === 'as the response arrives';
      fetcher.mockImplementationOnce(async () => {
        if (onReceipt) controller.abort(privateDetail);
        return response;
      });
      const provider = providerFor(fetcher, auth, () => {
        if (!onReceipt && response.bodyUsed) controller.abort(privateDetail);
        return 0;
      });
      expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
      expect(await acquire(provider)).toEqual({ status: 'transient', retryAfterMs: onReceipt ? 60_000 : 50_000 });
      expect(auth.currentToken).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledTimes(stage === 'download' ? 2 : 1);
    });

  it('blocks further requests when cancelled during fetch', async () => {
    const { provider, fetcher } = setup();
    const controller = new AbortController();
    fetcher.mockImplementation(async () => { controller.abort(); return listed(resource()); });
    expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('bounds downloaded offsets by a known duration and applies no bound to an unknown one', async () => {
    const short = video('SYNTH000001');
    expect(short.metadata?.durationMs).toBe(5_250);
    expect(await setup(listed(resource()), vtt()).provider.acquire(short, {}, signal)).toEqual({ status: 'malformed' });
    const within = 'WEBVTT\n\n00:05.000 --> 00:05.250\nFin.';
    expect(await setup(listed(resource()), new Response(within)).provider.acquire(short, {}, signal)).toMatchObject({
      status: 'success', track: { cues: [{ startMs: 5000, endMs: 5250, text: 'Fin.' }] } });
    const beyond = 'WEBVTT\n\n00:05.000 --> 00:05.251\nFin.';
    expect(await setup(listed(resource()), new Response(beyond)).provider.acquire(short, {}, signal)).toEqual({ status: 'malformed' });
    for (const unknown of [{ videoId: short.videoId }, { ...short, metadata: { ...short.metadata!, durationMs: null } }]) {
      expect(await setup(listed(resource()), vtt()).provider.acquire(unknown, {}, signal)).toMatchObject({
        status: 'success', track: { cues: [{ startMs: 3723456, endMs: 3725001 }] } });
    }
  });

  it('bounds a download by the duration known when the acquisition started', async () => {
    const changing = video('SYNTH000001', { metadata: { ...target.metadata!, durationMs: 1000 } });
    const pending = setup(listed(resource()), new Response('WEBVTT\n\n00:00.500 --> 00:01.500\nFin.')).provider.acquire(changing, {}, signal);
    Object.assign(changing, { videoId: 'SYNTH000002', metadata: { ...changing.metadata!, durationMs: 3000 } });
    expect(await pending).toEqual({ status: 'malformed' });
  });

  describe('monotonic acquisition deadline', () => {
    const largeDownload = 'WEBVTT\n\n' + Array.from({ length: 2500 }, (_, index) =>
      '00:00:0' + Math.floor(index / 1000) + '.' + String(index % 1000).padStart(3, '0') + ' --> 00:00:09.000\nCue ' + index)
      .join('\n\n');
    const auth = { currentToken: async () => token, isCurrent: () => true, expired: async () => {} };
    // Only the injected clock should expire.
    const provider = (fetcher: typeof fetch, clock: () => number, now: () => number = () => 0) =>
      new YoutubeCaptionProvider({ fetch: fetcher, authorization: auth, now, monotonic: clock, timeoutMs: 60_000 });

    it('ignores wall-clock jumps', async () => {
      let wall = 0;
      const fetcher = vi.fn<typeof fetch>(async (): Promise<Response> => {
        wall += 3_600_000;
        return fetcher.mock.calls.length === 1 ? listed(resource()) : vtt();
      });
      expect(await acquire(provider(fetcher, () => 0, () => wall))).toMatchObject({ status: 'success' });
    });

    it('sends no download once the deadline passes while the list is handled', async () => {
      let clock = 0;
      const fetcher = vi.fn<typeof fetch>(async () => { clock = 60_000; return listed(resource()); });
      expect(await acquire(provider(fetcher, () => clock))).toEqual({ status: 'timeout' });
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it('stops a large download whose deadline passes while it is processed', async () => {
      let clock = 0;
      const fetcher = vi.fn<typeof fetch>(async () => {
        if (fetcher.mock.calls.length === 1) return listed(resource());
        // The timer can fire only between batches.
        setTimeout(() => { clock = 60_000; }, 0);
        return new Response(largeDownload);
      });
      expect(await acquire(provider(fetcher, () => clock))).toEqual({ status: 'timeout' });
      expect(await acquire(setup(listed(resource()), new Response(largeDownload)).provider))
        .toMatchObject({ status: 'success', track: { cues: { length: 2500 } } });
    });

    it('withholds success when the deadline passes after the track is built', async () => {
      let clock = 0;
      let downloaded = false;
      const fetcher = vi.fn<typeof fetch>(async () => {
        if (fetcher.mock.calls.length === 1) return listed(resource());
        downloaded = true;
        return vtt();
      });
      // Reading extractedAt expires the deadline.
      const now = () => { if (downloaded) clock = 60_000; return 0; };
      expect(await acquire(provider(fetcher, () => clock, now))).toEqual({ status: 'timeout' });
    });

    describe('with a 1000 ms deadline', () => {
      const invalidUtf8 = () => new Response(new Uint8Array([0xff]));
      const shortDeadline = (fetcher: typeof fetch, clock: () => number, authorization: CaptionAuthorization = auth) =>
        providerFor(fetcher, authorization, clock);
      const sequence = (responses: Response[], onLast = () => {}) => vi.fn<typeof fetch>(async () => {
        if (responses.length === 1) onLast();
        return responses.shift()!;
      });
      const failures: [string, string, () => Response[]][] = [
        ['an unparsable caption list', 'malformed', () => [new Response('{')]],
        ['a caption list that is not UTF-8', 'malformed', () => [invalidUtf8()]],
        ['a typed malformed caption list', 'malformed', () => [listed({ kind: 'youtube#caption', id: 'x' })]],
        ['a download that is not UTF-8', 'malformed', () => [listed(resource()), invalidUtf8()]],
        ['an ambiguous download', 'ambiguous', () => [listed(resource()),
          new Response('WEBVTT\n\n00:01.000 --> 00:02.000 align:startBonjour\nla suite')]],
        ['a download with only a note', 'incomplete', () => [listed(resource()), new Response('WEBVTT\n\nNOTE synthetic')]],
      ];

      it.each(failures)('classifies %s within the deadline as %s', async (_case, status, responses) => {
        expect(await acquire(shortDeadline(sequence(responses()), () => 0))).toEqual({ status });
      });

      it.each(failures)('reports timeout for %s received after the deadline instead of %s', async (_case, _status, responses) => {
        let clock = 0;
        const fetcher = sequence(responses(), () => { clock = 1001; });
        expect(await acquire(shortDeadline(fetcher, () => clock))).toEqual({ status: 'timeout' });
      });

      it.each(failures)('times out while processing %s instead of reporting %s', async (_case, _status, responses) => {
        let last = false;
        let reads = 0;
        const fetcher = sequence(responses(), () => { last = true; });
        const clock = () => last && ++reads > 1 ? 1001 : 0;
        expect(await acquire(shortDeadline(fetcher, clock))).toEqual({ status: 'timeout' });
        expect(reads).toBeGreaterThan(1);
      });

      it.each([[999, 'transient'], [1000, 'timeout']] as const)('sanitizes a network failure at %i ms as %s', async (at, status) => {
        for (const download of [false, true]) for (const body of [false, true]) {
          let clock = 0;
          const fetcher = vi.fn<typeof fetch>(async () => {
            if (download && fetcher.mock.calls.length === 1) return listed(resource());
            const fail = () => { clock = at; return new Error(privateDetail); };
            if (!body) throw fail();
            return new Response(new ReadableStream({ pull: stream => stream.error(fail()) }, { highWaterMark: 0 }));
          });
          expect(await acquire(shortDeadline(fetcher, () => clock))).toEqual({ status });
          expect(fetcher).toHaveBeenCalledTimes(download ? 2 : 1);
        }
      });

      it.each([999, 1000])('classifies a silent lookup settling at %i ms of a 1000 ms deadline', async at => {
        for (const [lookup, status, kept] of [[granted, 'success', true], [{}, 'auth_required', false],
          [new Error('OAuth2 request failed: Connection failed (-106).'), 'transient', true]] as const) {
          let clock = 0;
          const authorization = await grantedAuth(vi.fn().mockResolvedValueOnce(granted)
            .mockImplementationOnce(async () => { clock = at; if (lookup instanceof Error) throw lookup; return lookup; }));
          const fetcher = sequence([listed(resource()), vtt()]);
          const expected = at < 1000 ? status : 'timeout';
          expect(await acquire(shortDeadline(fetcher, () => clock, authorization))).toMatchObject({ status: expected });
          expect(fetcher).toHaveBeenCalledTimes(expected === 'success' ? 2 : 0);
          expect(authorization.authorized).toBe(kept);
        }
      });

      it.each([
        ['a refused list request', () => [Response.json({ error: { errors: [{ reason: 'badRequest' }] } }, { status: 400 })],
          { status: 'malformed' }],
        ['a missing download', () => [listed(resource()), new Response(null, { status: 404 })], { status: 'ambiguous' }],
        ['a rate-limited download', () => [listed(resource()), new Response(null, { status: 429, headers: { 'Retry-After': '30' } })],
          { status: 'rate_limited', retryAfterMs: 30_000 }],
      ])('keeps the HTTP classification of %s received after the deadline', async (_case, responses, outcome) => {
        let clock = 0;
        const fetcher = sequence(responses(), () => { clock = 1001; });
        expect(await acquire(shortDeadline(fetcher, () => clock))).toEqual(outcome);
      });

      it('keeps Retry-After for a timed-out 206 download', async () => {
        let clock = 0;
        const fetcher = sequence([listed(resource()), new Response(cueFile, { status: 206, headers: { 'Retry-After': '60' } })],
          () => { clock = 1001; });
        const provider = shortDeadline(fetcher, () => clock);
        expect(await acquire(provider)).toEqual({ status: 'timeout' });
        expect(await acquire(provider)).toEqual({ status: 'incomplete', retryAfterMs: 60_000 });
        expect(fetcher).toHaveBeenCalledTimes(2);
      });

      it('ignores a malformed listing after cancellation', async () => {
        const controller = new AbortController();
        const fetcher = vi.fn<typeof fetch>(async () => { controller.abort(privateDetail); return new Response('{'); });
        expect(await shortDeadline(fetcher, () => 0).acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
      });

      it.each([
        ['a syncing track', [resource('id', { status: 'syncing' })], {}, 1, 'incomplete'],
        ['an ineligible track', [resource('id', { isDraft: true })], {}, 2, 'incomplete'],
        ['an empty list', [], {}, 1, 'no_captions'],
        ['an ineligible track in another language', [resource('id', { isDraft: true })], { requestedLanguage: 'de' }, 2, 'language_unavailable'],
        ['an invalid preference', [resource()], { preferredLanguages: ['x y'] }, 1, 'malformed'],
        ['a serving track', [resource()], {}, 1, 'success'],
      ] as const)('times out during selection of %s', async (_case, items, policy, pass, status) => {
        expect(await acquire(shortDeadline(sequence([listed(...items), vtt()]), () => 0), policy)).toMatchObject({ status });
        const select = vi.mocked(selectCaptionTrack);
        const selectOriginal = select.getMockImplementation()!;
        let clock = 0;
        select.mockClear().mockImplementation((...args) => {
          if (select.mock.calls.length === pass) clock = 1001;
          return selectOriginal(...args);
        });
        const response = listed(...items);
        response.headers.set('Retry-After', '60');
        const fetcher = sequence([response, listed()]);
        const timed = shortDeadline(fetcher, () => clock);
        expect(await acquire(timed, policy)).toEqual({ status: 'timeout' });
        expect([select.mock.calls.length, fetcher.mock.calls.length]).toEqual([pass, 1]);
        // The interrupted response keeps its delay, so no second listing is sent.
        expect(await acquire(timed)).toEqual({ status: 'transient', retryAfterMs: 60_000 });
        expect(fetcher).toHaveBeenCalledOnce();
      });
    });

    it('stops a large download cancelled while it is processed', async () => {
      const controller = new AbortController();
      const fetcher = vi.fn<typeof fetch>(async () => {
        if (fetcher.mock.calls.length === 1) return listed(resource());
        setTimeout(() => controller.abort(privateDetail), 0);
        return new Response(largeDownload);
      });
      expect(await provider(fetcher, () => 0).acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
    });

    it('honors Retry-After of a 200 download cancelled while its cues are processed', async () => {
      const controller = new AbortController();
      let now = 0;
      const fetcher = vi.fn<typeof fetch>(async () => {
        if (fetcher.mock.calls.length === 1) return listed(resource());
        setTimeout(() => controller.abort(privateDetail), 0);
        return new Response(largeDownload, { headers: { 'Retry-After': '60' } });
      });
      const timed = provider(fetcher, () => 0, () => now);
      expect(await timed.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
      now = 10_000;
      expect(await acquire(timed)).toEqual({ status: 'transient', retryAfterMs: 50_000 });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });

  it.each([[429, 'rate_limited'], [404, 'unavailable'], [400, 'malformed'], [206, 'incomplete']] as const)(
    'keeps a received %i Retry-After cooldown when cancelled before the response is handled', async (http, status) => {
      const { provider, fetcher, auth } = setup(listed());
      const controller = new AbortController();
      fetcher.mockImplementationOnce(async () => {
        controller.abort();
        return Response.json({ error: { errors: [{ reason: 'couldNotConvert' }] } }, { status: http, headers: { 'Retry-After': '60' } });
      });
      expect(await provider.acquire(target, {}, controller.signal)).toEqual({ status: 'cancelled' });
      // The unread body cannot refine the status.
      expect(await acquire(provider)).toEqual({ status, retryAfterMs: 60_000 });
      expect(auth.currentToken).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledOnce();
    });
});

class FakeElement {
  value = '';
  disabled = false;
  textContent = '';
  files: unknown[] = [];
  private readonly listeners: (() => unknown)[] = [];
  addEventListener(_type: string, listener: () => unknown) { this.listeners.push(listener); }
  async click() { await Promise.all(this.listeners.map(listener => listener())); }
}

describe('caption acquisition page', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('keeps a fresh grant usable after a replayed 401 cooldown and resumes once it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const elements = Object.fromEntries(['#video', '#file', '#result', '#download', '#authorize', '#import']
      .map(selector => [selector, new FakeElement()]));
    const [video, output, download, authorize] = ['#video', '#result', '#download', '#authorize'].map(selector => elements[selector]);
    vi.stubGlobal('document', { querySelector: (selector: string) => elements[selector] });
    const getAuthToken = vi.fn(async (): Promise<chrome.identity.GetAuthTokenResult> => (granted));
    vi.stubGlobal('chrome', { identity: {
      getAuthToken,
      removeCachedAuthToken: vi.fn(async () => {}),
    } });
    const responses = [new Response(null, { status: 401, headers: { 'Retry-After': '60' } }),
      Response.json({ kind: 'youtube#captionListResponse', items: [] })];
    const fetcher = vi.fn(async () => responses.shift() ?? Promise.reject(new Error('unexpected request')));
    vi.stubGlobal('fetch', fetcher);
    await import('../../src/dashboard/captions');
    const acquire = async () => {
      void download.click();
      await vi.waitFor(() => expect(video.disabled).toBe(false));
      return JSON.parse(output.textContent) as unknown;
    };
    video.value = 'SYNTH000001';

    await authorize.click();
    expect(download.disabled).toBe(false);
    expect(await acquire()).toEqual({ status: 'auth_required', retryAfterMs: 60_000 });
    expect(download.disabled).toBe(true);

    await authorize.click();
    expect(download.disabled).toBe(false);
    // The provider's own lookup resolves; any further lookup by the page would never settle.
    getAuthToken.mockResolvedValueOnce(granted).mockImplementation(() => new Promise(() => {}));
    vi.setSystemTime(30_000);
    expect(await acquire()).toEqual({ status: 'auth_required', retryAfterMs: 30_000 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(download.disabled).toBe(false);
    expect(authorize.disabled).toBe(false);
    getAuthToken.mockImplementation(async () => (granted));

    vi.setSystemTime(60_000);
    expect(await acquire()).toEqual({ status: 'no_captions' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
