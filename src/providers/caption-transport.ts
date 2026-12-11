import { isRecord } from '../domain/validation';
import type { CaptionFailure } from './caption-contract';

export class CaptionRequestError extends Error {
  constructor(readonly outcome: CaptionFailure) { super(outcome.status); }
}

function classify(status: number, body: unknown, download: boolean): CaptionFailure['status'] {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const reasons = new Set([error.errors, error.details].flatMap(list => Array.isArray(list)
    ? list.filter(isRecord).map(item => item.reason) : []));
  if (status === 401) return 'auth_required';
  if (['quotaExceeded', 'dailyLimitExceeded', 'QUOTA_EXCEEDED'].some(reason => reasons.has(reason))) return 'quota_exhausted';
  if (['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'].some(reason => reasons.has(reason))) return 'rate_limited';
  if (status === 403) return 'restricted';
  if (status === 404) return download ? 'ambiguous' : 'unavailable';
  if (reasons.has('couldNotConvert')) return 'incomplete';
  if (status >= 500 || status === 408) return 'transient';
  return 'malformed';
}

async function forbiddenBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const body = response.body.pipeThrough(new TransformStream(), {
      signal: AbortSignal.any([signal, controller.signal]),
    });
    return await new Response(body).json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export class CaptionTransport {
  private cooldown?: { until: number; status: CaptionFailure['status'] };

  constructor(private readonly fetcher: typeof fetch, private readonly now: () => number) {}

  async read(videoOrTrackId: string, download: boolean, token: string, signal: AbortSignal,
    onForbidden: (fallback: () => CaptionFailure) => void): Promise<string> {
    signal.throwIfAborted();
    if (this.cooldown && this.cooldown.until > this.now()) {
      throw new CaptionRequestError({ status: this.cooldown.status, retryAfterMs: this.cooldown.until - this.now() });
    }
    const url = new URL('https://youtube.googleapis.com/youtube/v3/captions');
    if (download) {
      url.pathname += '/' + encodeURIComponent(videoOrTrackId);
      url.searchParams.set('tfmt', 'vtt');
    } else {
      url.searchParams.set('videoId', videoOrTrackId);
      url.searchParams.set('part', 'snippet');
    }
    let response: Response;
    try {
      response = await this.fetcher(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', headers: { Authorization: 'Bearer ' + token } });
    } catch {
      throw new CaptionRequestError({ status: 'transient' });
    }
    signal.throwIfAborted();
    if (!response.ok) {
      const header = response.headers.get('Retry-After');
      const receivedAt = this.now();
      const until = header && /^\d+$/.test(header) ? receivedAt + Number(header) * 1000 : Date.parse(header ?? '');
      // Validate Retry-After when the headers arrive, so waiting for an error body cannot discard it.
      const validUntil = Number.isSafeInteger(until) && until >= receivedAt;
      const failure = (status: CaptionFailure['status']): CaptionFailure => {
        if (validUntil && ['restricted', 'quota_exhausted', 'rate_limited', 'transient'].includes(status)) {
          if (until >= (this.cooldown?.until ?? 0)) this.cooldown = { until, status };
          return { status, retryAfterMs: Math.max(0, until - this.now()) };
        }
        return { status };
      };
      let status: CaptionFailure['status'];
      // These statuses classify from headers alone, so a stalled error body cannot hide them.
      const headerStatus = response.status === 401 ? 'auth_required' : response.status === 429 ? 'rate_limited'
        : response.status === 404 ? (download ? 'ambiguous' : 'unavailable')
        : response.status === 408 || response.status >= 500 ? 'transient' : null;
      if (headerStatus) {
        status = headerStatus;
        void response.body?.cancel().catch(() => {});
      } else if (response.status === 403) {
        // The acquisition deadline may expire before the body classification budget.
        onForbidden(() => failure('restricted'));
        const body = await forbiddenBody(response, signal);
        signal.throwIfAborted();
        status = classify(response.status, body, download);
      } else {
        let body: unknown;
        try { body = await response.json(); } catch { /* Status still classifies non-JSON failures. */ }
        signal.throwIfAborted();
        status = classify(response.status, body, download);
      }
      throw new CaptionRequestError(failure(status));
    }
    if (response.status !== 200 || response.headers.has('Content-Range')) throw new CaptionRequestError({ status: 'incomplete' });
    if (response.url && response.url !== url.href) throw new CaptionRequestError({ status: 'identity_mismatch' });
    let bytes: ArrayBuffer;
    try { bytes = await response.arrayBuffer(); } catch { throw new CaptionRequestError({ status: 'transient' }); }
    signal.throwIfAborted();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
}
