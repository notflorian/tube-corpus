import { isRecord } from '../domain/validation';
import type { CaptionFailure } from './caption-contract';

export class CaptionRequestError extends Error {
  /** Deferred errors are raised without sending a request, such as a replayed cooldown, so they carry no token rejection. */
  constructor(readonly outcome: CaptionFailure, readonly deferred = false) { super(outcome.status); }
}

function classify(status: number, body: unknown, download: boolean): CaptionFailure['status'] {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const reasons = new Set([error.errors, error.details].flatMap(list => Array.isArray(list)
    ? list.filter(isRecord).map(item => item.reason) : []));
  // ACCESS_TOKEN_SCOPE_INSUFFICIENT names a missing OAuth scope; insufficientPermissions only names the user's rights.
  if (status === 401 || (status === 403 && reasons.has('ACCESS_TOKEN_SCOPE_INSUFFICIENT'))) return 'auth_required';
  if (['quotaExceeded', 'dailyLimitExceeded', 'QUOTA_EXCEEDED'].some(reason => reasons.has(reason))) return 'quota_exhausted';
  if (status === 429
    || ['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'].some(reason => reasons.has(reason))) return 'rate_limited';
  if (status === 403) return 'restricted';
  if (status === 404) return download ? 'ambiguous' : 'unavailable';
  if (reasons.has('couldNotConvert')) return 'incomplete';
  if (status >= 500 || status === 408) return 'transient';
  return 'malformed';
}

/** RFC 6750 signals a token lacking a required scope with a Bearer challenge error parameter. */
const insufficientScope = /(?:^|[\s,])error[ \t]*=[ \t]*(?:"insufficient_scope"|insufficient_scope)[ \t]*(?:,|$)/iu;

/** Reads an error body until it completes or the acquisition deadline or a cancellation aborts the signal. */
async function errorBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) return undefined;
  try {
    return await new Response(response.body.pipeThrough(new TransformStream(), { signal })).json();
  } catch {
    return undefined;
  }
}

/** Releases an unread response body without waiting for or reporting the cancellation. */
function discard(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Best effort: a failed cancellation must not change the reported outcome.
  }
}

const httpDates = [
  // IMF-fixdate, then the obsolete RFC 850 and asctime forms; all three denote UTC.
  /^[A-Z][a-z]{2}, (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/u,
  /^[A-Z][a-z]+day, (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/u,
  /^[A-Z][a-z]{2} (?<month>[A-Z][a-z]{2}) (?<day> \d|\d{2}) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/u,
];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Returns the epoch milliseconds a Retry-After header designates, or undefined when it is not well formed. */
function retryAfterUntil(header: string, receivedAt: number): number | undefined {
  if (/^\d+$/u.test(header)) {
    // An unrepresentable delay is still a valid cooldown, so it clamps to the latest safe deadline.
    return Math.min(receivedAt + Number(header) * 1000, Number.MAX_SAFE_INTEGER);
  }
  const parts = httpDates.map(pattern => pattern.exec(header)?.groups).find(Boolean);
  if (!parts) return undefined;
  const month = months.indexOf(parts.month);
  const [hours, minutes, second] = parts.time.split(':').map(Number);
  // A leap second validates as second 59; POSIX time maps it to the start of the next minute.
  const leap = second === 60 ? 1000 : 0;
  const seconds = second - leap / 1000;
  let year = Number(parts.year);
  const at = (candidate: number) => Date.UTC(candidate, month, Number(parts.day), hours, minutes, seconds);
  if (parts.year.length === 2) {
    // A two-digit year denotes the latest year with those digits whose full timestamp is at most 50 years ahead.
    const limit = new Date(receivedAt);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    const current = new Date(receivedAt).getUTCFullYear();
    year += current - (current % 100) + 100;
    while (at(year) > limit.getTime()) year -= 100;
  }
  const date = new Date(at(year));
  const exact = month >= 0 && date.getUTCFullYear() === year && date.getUTCMonth() === month
    && date.getUTCDate() === Number(parts.day) && date.getUTCHours() === hours
    && date.getUTCMinutes() === minutes && date.getUTCSeconds() === seconds;
  return exact ? date.getTime() + leap : undefined;
}

/** Outcomes that pause every acquisition rather than describe one video or a passing failure. */
const pauseStatuses: ReadonlySet<CaptionFailure['status']> = new Set(['auth_required', 'rate_limited', 'quota_exhausted']);

export type RecordFailure = (status: CaptionFailure['status']) => CaptionFailure;

interface Cooldown { until: number; status: CaptionFailure['status']; videoId: string }

export class CaptionTransport {
  /** One cooldown per error response, so a longer video outcome or transient failure cannot hide an active pause. */
  private readonly cooldowns = new Map<object, Cooldown>();

  constructor(private readonly fetcher: typeof fetch, private readonly now: () => number) {}

  get cooldownUntil(): number | undefined {
    const now = this.now();
    let latest = now;
    for (const { until } of this.cooldowns.values()) latest = Math.max(latest, until);
    return latest > now ? latest : undefined;
  }

  /**
   * Replays active cooldowns as a deferred error without sending a request, with the longest remaining delay. An active
   * pause applies to every video; otherwise a video receives its own outcome, such as unavailable, or else transient.
   */
  throwIfCoolingDown(videoId: string): void {
    const now = this.now();
    for (const [key, { until }] of this.cooldowns) if (until <= now) this.cooldowns.delete(key);
    // The stable sort puts the longest cooldown first and keeps the earliest recorded one first on a tie.
    const active = [...this.cooldowns.values()].sort((a, b) => b.until - a.until);
    if (!active.length) return;
    const replayed = active.find(({ status }) => pauseStatuses.has(status)) ?? active.find(cooldown => cooldown.videoId === videoId);
    throw new CaptionRequestError({ status: replayed?.status ?? 'transient', retryAfterMs: active[0].until - now }, true);
  }

  /** Returns the outcomes of a response, each recording and reporting the cooldown of a well-formed Retry-After. */
  private failures(response: Response, videoId: string): RecordFailure {
    // A well-formed Retry-After stays valid after its deadline passes; the remaining delay floors at zero.
    // The server's requested delay applies whatever the classified outcome, which it never changes.
    const header = response.headers.get('Retry-After');
    const until = header === null ? undefined : retryAfterUntil(header, this.now());
    // A refined classification of this response replaces its earlier one, so no stale outcome stays active.
    const key = {};
    return status => {
      if (until === undefined) return { status };
      this.cooldowns.set(key, { until, status, videoId });
      return { status, retryAfterMs: Math.max(0, until - this.now()) };
    };
  }

  /**
   * Lists the captions of a video, or downloads the given track of that video. The checkpoint reports an expired
   * deadline or a cancellation by throwing. The caller releases the abort listener when body processing finishes.
   */
  async read(videoId: string, trackId: string | null, token: string, signal: AbortSignal, checkpoint: () => void,
    onErrorBody: (fallback: () => CaptionFailure) => void) {
    signal.throwIfAborted();
    // A cooldown recorded by another acquisition after this one obtained its token still blocks the request.
    this.throwIfCoolingDown(videoId);
    const download = trackId !== null;
    const url = new URL('https://youtube.googleapis.com/youtube/v3/captions');
    if (download) {
      url.pathname += '/' + encodeURIComponent(trackId);
      url.searchParams.set('tfmt', 'vtt');
    } else {
      url.searchParams.set('videoId', videoId);
      url.searchParams.set('part', 'snippet');
    }
    let response: Response;
    try {
      response = await this.fetcher(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', headers: { Authorization: 'Bearer ' + token } });
    } catch {
      // A request or body read below that fails after the deadline reports the timeout.
      checkpoint();
      throw new CaptionRequestError({ status: 'transient' });
    }
    // Anchor the delay at receipt, but only record it if this response fails.
    const failure = this.failures(response, videoId);
    if (!response.ok) {
      const { status } = response;
      const headerStatus = status === 403 && insufficientScope.test(response.headers.get('WWW-Authenticate') ?? '')
        ? 'auth_required' : classify(status, undefined, download);
      // Keep the header outcome on interruption. Only a refusal, rate limit or unclassified error needs a body.
      const fallback = () => failure(headerStatus);
      const initial = fallback();
      if (signal.aborted || !['restricted', 'rate_limited', 'malformed'].includes(headerStatus)) {
        discard(response);
        // Even after cancellation, report a rejected token for eviction.
        if (headerStatus !== 'auth_required') signal.throwIfAborted();
        throw new CaptionRequestError(initial);
      }
      onErrorBody(fallback);
      const body = await errorBody(response, signal);
      signal.throwIfAborted();
      throw new CaptionRequestError(failure(classify(status, body, download)));
    }
    const rejected = response.status !== 200 || response.headers.has('Content-Range') ? failure('incomplete')
      : response.url && response.url !== url.href ? failure('identity_mismatch') : null;
    // Record the cooldown before the caller can retry, from header receipt through body processing.
    const onAbort = () => failure('transient');
    const release = () => signal.removeEventListener('abort', onAbort);
    if (!rejected) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      checkpoint();
      if (rejected) throw new CaptionRequestError(rejected);
    } catch (error) {
      release();
      discard(response);
      throw error;
    }
    try {
      return { bytes: await response.arrayBuffer(), failure, release };
    } catch {
      release();
      const outcome = failure('transient');
      checkpoint();
      throw new CaptionRequestError(outcome);
    }
  }
}
