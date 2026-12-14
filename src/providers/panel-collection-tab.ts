import { isPanelReady, type PanelCancelRequest, type PanelReadRequest } from '../content/panel-protocol';
import { canonicalWatchUrl } from '../domain/identity';
import { PanelCollectionError, type PanelCollector } from './transcript-panel';
import { transcriptPanelGate, type TranscriptPanelGate } from './transcript-panel-gate';

export type CollectionTabsApi = Pick<typeof chrome.tabs, 'create' | 'remove' | 'sendMessage' | 'onRemoved'>;
export type CollectionRuntimeApi = Pick<typeof chrome.runtime, 'id' | 'onMessage'>;

const maxEarlyTabIds = 64;

/**
 * Models a transcript read in a dedicated tab using injected browser APIs. Tests supply mocks and the extension
 * has no caller. The tab uses the canonical watch URL built from the validated ID and opens in the background by default.
 *
 * The request is sent once the reader in the top frame of that tab announces itself; a ready message from any other
 * sender, tab or frame is ignored. The reader receives only the part of the budget left after the tab loaded.
 * A cancellation or deadline after the request was sent first attempts a cancel message. Cleanup attempts to close
 * the owned tab without waiting for Chrome's confirmation. A tab closed by someone else ends the read as `cancelled`;
 * a reader that does not answer reports `transient`.
 */
export class ChromeCollectionTab implements PanelCollector {
  readonly live = true;

  constructor(
    private readonly tabs: CollectionTabsApi,
    private readonly runtime: CollectionRuntimeApi,
    private readonly gate: TranscriptPanelGate = transcriptPanelGate,
    /** Monotonic milliseconds used to pass the reader only the budget left after the tab has loaded. */
    private readonly monotonic: () => number = () => performance.now(),
  ) {}

  async collect(request: PanelReadRequest, signal: AbortSignal): Promise<unknown> {
    // The provider checks the gate first; this repeats it so a direct call cannot open a live tab either.
    if (this.gate.live !== 'enabled') throw new PanelCollectionError('disabled');
    if (signal.aborted) throw new PanelCollectionError(signal.reason === 'timeout' ? 'timeout' : 'cancelled');
    const started = this.monotonic();
    const cleanups: (() => void)[] = [];
    let tabId: number | undefined;
    let removed = false;
    let sent = false;
    // Both events can arrive before creation reports the owned tab ID. A removal supersedes readiness.
    const earlyEvents = new Map<number, 'ready' | 'removed'>();
    let earlyEventsOverflowed = false;
    const rememberEarlyEvent = (id: number, event: 'ready' | 'removed') => {
      if (earlyEvents.get(id) === 'removed') return;
      if (!earlyEvents.has(id) && earlyEvents.size >= maxEarlyTabIds) earlyEventsOverflowed = true;
      else earlyEvents.set(id, event);
    };
    // Rejects on cancellation, deadline or tab closure, so every wait below settles promptly.
    const interrupted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new PanelCollectionError(signal.reason === 'timeout' ? 'timeout' : 'cancelled'));
      const onRemoved = (id: number) => {
        if (tabId === undefined) {
          rememberEarlyEvent(id, 'removed');
          return;
        }
        if (id !== tabId) return;
        removed = true;
        reject(new PanelCollectionError('cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.tabs.onRemoved.addListener(onRemoved);
      cleanups.push(() => signal.removeEventListener('abort', onAbort), () => this.tabs.onRemoved.removeListener(onRemoved));
    });
    interrupted.catch(() => {});
    let markReady = () => {};
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (!isPanelReady(message) || sender.id !== this.runtime.id || sender.frameId !== 0 || sender.tab?.id === undefined
        || !sender.url?.startsWith('https://www.youtube.com/')) return;
      if (tabId === undefined) rememberEarlyEvent(sender.tab.id, 'ready');
      else if (sender.tab.id === tabId) markReady();
    };
    this.runtime.onMessage.addListener(onMessage);
    cleanups.push(() => this.runtime.onMessage.removeListener(onMessage));

    const close = (id: number) => Promise.resolve().then(() => this.tabs.remove(id)).catch(() => {});
    let created: Promise<chrome.tabs.Tab> | undefined;
    try {
      created = this.tabs.create({ url: canonicalWatchUrl(request.videoId), active: this.gate.foreground === true });
      const tab = await Promise.race([created, interrupted]);
      if (tab.id === undefined) throw new PanelCollectionError('transient');
      tabId = tab.id;
      const earlyEvent = earlyEvents.get(tabId);
      earlyEvents.clear();
      if (earlyEvent === 'removed') {
        removed = true;
        throw new PanelCollectionError('cancelled');
      }
      if (earlyEvent === 'ready') markReady();
      // An omitted event for this ID could be a removal. Stop before messaging the tab.
      else if (earlyEventsOverflowed) throw new PanelCollectionError('transient');
      await Promise.race([ready, interrupted]);
      // The reader's deadline must end before the provider's, so that it can still report an incomplete panel.
      const budgetMs = request.budgetMs - Math.ceil(this.monotonic() - started);
      if (removed) throw new PanelCollectionError('cancelled');
      if (signal.aborted) throw new PanelCollectionError(signal.reason === 'timeout' ? 'timeout' : 'cancelled');
      if (budgetMs < 1) throw new PanelCollectionError('timeout');
      sent = true;
      return await Promise.race([this.tabs.sendMessage(tabId, { ...request, budgetMs }, { frameId: 0 }), interrupted]);
    } catch (error) {
      throw error instanceof PanelCollectionError ? error : new PanelCollectionError('transient');
    } finally {
      for (const cleanup of cleanups) cleanup();
      if (tabId === undefined) {
        // Attempt to close a tab still being created as soon as Chrome reports its ID.
        void created?.then(tab => tab.id === undefined || earlyEvents.get(tab.id) === 'removed' ? undefined : close(tab.id)).catch(() => {});
      } else if (!removed) {
        if (sent && signal.aborted) {
          const cancel: PanelCancelRequest = { type: 'transcript-panel.cancel', requestId: request.requestId,
            generation: request.generation, videoId: request.videoId };
          try {
            void this.tabs.sendMessage(tabId, cancel, { frameId: 0 }).catch(() => {});
          } catch {
            // A synchronous messaging failure must still allow the owned tab to close.
          }
        }
        void close(tabId);
      }
    }
  }
}
