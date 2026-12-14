import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelReadRequest } from '../../src/content/panel-protocol';
import { ChromeCollectionTab, type CollectionRuntimeApi, type CollectionTabsApi } from '../../src/providers/panel-collection-tab';
import { TranscriptPanelProvider } from '../../src/providers/transcript-panel';
import type { TranscriptPanelGate } from '../../src/providers/transcript-panel-gate';

const runtimeId = 'abcdefghijklmnopabcdefghijklmnop';
const videoId = 'EXAMPLE0001';
const tabId = 7;
const enabledGate: TranscriptPanelGate = { live: 'enabled', authorization: 'synthetic-test', validation: 'synthetic-test' };

class FakeEvent<T extends (...args: never[]) => unknown> {
  readonly listeners = new Set<T>();
  addListener(listener: T) { this.listeners.add(listener); }
  removeListener(listener: T) { this.listeners.delete(listener); }
  emit(...args: Parameters<T>) { for (const listener of [...this.listeners]) listener(...args); }
}

type MessageListener = (message: unknown, sender: chrome.runtime.MessageSender) => void;

function fakeChrome() {
  const onRemoved = new FakeEvent<(id: number) => void>();
  const onMessage = new FakeEvent<MessageListener>();
  let finishCreate: (tab: chrome.tabs.Tab) => void = () => {};
  const tabs = {
    create: vi.fn<(properties: chrome.tabs.CreateProperties) => Promise<chrome.tabs.Tab>>(
      () => new Promise(resolve => { finishCreate = resolve; })),
    remove: vi.fn(async (id: number) => { onRemoved.emit(id); }),
    sendMessage: vi.fn<(id: number, message: unknown, options: unknown) => Promise<unknown>>(() => new Promise(() => {})),
    onRemoved,
  };
  const runtime = { id: runtimeId, onMessage };
  return {
    tabs, runtime, onRemoved, onMessage,
    created: () => finishCreate({ id: tabId, status: 'loading' } as chrome.tabs.Tab),
    ready: (sender: Partial<chrome.runtime.MessageSender> = {}, message: unknown = { type: 'transcript-panel.ready' }) => onMessage.emit(message, {
      id: runtimeId, frameId: 0, url: `https://www.youtube.com/watch?v=${videoId}`, tab: { id: tabId } as chrome.tabs.Tab, ...sender,
    }),
    listenerCount: () => onRemoved.listeners.size + onMessage.listeners.size,
  };
}

function setup(gate: TranscriptPanelGate = enabledGate) {
  const browser = fakeChrome();
  const collector = new ChromeCollectionTab(browser.tabs as unknown as CollectionTabsApi, browser.runtime as unknown as CollectionRuntimeApi,
    gate, () => Date.now());
  const provider = new TranscriptPanelProvider(collector, {
    gate, timeoutMs: 10_000, requestId: () => '00000000-0000-4000-8000-000000000001', now: () => new Date('2026-12-13T10:00:00Z'),
  });
  return { ...browser, collector, provider };
}

const readRequest = () => expect.objectContaining({ type: 'transcript-panel.read', videoId, generation: 1 }) as unknown as PanelReadRequest;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('dedicated collection tab', () => {
  it('stays disabled under the production gate without creating a tab or listening', async () => {
    const { provider, tabs, listenerCount } = setup((await import('../../src/providers/transcript-panel-gate')).transcriptPanelGate);
    expect(await provider.acquire({ videoId }, {}, new AbortController().signal)).toEqual({ status: 'disabled' });
    expect(tabs.create).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });

  it('refuses a direct call without the gate before creating a tab', async () => {
    const browser = fakeChrome();
    const collector = new ChromeCollectionTab(browser.tabs as unknown as CollectionTabsApi, browser.runtime as unknown as CollectionRuntimeApi);
    await expect(collector.collect({ type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001', generation: 1,
      videoId, budgetMs: 1_000 }, new AbortController().signal)).rejects.toMatchObject({ status: 'disabled' });
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(browser.listenerCount()).toBe(0);
  });

  it('models a foreground collection tab when the injected test gate requests it', async () => {
    const browser = setup({ live: 'enabled', authorization: 'synthetic', validation: 'synthetic', foreground: true });
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    expect(browser.tabs.create).toHaveBeenCalledWith({ url: 'https://www.youtube.com/watch?v=EXAMPLE0001', active: true });
    browser.created();
    await flush();
    browser.onRemoved.emit(tabId);
    expect(await result).toEqual({ status: 'cancelled' });
    expect(browser.listenerCount()).toBe(0);
  });

  it('passes the reader only the budget left after the tab loaded', async () => {
    const browser = setup();
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    browser.created();
    await vi.advanceTimersByTimeAsync(6_000);
    browser.ready();
    await flush();
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(tabId, expect.objectContaining({ budgetMs: 4_000 }), { frameId: 0 });
    browser.onRemoved.emit(tabId);
    expect(await result).toEqual({ status: 'cancelled' });
  });

  it('opens the canonical watch URL in a background tab and talks only to its announced top frame', async () => {
    const browser = setup();
    browser.tabs.sendMessage.mockImplementation(async (_id, message) => {
      const request = message as PanelReadRequest;
      return { type: 'transcript-panel.result', requestId: request.requestId, generation: request.generation, videoId,
        outcome: { status: 'read', transcript: { syntheticTrackId: 'tab-track', language: 'en', captionType: 'automatic', cues: [{ startMs: 2000, text: 'Hello' }] } } };
    });
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    expect(browser.tabs.create).toHaveBeenCalledWith({ url: 'https://www.youtube.com/watch?v=EXAMPLE0001', active: false });
    browser.created();
    await flush();
    browser.ready({ tab: { id: 8 } as chrome.tabs.Tab });
    browser.ready({ frameId: 2 });
    browser.ready({ id: 'otherextensionidotherextensionid' });
    browser.ready({ url: 'https://evil.test/watch?v=EXAMPLE0001' });
    browser.ready({ url: 'https://www.youtube.com:444/watch?v=EXAMPLE0001' });
    browser.ready({ url: 'https://example@www.youtube.com/watch?v=EXAMPLE0001' });
    browser.ready({}, { type: 'transcript-panel.ready', url: 'https://evil.test/' });
    await flush();
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    browser.ready();
    expect(await result).toMatchObject({ status: 'success', evidence: 'visible_panel_read', track: { source: 'transcript_panel', language: 'en' } });
    expect(browser.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(tabId, readRequest(), { frameId: 0 });
    expect(browser.tabs.remove).toHaveBeenCalledWith(tabId);
    expect(browser.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts an announcement that arrives before Chrome reports the tab ID', async () => {
    const browser = setup();
    browser.tabs.sendMessage.mockResolvedValue(undefined);
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    browser.ready({ tab: { id: tabId + 1 } as chrome.tabs.Tab });
    browser.onRemoved.emit(tabId + 1);
    browser.ready();
    browser.created();
    expect(await result).toEqual({ status: 'malformed' });
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(tabId, readRequest(), { frameId: 0 });
  });

  it.each(['before', 'after'] as const)('reports cancellation when the ready tab closes %s Chrome reports its ID', async timing => {
    const browser = setup();
    browser.tabs.sendMessage.mockRejectedValue(new Error('Tab is closed.'));
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    if (timing === 'before') {
      browser.ready();
      browser.onRemoved.emit(tabId);
      browser.created();
    } else {
      browser.created();
      await flush();
      browser.ready();
      browser.onRemoved.emit(tabId);
    }
    expect(await result).toEqual({ status: 'cancelled' });
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    expect(browser.tabs.remove).not.toHaveBeenCalled();
    expect(browser.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not send a read when the owned tab ID could not be tracked during creation', async () => {
    const browser = setup();
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    for (let id = tabId + 1; id <= tabId + 64; id++) browser.onRemoved.emit(id);
    browser.ready();
    browser.onRemoved.emit(tabId);
    browser.created();
    expect(await result).toEqual({ status: 'transient' });
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    expect(browser.tabs.remove).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(browser.listenerCount()).toBe(0);
  });

  it('ends safely as cancelled when someone closes the collection tab', async () => {
    const browser = setup();
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    browser.created();
    await flush();
    browser.ready();
    await flush();
    browser.onRemoved.emit(tabId);
    expect(await result).toEqual({ status: 'cancelled' });
    expect(browser.tabs.remove).not.toHaveBeenCalled();
    expect(browser.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends a correlated cancel and closes the tab when the caller cancels', async () => {
    const browser = setup();
    const controller = new AbortController();
    const result = browser.provider.acquire({ videoId }, {}, controller.signal);
    browser.created();
    await flush();
    browser.ready();
    await flush();
    controller.abort();
    expect(await result).toEqual({ status: 'cancelled' });
    await flush();
    expect(browser.tabs.sendMessage).toHaveBeenLastCalledWith(tabId, {
      type: 'transcript-panel.cancel', requestId: '00000000-0000-4000-8000-000000000001', generation: 1, videoId,
    }, { frameId: 0 });
    expect(browser.tabs.remove).toHaveBeenCalledWith(tabId);
    expect(browser.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['throws synchronously', 'rejects asynchronously'] as const)(
    'preserves typed cancellation and closes the owned tab when sending cancel %s', async failure => {
      const browser = setup();
      const controller = new AbortController();
      const request: PanelReadRequest = { type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001',
        generation: 1, videoId, budgetMs: 1_000 };
      const error = new Error('Cancel receiver unavailable.');
      browser.tabs.sendMessage.mockImplementationOnce(() => new Promise(() => {}));
      browser.tabs.sendMessage.mockImplementationOnce(() => {
        if (failure === 'throws synchronously') throw error;
        return Promise.reject(error);
      });
      const result = browser.collector.collect(request, controller.signal);
      const rejection = expect(result).rejects.toMatchObject({ status: 'cancelled' });
      browser.created();
      browser.ready();
      await flush();
      expect(browser.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(tabId, request, { frameId: 0 });
      controller.abort();
      await rejection;
      await flush();
      expect(browser.tabs.sendMessage).toHaveBeenLastCalledWith(tabId, {
        type: 'transcript-panel.cancel', requestId: request.requestId, generation: request.generation, videoId,
      }, { frameId: 0 });
      expect(browser.tabs.remove).toHaveBeenCalledExactlyOnceWith(tabId);
      expect(browser.listenerCount()).toBe(0);
    },
  );

  it('closes a tab that Chrome reports only after the read was cancelled', async () => {
    const browser = setup();
    const controller = new AbortController();
    const result = browser.provider.acquire({ videoId }, {}, controller.signal);
    controller.abort();
    expect(await result).toEqual({ status: 'cancelled' });
    browser.created();
    await flush();
    expect(browser.tabs.remove).toHaveBeenCalledWith(tabId);
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('reports a synchronous tab creation failure as transient and releases the collection listeners', async () => {
    const browser = setup();
    const { signal } = new AbortController();
    const addAbort = vi.spyOn(signal, 'addEventListener');
    const removeAbort = vi.spyOn(signal, 'removeEventListener');
    browser.tabs.create.mockImplementation(() => { throw new Error('Could not create tab.'); });
    await expect(browser.collector.collect({ type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001',
      generation: 1, videoId, budgetMs: 1_000 }, signal)).rejects.toMatchObject({ status: 'transient' });
    expect(browser.listenerCount()).toBe(0);
    expect(addAbort).toHaveBeenCalledOnce();
    expect(removeAbort).toHaveBeenCalledExactlyOnceWith('abort', addAbort.mock.calls[0][1]);
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    expect(browser.tabs.remove).not.toHaveBeenCalled();
  });

  it('clears the provider deadline and both Chrome listeners when tab creation throws', async () => {
    const browser = setup();
    const controller = new AbortController();
    const addAbort = vi.spyOn(controller.signal, 'addEventListener');
    const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
    browser.tabs.create.mockImplementation(() => { throw new Error('Could not create tab.'); });
    expect(await browser.provider.acquire({ videoId }, {}, controller.signal)).toEqual({ status: 'transient' });
    expect(browser.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(addAbort).toHaveBeenCalledOnce();
    expect(removeAbort).toHaveBeenCalledExactlyOnceWith('abort', addAbort.mock.calls[0][1]);
  });

  it('reports an unreachable reader as transient and still closes the tab', async () => {
    const browser = setup();
    browser.tabs.sendMessage.mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.'));
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    browser.created();
    await flush();
    browser.ready();
    expect(await result).toEqual({ status: 'transient' });
    expect(browser.tabs.remove).toHaveBeenCalledWith(tabId);
  });

  it('times out when the reader never announces itself', async () => {
    const browser = setup();
    const result = browser.provider.acquire({ videoId }, {}, new AbortController().signal);
    browser.created();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ status: 'timeout' });
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
    expect(browser.tabs.remove).toHaveBeenCalledWith(tabId);
    expect(browser.listenerCount()).toBe(0);
  });

  it.each(['timeout', 'cancelled', 'success'] as const)('settles as %s even when closing the owned tab hangs', async status => {
    const browser = setup();
    const controller = new AbortController();
    const settled = vi.fn();
    browser.tabs.remove.mockImplementation(() => new Promise(() => {}));
    if (status === 'success') {
      browser.tabs.sendMessage.mockImplementation(async (_id, message) => {
        const request = message as PanelReadRequest;
        return { type: 'transcript-panel.result', requestId: request.requestId, generation: request.generation, videoId,
          outcome: { status: 'read', transcript: { syntheticTrackId: 'tab-track', language: 'en', captionType: 'automatic', cues: [{ startMs: 2000, text: 'Hello' }] } } };
      });
    }

    void browser.provider.acquire({ videoId }, {}, controller.signal).then(settled);
    browser.created();
    await flush();
    if (status !== 'timeout') browser.ready();
    await flush();
    if (status === 'cancelled') controller.abort();
    await vi.advanceTimersByTimeAsync(status === 'timeout' ? 15_000 : 0);

    expect(browser.tabs.remove.mock.calls).toEqual([[tabId]]);
    expect(browser.listenerCount()).toBe(0);
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status }));
    expect(vi.getTimerCount()).toBe(0);
  });
});
