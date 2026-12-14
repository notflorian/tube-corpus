import { isVideoId } from '../domain/identity';
import { isTrackKey } from '../domain/records';
import { isNonNegativeSafeInteger, isRecord } from '../domain/validation';

/**
 * Messages between an extension page and the transcript-panel reader in a collection tab.
 *
 * A request names only a video ID, its correlation fields and a time budget. It never carries a URL, a fetch target
 * or executable instructions: the reader acts only on the page it already runs in.
 */
export interface PanelReadRequest {
  type: 'transcript-panel.read';
  requestId: string;
  generation: number;
  videoId: string;
  budgetMs: number;
}

export interface PanelCancelRequest {
  type: 'transcript-panel.cancel';
  requestId: string;
  generation: number;
  videoId: string;
}

export type PanelRequest = PanelReadRequest | PanelCancelRequest;

/** Sent once by a reader in a YouTube tab when it starts listening; it carries no data. */
export interface PanelReady {
  type: 'transcript-panel.ready';
}

export type PanelFailureStatus = 'no_captions' | 'auth_required' | 'restricted' | 'rate_limited' | 'unavailable'
  | 'timeout' | 'cancelled' | 'malformed' | 'identity_mismatch' | 'incomplete' | 'ambiguous';

/** A cue as displayed by the panel: whole-second start offsets in milliseconds and no end offset. */
export interface PanelCue {
  startMs: number;
  text: string;
}

export type PanelOption = `${'en' | 'fr' | 'es'}:${'standard' | 'automatic'}`;

export interface PanelTranscript {
  /** Stable identity assigned by the synthetic fixture that supplies this track. */
  syntheticTrackId: string;
  /** The cue list's own language or an explicit active track label, otherwise null. */
  language: string | null;
  captionType: 'automatic' | 'unknown';
  cues: PanelCue[];
  /** A closed set of visible CC choices, never a claim about the active track. */
  trackOptions?: PanelOption[];
  /** Language of the automatic choice observed at multiple native cue boundaries. */
  alignedAutomatic?: 'fr' | 'en';
}

export type PanelOutcome = { status: PanelFailureStatus } | { status: 'read'; transcript: PanelTranscript };

export interface PanelResponse {
  type: 'transcript-panel.result';
  requestId: string;
  generation: number;
  videoId: string;
  outcome: PanelOutcome;
}

export const maxPanelBudgetMs = 120_000;

// Leave room for multi-hour transcripts while bounding synchronous processing and message size.
export const maxPanelCues = 50_000;
export const maxPanelCueTextUnits = 65_536;
export const maxPanelTextUnits = 8 * 1024 * 1024;
export const maxPanelLanguageLength = 255;

const failureStatuses: readonly PanelFailureStatus[] = ['no_captions', 'auth_required', 'restricted', 'rate_limited',
  'unavailable', 'timeout', 'cancelled', 'malformed', 'identity_mismatch', 'incomplete', 'ambiguous'];
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isSyntheticTrackId(value: unknown): value is string {
  return isTrackKey(value) && isTrackKey(`panel:${value}`);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => own.includes(key));
}

function isCorrelation(value: Record<string, unknown>): boolean {
  return typeof value.requestId === 'string' && requestIdPattern.test(value.requestId)
    && isNonNegativeSafeInteger(value.generation) && value.generation > 0 && isVideoId(value.videoId);
}

/** Validates an untrusted message addressed to the reader. Anything else, including other extension messages, is null. */
export function parsePanelRequest(message: unknown): PanelRequest | null {
  if (!isRecord(message) || !isCorrelation(message)) return null;
  const { requestId, generation, videoId } = message as { requestId: string; generation: number; videoId: string };
  if (message.type === 'transcript-panel.read' && hasExactKeys(message, ['type', 'requestId', 'generation', 'videoId', 'budgetMs'])
    && isNonNegativeSafeInteger(message.budgetMs) && message.budgetMs > 0 && message.budgetMs <= maxPanelBudgetMs) {
    return { type: message.type, requestId, generation, videoId, budgetMs: message.budgetMs };
  }
  if (message.type === 'transcript-panel.cancel' && hasExactKeys(message, ['type', 'requestId', 'generation', 'videoId'])) {
    return { type: message.type, requestId, generation, videoId };
  }
  return null;
}

function parseTranscript(value: unknown): PanelTranscript | null {
  if (!isRecord(value)) return null;
  const keys = ['syntheticTrackId', 'language', 'captionType', 'cues'];
  const options = value.trackOptions;
  if (options !== undefined) {
    keys.push('trackOptions');
    if (value.language !== null || value.captionType !== 'unknown' || !Array.isArray(options)
      || options.length < 1 || options.length > 6 || new Set(options).size !== options.length
      || !Array.from(options).every(option => typeof option === 'string' && /^(en|fr|es):(standard|automatic)$/.test(option))) return null;
  }
  const aligned = value.alignedAutomatic;
  if (aligned !== undefined) {
    keys.push('alignedAutomatic');
    if ((aligned !== 'en' && aligned !== 'fr') || !options?.includes(`${aligned}:automatic`)
      || options.length !== 2 || !options.includes(`${aligned}:standard`)) return null;
  }
  if (!hasExactKeys(value, keys)) return null;
  const { syntheticTrackId, language, captionType, cues } = value;
  if (!isSyntheticTrackId(syntheticTrackId)
    || (language !== null && (typeof language !== 'string' || language.length > maxPanelLanguageLength))
    || (captionType !== 'automatic' && captionType !== 'unknown')
    || !Array.isArray(cues) || cues.length > maxPanelCues || (aligned && cues.length < 4)) return null;
  const parsed: PanelCue[] = [];
  let textUnits = 0;
  for (const cue of cues) {
    // The panel only displays whole seconds, so a finer offset cannot come from it.
    if (!isRecord(cue) || !hasExactKeys(cue, ['startMs', 'text']) || !isNonNegativeSafeInteger(cue.startMs)
      || cue.startMs % 1000 !== 0 || typeof cue.text !== 'string' || cue.text.length > maxPanelCueTextUnits) return null;
    textUnits += cue.text.length;
    if (textUnits > maxPanelTextUnits) return null;
    parsed.push({ startMs: cue.startMs, text: cue.text });
  }
  return { syntheticTrackId, language, captionType, cues: parsed, ...(options ? { trackOptions: [...options] } : {}),
    ...(aligned ? { alignedAutomatic: aligned } : {}) };
}

export function isPanelReady(message: unknown): message is PanelReady {
  return isRecord(message) && hasExactKeys(message, ['type']) && message.type === 'transcript-panel.ready';
}

/**
 * Validates an untrusted reader response against the request it answers. A response for another request, generation
 * or video, or with any unexpected field, is rejected as null.
 */
export function parsePanelResponse(value: unknown, request: PanelReadRequest): PanelOutcome | null {
  if (!isRecord(value) || !hasExactKeys(value, ['type', 'requestId', 'generation', 'videoId', 'outcome'])
    || value.type !== 'transcript-panel.result' || value.requestId !== request.requestId
    || value.generation !== request.generation || value.videoId !== request.videoId || !isRecord(value.outcome)) return null;
  const { outcome } = value;
  if (outcome.status === 'read') {
    if (!hasExactKeys(outcome, ['status', 'transcript'])) return null;
    const transcript = parseTranscript(outcome.transcript);
    return transcript && { status: 'read', transcript };
  }
  return hasExactKeys(outcome, ['status']) && failureStatuses.includes(outcome.status as PanelFailureStatus)
    ? { status: outcome.status as PanelFailureStatus } : null;
}

/**
 * True only for this extension's own pages and worker. Content scripts, including this extension's own on another
 * tab, report a web page URL and are rejected, as are other extensions and web pages.
 */
export function isExtensionSender(sender: chrome.runtime.MessageSender, runtimeId: string): boolean {
  return sender.id === runtimeId && typeof sender.url === 'string' && sender.url.startsWith(`chrome-extension://${runtimeId}/`);
}
