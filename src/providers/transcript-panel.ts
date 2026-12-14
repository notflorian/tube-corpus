import { panelLanguageHint } from './panel-language';
import { parsePanelResponse, type PanelFailureStatus, type PanelReadRequest, type PanelTranscript } from '../content/panel-protocol';
import { isVideoId } from '../domain/identity';
import { isLanguageTag } from '../domain/language';
import { parseTranscriptTrack } from '../domain/records';
import {
  captionQualityFlags, normalizeCaptionCues, pacer, selectCaptionTrack,
  type CaptionProvider, type CaptionResult, type CaptionVideo, type LanguagePolicy,
} from './caption-contract';
import { transcriptPanelGate, type TranscriptPanelGate } from './transcript-panel-gate';

/** A classified collection failure, such as a closed collection tab or an unreachable reader. */
export class PanelCollectionError extends Error {
  override readonly name = 'PanelCollectionError';

  constructor(readonly status: Extract<PanelFailureStatus, 'cancelled' | 'timeout'> | 'transient' | 'disabled') {
    super(status);
  }
}

/**
 * Delivers one read request to a transcript-panel reader and returns its raw, untrusted response.
 *
 * A collector must settle promptly once the signal aborts and must release everything it created, such as a tab,
 * listeners and timers, before it settles. It rejects with a PanelCollectionError for classified failures.
 */
export interface PanelCollector {
  /** True when the collector reads YouTube itself rather than a synthetic document; live use requires the gate. */
  readonly live: boolean;
  collect(request: PanelReadRequest, signal: AbortSignal): Promise<unknown>;
}

interface Options {
  gate?: TranscriptPanelGate;
  /** Reader budget in milliseconds. The whole acquisition is bounded by this budget plus a short response grace. */
  timeoutMs?: number;
  now?: () => Date;
  requestId?: () => string;
}

export const panelResponseGraceMs = 5_000;

function languageTag(value: string | null): string | null {
  if (value === null || value.trim() === '') return 'und';
  try {
    const [canonical] = Intl.getCanonicalLocales(value);
    return isLanguageTag(canonical) ? canonical : null;
  } catch {
    return null;
  }
}

function trackHintFlag({ cues, trackOptions, alignedAutomatic }: PanelTranscript): string | null {
  const hint = trackOptions && panelLanguageHint(cues);
  if (!hint) return null;
  const automatic = trackOptions.includes(`${hint}:automatic`);
  const standard = trackOptions.includes(`${hint}:standard`);
  if (!automatic && !standard) return null;
  const kind = automatic && (!standard || hint === alignedAutomatic) ? 'automatic'
    : standard && !automatic ? 'manual' : 'unknown';
  return `track_hint_${hint}_${kind}`;
}

/**
 * Acquires the transcript displayed by YouTube's ordinary visible transcript panel.
 *
 * The provider performs no storage writes, retries, scheduling or rendering. A collector that reads live YouTube is
 * refused with `disabled` unless the feasibility gate is enabled. Acquisitions are sequential: starting one
 * supersedes any still running on this provider, which then reports `cancelled`, and a late response for a
 * superseded or cancelled request is discarded. A success carries `visible_panel_read` evidence and a complete
 * track; whole-second offsets are kept as displayed, end offsets stay null and the `second_resolution` flag records
 * the precision.
 */
export class TranscriptPanelProvider implements CaptionProvider {
  private readonly gate: TranscriptPanelGate;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly requestId: () => string;
  private generation = 0;
  private active: AbortController | null = null;

  constructor(private readonly collector: PanelCollector, {
    gate = transcriptPanelGate, timeoutMs = 60_000, now = () => new Date(), requestId = () => crypto.randomUUID(),
  }: Options = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RangeError('Invalid panel acquisition timeout');
    this.gate = gate;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.requestId = requestId;
  }

  async acquire(video: CaptionVideo, policy: LanguagePolicy, signal: AbortSignal): Promise<CaptionResult> {
    if (signal.aborted) return { status: 'cancelled' };
    if (this.collector.live && this.gate.live !== 'enabled') return { status: 'disabled' };
    if (!isVideoId(video.videoId)) return { status: 'malformed' };
    // Captured before the first asynchronous boundary, so a caller mutating its arguments cannot change the result.
    const { videoId } = video;
    const original = video.metadata?.language ?? null;
    const durationMs = video.metadata?.durationMs ?? null;
    const { requestedLanguage, allowFallback, preferredLanguages } = policy;
    const frozenPolicy: LanguagePolicy = { requestedLanguage, allowFallback,
      preferredLanguages: Array.isArray(preferredLanguages) ? [...preferredLanguages] : preferredLanguages };

    const previous = this.active;
    const controller = new AbortController();
    this.active = controller;
    const generation = ++this.generation;
    const cancel = () => controller.abort('cancelled');
    signal.addEventListener('abort', cancel, { once: true });
    const budget = this.timeoutMs + panelResponseGraceMs;
    const deadline = performance.now() + budget;
    const timer = setTimeout(() => controller.abort('timeout'), budget);
    const interruption = (): 'cancelled' | 'timeout' | undefined => {
      if (controller.signal.aborted) return controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled';
      if (this.generation !== generation) return 'cancelled';
      // Collector settlement and synchronous validation can outrun timer dispatch.
      if (performance.now() < deadline) return undefined;
      controller.abort('timeout');
      return 'timeout';
    };
    const checkpoint = () => {
      const status = interruption();
      if (status) throw new PanelCollectionError(status);
    };
    try {
      // Aborting the previous collector can synchronously cancel this caller or start a newer acquisition.
      previous?.abort('superseded');
      if (signal.aborted) cancel();
      checkpoint();
      const request: PanelReadRequest = { type: 'transcript-panel.read', requestId: this.requestId(), generation, videoId, budgetMs: this.timeoutMs };
      checkpoint();
      let raw: unknown;
      try {
        raw = await this.collector.collect(request, controller.signal);
      } catch (error) {
        return { status: interruption() ?? (error instanceof PanelCollectionError ? error.status : 'transient') };
      }
      checkpoint();
      const outcome = parsePanelResponse(raw, request);
      checkpoint();
      if (!outcome) return { status: 'malformed' };
      if (outcome.status !== 'read') return { status: outcome.status };

      const language = languageTag(outcome.transcript.language);
      if (language === null) return { status: interruption() ?? 'ambiguous' };
      const { captionType, syntheticTrackId } = outcome.transcript;
      const candidate = { trackKey: `panel:${syntheticTrackId}`, language, captionType, translated: false } as const;
      const selected = selectCaptionTrack([candidate], original, frozenPolicy);
      checkpoint();
      if (selected.status !== 'selected') return selected;
      const hintFlag = trackHintFlag(outcome.transcript);
      const cues = await normalizeCaptionCues(outcome.transcript.cues.map(cue => ({ ...cue, endMs: null })), 'plain',
        durationMs, pacer(checkpoint));
      checkpoint();
      const track = parseTranscriptTrack({
        videoId, trackKey: candidate.trackKey, language, originalLanguage: original === 'und' ? null : original,
        captionType: candidate.captionType, translated: false, complete: true, source: 'transcript_panel',
        extractor: { name: 'youtube-transcript-panel', version: '1' }, extractedAt: this.now().toISOString(),
        qualityFlags: [...captionQualityFlags(candidate, selected.selection), 'second_resolution',
          ...(hintFlag ? [hintFlag] : [])], sourceRevision: null,
        hashes: { content: null, transcript: null, metadata: null }, cues,
      });
      checkpoint();
      return { status: 'success', track, selection: selected.selection, evidence: 'visible_panel_read' };
    } catch (error) {
      return { status: interruption() ?? (error instanceof PanelCollectionError ? error.status : 'malformed') };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (this.active === controller) this.active = null;
    }
  }
}
