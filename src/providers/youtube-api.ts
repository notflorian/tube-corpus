import { isRecord } from '../domain/validation';
import { CatalogError, checkCancellation, type CatalogErrorCode } from './catalog-error';

type Resource = 'channels' | 'playlistItems' | 'videos';

export interface YoutubeApiOptions {
  apiKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const notFound: Record<Resource, CatalogErrorCode> = {
  channels: 'channel_not_found',
  playlistItems: 'playlist_not_found',
  videos: 'video_not_found',
};

function responseCode(resource: Resource, status: number, body: unknown): CatalogErrorCode {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const legacy = Array.isArray(error.errors) ? error.errors : [];
  const details = Array.isArray(error.details) ? error.details : [];
  const reasons = new Set([...legacy, ...details].filter(isRecord).map((value) => value.reason));
  if (resource === 'playlistItems' && reasons.has('invalidPageToken')) return 'invalid_page_token';
  if (['quotaExceeded', 'dailyLimitExceeded', 'dailyLimitExceededUnreg', 'QUOTA_EXCEEDED'].some((reason) => reasons.has(reason))) return 'quota_exceeded';
  if (status === 429 || ['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'].some((reason) => reasons.has(reason))) return 'rate_limited';
  if (['channelNotFound', 'videoNotFound', 'playlistNotFound'].some((reason) => reasons.has(reason))) return notFound[resource];
  if (status === 401 || status === 403 || reasons.has('keyInvalid') || reasons.has('API_KEY_INVALID') || reasons.has('accessNotConfigured')) return 'authorization';
  if (status === 404) return notFound[resource];
  if (status >= 500) return 'network';
  return 'api_request';
}

function retryTime(value: string | null, now: number): number | null {
  if (value === null) return null;
  const time = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isSafeInteger(time) && time >= now && time <= 8.64e15 ? time : null;
}

export class YoutubeApi {
  readonly #apiKey: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private retryAfter: CatalogError | null = null;

  constructor({ apiKey, fetch: fetcher = globalThis.fetch.bind(globalThis), now = Date.now, timeoutMs = 15_000 }: YoutubeApiOptions) {
    if (typeof apiKey !== 'string' || !apiKey || /[^\x21-\x7e]/.test(apiKey)
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new CatalogError('invalid_configuration');
    }
    this.#apiKey = apiKey;
    this.fetcher = fetcher;
    this.now = now;
    this.timeoutMs = timeoutMs;
  }

  async list(resource: Resource, params: Record<string, string>, signal?: AbortSignal): Promise<{ items: unknown[]; nextPageToken: unknown }> {
    if (typeof resource !== 'string' || !Object.hasOwn(notFound, resource)) throw new CatalogError('invalid_input');
    checkCancellation(signal);
    if (this.retryAfter?.retryAt != null && this.retryAfter.retryAt > this.now()) throw this.retryAfter;
    const controller = new AbortController();
    const url = new URL(resource, 'https://www.googleapis.com/youtube/v3/');
    url.search = new URLSearchParams(params).toString();

    let headerError: CatalogError | undefined;
    let stop: (error: CatalogError) => void = () => undefined;
    const interrupted = new Promise<never>((_, reject) => {
      stop = (error) => {
        reject(headerError ?? error);
        controller.abort();
      };
    });
    const cancel = () => stop(new CatalogError('cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => stop(new CatalogError('timeout')), this.timeoutMs);
    try {
      const request = this.request(resource, url, controller.signal, error => { headerError = error; });
      return await Promise.race([request, interrupted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  private async request(resource: Resource, url: URL, signal: AbortSignal, onHeaders: (error: CatalogError) => void):
    Promise<{ items: unknown[]; nextPageToken: unknown }> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: { 'x-goog-api-key': this.#apiKey },
        signal,
      });
    } catch {
      throw new CatalogError('network');
    }

    const retryAt = retryTime(response.headers.get('Retry-After'), this.now());
    const classify = (body?: unknown) => {
      const code = responseCode(resource, response.status, body);
      const error = new CatalogError(code, retryAt);
      if (!signal.aborted && retryAt !== null && (code === 'network' || code === 'rate_limited' || code === 'quota_exceeded')) {
        if (retryAt >= (this.retryAfter?.retryAt ?? 0)) this.retryAfter = error;
      }
      return error;
    };
    if (!response.ok) onHeaders(classify());
    let body: unknown;
    try {
      body = !response.ok && response.body
        ? await new Response(response.body.pipeThrough(new TransformStream(), { signal })).json()
        : await response.json();
    } catch {
      if (response.ok) throw new CatalogError('malformed_response');
    }
    if (!response.ok) throw classify(body);
    if (!isRecord(body) || !Array.isArray(body.items) || body.error !== undefined) {
      throw new CatalogError('malformed_response');
    }
    const kind = { channels: 'channel', playlistItems: 'playlistItem', videos: 'video' }[resource];
    if (body.kind !== undefined && body.kind !== `youtube#${kind}ListResponse`) throw new CatalogError('malformed_response');
    return { items: body.items, nextPageToken: body.nextPageToken };
  }
}
