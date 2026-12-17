import { isVideoId } from './identity';
import type { TranscriptSource } from './records';
import { isLanguageTag } from './language';
import { check, isRecord, isSlug } from './validation';

export type JobStatus = 'paused' | 'auth_required' | 'running' | 'finished' | 'cancelled';

export type JobItemStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'no_captions'
  | 'unavailable'
  | 'restricted'
  | 'deferred_live'
  | 'language_unavailable'
  | 'needs_review'
  | 'retryable_error'
  | 'failed';

/** Outcomes a lease owner may record without a transcript; `completed` requires a stored result. */
export type JobItemOutcomeStatus = Exclude<JobItemStatus, 'pending' | 'running' | 'completed'>;

/** A stable error code with a detail that never contains URLs, tokens or raw payloads. */
export interface OperationalError {
  code: string;
  detail: string | null;
}

export interface JobOptions {
  /** Absent on legacy jobs and standalone catalog scans, which are never auto-run. */
  provider?: TranscriptSource;
  requestedLanguage?: string;
  allowFallback?: boolean;
  limit?: number;
  refreshVideoIds?: string[];
  /** Ordered BCP 47 caption language preferences; empty means the original language. */
  preferredLanguages: string[];
  /** Acquire again videos that already have a complete transcript. */
  refreshCompleted: boolean;
}

export interface Job {
  jobId: string;
  channelId: string;
  options: JobOptions;
  status: JobStatus;
  retryAt?: number;
  discovery: {
    limited?: boolean;
    failures?: number;
    cursor: string | null;
    complete: boolean;
    /** Checkpoints saved before revisions were introduced start at revision zero. */
    revision?: number;
    /** Internal fingerprint of the most recently accepted page. */
    lastPageFingerprint?: string;
    /** Continuation cursors consumed during the current scan, excluding the current cursor. */
    previousCursors?: string[];
  };
  createdAt: string;
  updatedAt: string;
  error: OperationalError | null;
}

export interface Lease {
  owner: string;
  stepGeneration?: number;
  /** Epoch milliseconds after which the lease may be reclaimed. */
  expiresAt: number;
}

/**
 * Processing state of one video within one job, keyed by `jobId` and `videoId`.
 *
 * `generation` increases with every claim and fences stale owners, including a worker that
 * reuses the same owner identifier. `trackKey` refers to the track the last result touched.
 */
export interface JobItem {
  jobId: string;
  videoId: string;
  status: JobItemStatus;
  attempts: number;
  /** Settled transient failures since the last explicit retry, independent of claims. */
  failures?: number;
  /** Epoch milliseconds before which the item is not eligible for another claim. */
  retryAt: number | null;
  lease: Lease | null;
  generation: number;
  trackKey: string | null;
  /** Actual language when this job used an explicit language fallback. */
  fallbackLanguage?: string;
  /** Selection identity at completion, independent of later content revisions. */
  selectedTrack?: { language: string; source: TranscriptSource; complete: true };
  /** Receipt for the completed generation, if recorded by this version of the store. */
  completion?: { owner: string; resultFingerprint: string } | null;
  error: OperationalError | null;
  updatedAt: string;
}

/** Project a stale selection without changing the durable completion checkpoint. */
export function changedSelection(
  item: JobItem, reason: 'selection_changed' | 'invalid_input' | 'not_found' | 'missing_selection',
): JobItem {
  return {
    ...item, status: 'needs_review', selectedTrack: undefined, fallbackLanguage: undefined,
    error: { code: reason, detail: null },
  };
}

/** Proof of ownership returned by a claim; every lease-protected write must present it. */
export interface Claim {
  jobId: string;
  videoId: string;
  owner: string;
  generation: number;
  expiresAt: number;
}

export const jobTransitions: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  running: ['paused', 'auth_required', 'finished', 'cancelled'],
  paused: ['running', 'cancelled'],
  auth_required: ['running', 'paused', 'cancelled'],
  finished: [],
  cancelled: [],
};

const outcomeStatuses: readonly JobItemOutcomeStatus[] = [
  'no_captions',
  'unavailable',
  'restricted',
  'deferred_live',
  'language_unavailable',
  'needs_review',
  'retryable_error',
  'failed',
];

/**
 * Allowed job item transitions. Claims move eligible items to `running` (an expired running
 * lease may be reclaimed), lease owners settle running items, and settled items return to
 * `pending` only through an explicit requeue.
 */
export const jobItemTransitions: Readonly<Record<JobItemStatus, readonly JobItemStatus[]>> = {
  pending: ['running'],
  running: ['running', 'pending', 'completed', ...outcomeStatuses],
  retryable_error: ['running', 'pending'],
  deferred_live: ['running', 'pending'],
  completed: ['pending'],
  no_captions: ['pending'],
  unavailable: ['pending'],
  restricted: ['pending'],
  language_unavailable: ['pending'],
  needs_review: ['pending'],
  failed: ['pending'],
};

export function canTransitionJob(from: JobStatus, to: JobStatus): boolean {
  return jobTransitions[from].includes(to);
}

export function canTransitionJobItem(from: JobItemStatus, to: JobItemStatus): boolean {
  return jobItemTransitions[from].includes(to);
}

export function isJobStatus(value: unknown): value is JobStatus {
  return typeof value === 'string' && Object.hasOwn(jobTransitions, value);
}

export function isJobItemStatus(value: unknown): value is JobItemStatus {
  return typeof value === 'string' && Object.hasOwn(jobItemTransitions, value);
}

export function isJobItemOutcomeStatus(value: unknown): value is JobItemOutcomeStatus {
  return outcomeStatuses.includes(value as JobItemOutcomeStatus);
}

/** Identifier for jobs and lease owners, such as a UUID. */
export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

const maxDetailLength = 300;

const credentialNames = '(?:token|key|sig|signature|password|secret|session|sid|psid|sapisid|login_info)';

/**
 * Bounds an operational error detail and redacts everything that may carry credentials or
 * private locations: header values, bearer and hash tokens, credential-like assignments
 * (quoted or not), URLs in any form, query or cookie pairs, and long opaque tokens. Redaction
 * deliberately over-matches; the stable error code carries the actionable meaning.
 */
export function sanitizeErrorDetail(detail: string): string {
  const sanitized = detail
    .replace(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/\S+|\bwww\.\S+/gi, '[url]')
    .replace(/\b((?:proxy-)?authorization|(?:set-)?cookie|x-goog-[a-z-]+)\s*:[^\n]*/gi, '$1: [redacted]')
    .replace(/\b(bearer|sapisidhash|basic)\s+\S+/gi, '$1 [redacted]')
    .replace(
      new RegExp(`["']?([\\w.-]*${credentialNames}[\\w.-]*)["']?\\s*(?::|=|%3d)\\s*("[^"]*"|'[^']*'|\\S+)`, 'gi'),
      '$1=[redacted]',
    )
    .replace(/\b(password|passwd|token|key|secret|session|signature|sig)\s+(?!\[)\S+/gi, '$1 [redacted]')
    .split(/\s+/)
    .map((token) => {
      if (/^\S*=\[redacted\]$/.test(token) || token === '[redacted]' || token === '[url]') return token;
      if (/\.[a-z]{2,}\/\S/i.test(token)) return '[url]';
      if (/[=?&]|%3d|%26/i.test(token)) return '[redacted]';
      if (/AIza[0-9A-Za-z_-]{20,}/.test(token) || /[A-Za-z0-9_\-./+]{32,}/.test(token)) return '[redacted]';
      return token;
    })
    .join(' ')
    .trim();
  // Truncate by code points so a surrogate pair is never split.
  const codePoints = Array.from(sanitized);
  return codePoints.length > maxDetailLength ? `${codePoints.slice(0, maxDetailLength - 3).join('')}...` : sanitized;
}

export function parseOperationalError(value: unknown, field = 'error'): OperationalError | null {
  if (value === null) return null;
  check(isRecord(value), field, 'must be null or an object');
  const { code, detail } = value;
  check(isSlug(code), `${field}.code`, 'must be a stable lowercase code');
  check(detail === null || typeof detail === 'string', `${field}.detail`, 'must be null or text');
  const sanitized = detail === null ? '' : sanitizeErrorDetail(detail);
  return { code, detail: sanitized === '' ? null : sanitized };
}

export function parseJobOptions(value: unknown, field = 'options'): JobOptions {
  check(isRecord(value), field, 'must be an object');
  const { refreshCompleted } = value;
  check(Array.isArray(value.preferredLanguages), `${field}.preferredLanguages`, 'must be an array');
  const preferredLanguages: unknown[] = [...value.preferredLanguages];
  check(
    preferredLanguages.every(isLanguageTag)
      && !preferredLanguages.includes('und')
      && new Set(preferredLanguages).size === preferredLanguages.length,
    `${field}.preferredLanguages`,
    'must be unique canonical BCP 47 tags',
  );
  check(typeof refreshCompleted === 'boolean', `${field}.refreshCompleted`, 'must be a boolean');
  const options: JobOptions = { preferredLanguages, refreshCompleted };
  const { provider, requestedLanguage, allowFallback, limit, refreshVideoIds } = value;
  if (provider !== undefined) {
    check(provider === 'local_import' || provider === 'captions_api' || provider === 'transcript_panel'
      || provider === 'synthetic', field, 'must specify a known provider');
    options.provider = provider;
  }
  if (requestedLanguage !== undefined) {
    check(isLanguageTag(requestedLanguage) && requestedLanguage !== 'und', field, 'must request a known language');
    options.requestedLanguage = requestedLanguage;
  }
  if (allowFallback !== undefined) {
    check(typeof allowFallback === 'boolean', field, 'must specify a boolean fallback policy');
    options.allowFallback = allowFallback;
  }
  if (limit !== undefined) {
    check(typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0, field, 'must use a positive limit');
    options.limit = limit;
  }
  if (refreshVideoIds !== undefined) {
    check(!refreshCompleted && Array.isArray(refreshVideoIds) && [...refreshVideoIds].every(isVideoId),
      field, 'must select valid video IDs for selective refresh');
    options.refreshVideoIds = [...new Set<string>(refreshVideoIds)].sort();
  }
  return options;
}

export function hasCompleteCoverage(job: Job, successful: number, total: number) {
  return job.status === 'finished' && job.discovery.complete && successful === total;
}

export function countItems(items: readonly JobItem[]) {
  const counts: Record<JobItemStatus, number> = {
    pending: 0, running: 0, completed: 0, no_captions: 0, unavailable: 0, restricted: 0,
    deferred_live: 0, language_unavailable: 0, needs_review: 0, retryable_error: 0, failed: 0,
  };
  for (const item of items) counts[item.status]++;
  const settled = items.length - counts.pending - counts.running - counts.retryable_error;
  return { counts, settled };
}
