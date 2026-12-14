import type { PanelCancelRequest, PanelReadRequest } from '../content/panel-protocol';
import { createPanelMessageHandler, type PanelPage } from '../content/transcript-panel-session';
import { canonicalWatchUrl } from '../domain/identity';
import { PanelCollectionError, type PanelCollector } from '../providers/transcript-panel';

/**
 * A detached, script-free synthetic watch page that behaves like the transcript-panel layouts the reader supports.
 * It never loads remote content: the markup is built locally and its behavior is driven by local timers.
 */
export interface SyntheticCue {
  /** The timestamp exactly as displayed, for example `1:02:03`. */
  at: string;
  text: string;
}

export interface SyntheticWatchOptions {
  videoId: string;
  /** Defaults to the canonical watch URL of `videoId`. */
  url?: string;
  /** The identity rendered by the watch view; defaults to `videoId`, and null leaves it unrendered. */
  renderedVideoId?: string | null;
  layout?: 'modern' | 'legacy';
  /** Interface language of the page controls. */
  ui?: 'en' | 'fr';
  /** The `lang` attribute of the cue list; null omits it. */
  captionLanguage?: string | null;
  /** Track label in the panel footer, such as `English (auto-generated)`. */
  trackLabel?: string;
  /** Stable fixture identity for the track rendered in this panel. */
  syntheticTrackId?: string;
  /** Cues of the track; an empty list or `captions: false` offers no transcript control. */
  cues?: SyntheticCue[];
  captions?: boolean;
  /** Section headers inserted before the cue at the given index. */
  chapters?: { beforeIndex: number; title: string }[];
  /** Delay before the watch view renders. */
  renderDelayMs?: number;
  /** Delay between the transcript click and the panel rendering. */
  panelDelayMs?: number;
  /** A loading indicator shown for this long after the panel renders, with the cues rendered so far. */
  loading?: { visibleCues: number; durationMs: number };
  /** Further cues loaded when the continuation is brought into view, or a continuation that never loads. */
  continuation?: { cues: SyntheticCue[]; delayMs: number } | 'stalled';
  /** A search term already entered in the panel. */
  search?: string;
  playing?: boolean;
  /** Text of a playability error shown instead of the video. */
  barrier?: string;
  live?: boolean;
  /** A message the panel shows instead of cues. */
  panelMessage?: string;
  /** The panel is already open, with the cues, when the page loads. */
  preopened?: boolean;
}

const uiText = {
  en: { show: 'Show transcript', more: '...more', actions: 'More actions', closeActions: 'Close actions menu', close: 'Close transcript',
    unavailable: 'Transcript is not available for this video.' },
  fr: { show: 'Afficher la transcription', more: '...plus', actions: 'Autres actions',
    closeActions: 'Fermer le menu des actions', close: 'Fermer la transcription',
    unavailable: "La transcription n'est pas disponible." },
};

type Child = Node | string;
const transcriptPanelId = 'synthetic-transcript-panel';
const actionsMenuId = 'synthetic-actions-menu';

export class SyntheticWatchPage implements PanelPage {
  readonly document: Document;
  /** Interactions the reader performed, in order, for demonstration and assertions. */
  readonly interactions: string[] = [];
  private readonly panel: HTMLElement;
  private readonly actionsMenu: HTMLElement | null;
  private url: string;

  constructor(private readonly options: SyntheticWatchOptions) {
    this.url = options.url ?? canonicalWatchUrl(options.videoId);
    this.document = document.implementation.createHTMLDocument('Synthetic watch page');
    this.document.documentElement.lang = options.ui ?? 'en';
    this.panel = options.layout === 'legacy'
      ? this.h('ytd-transcript-renderer', { id: transcriptPanelId, hidden: '' })
      : this.h('ytd-engagement-panel-section-list-renderer', {
        id: transcriptPanelId, 'target-id': 'engagement-panel-searchable-transcript', hidden: '',
        visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      });
    this.actionsMenu = options.layout === 'legacy' ? this.legacyActionsMenu() : null;
    this.build();
  }

  href(): string {
    return this.url;
  }

  /** Simulates in-app navigation: the URL changes first, and the watch view renders the new identity afterwards. */
  navigate(videoId: string, renderDelayMs = 0): void {
    this.url = canonicalWatchUrl(videoId);
    this.document.dispatchEvent(new Event('yt-navigate-start'));
    setTimeout(() => this.document.querySelector('ytd-watch-flexy')?.setAttribute('video-id', videoId), renderDelayMs);
  }

  /** Replaces the URL without a navigation event or a rendering change, as `history.replaceState` would. */
  replaceUrl(url: string): void {
    this.url = url;
  }

  private h(tag: string, attributes: Record<string, string> = {}, ...children: Child[]): HTMLElement {
    const element = this.document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    element.append(...children);
    return element;
  }

  private get text() {
    return uiText[this.options.ui ?? 'en'];
  }

  private get hasCaptions(): boolean {
    return (this.options.captions ?? true) && (this.options.cues?.length ?? 0) > 0;
  }

  private build(): void {
    const { options } = this;
    const body = this.document.body;
    if (options.live) {
      this.document.head.append(this.h('meta', { itemprop: 'isLiveBroadcast', content: 'True' }));
    }
    const watch = this.h('ytd-watch-flexy');
    const player = this.h('div', { class: `html5-video-player ${options.playing ? 'playing-mode' : 'paused-mode'}` },
      this.h('video'), this.h('button', { class: 'ytp-play-button', 'aria-label': 'Play/Pause' }));
    watch.append(this.h('div', { id: 'player' }, player));
    if (options.barrier !== undefined) {
      watch.append(this.h('yt-playability-error-supported-renderers', {}, this.h('div', { class: 'reason' }, options.barrier)));
    }
    body.append(watch);

    const render = () => {
      if (options.renderedVideoId !== null) watch.setAttribute('video-id', options.renderedVideoId ?? options.videoId);
      watch.append(options.layout === 'legacy' ? this.legacyMetadata() : this.modernMetadata());
      body.append(this.panel);
      if (this.actionsMenu) body.append(this.actionsMenu);
      if (options.preopened) this.openPanel(true);
    };
    if (options.renderDelayMs) setTimeout(render, options.renderDelayMs);
    else render();

    this.document.addEventListener('click', event => this.onClick(event.target as Element));
  }

  private modernMetadata(): HTMLElement {
    const expander = this.h('ytd-text-inline-expander', {}, this.h('span', {}, 'Synthetic description.'),
      this.h('tp-yt-paper-button', { id: 'expand' }, this.text.more));
    if (this.hasCaptions) {
      expander.append(this.h('ytd-video-description-transcript-section-renderer', { hidden: '' },
        this.h('button', { 'aria-label': this.text.show, 'aria-controls': transcriptPanelId }, this.text.show)));
    } else {
      expander.append(this.h('ytd-message-renderer', { hidden: '' }, this.text.unavailable));
    }
    return this.h('ytd-watch-metadata', {}, this.h('h1', {}, 'Synthetic video'), expander);
  }

  private legacyMetadata(): HTMLElement {
    return this.h('ytd-video-primary-info-renderer', {}, this.h('h1', {}, 'Synthetic video'),
      this.h('ytd-menu-renderer', {}, this.h('button', { 'aria-label': this.text.actions, 'aria-controls': actionsMenuId })));
  }

  private legacyActionsMenu(): HTMLElement {
    const transcript = this.hasCaptions
      ? this.h('ytd-menu-service-item-renderer', { 'aria-controls': transcriptPanelId }, this.text.show)
      : this.h('ytd-message-renderer', {}, this.text.unavailable);
    return this.h('ytd-menu-popup-renderer', { id: actionsMenuId, hidden: '' },
      this.h('button', { 'aria-label': this.text.closeActions }),
      this.h('tp-yt-paper-listbox', {}, this.h('ytd-menu-service-item-renderer', {}, 'Save'), transcript));
  }

  private onClick(target: Element): void {
    const doc = this.document;
    if (target.closest('.ytp-play-button')) {
      this.interactions.push('pause');
      const player = doc.querySelector('.html5-video-player')!;
      player.classList.replace('playing-mode', 'paused-mode');
    } else if (target.id === 'expand') {
      this.interactions.push('expand description');
      target.closest('ytd-text-inline-expander')!.setAttribute('is-expanded', '');
      target.setAttribute('hidden', '');
      target.closest('ytd-text-inline-expander')!
        .querySelector('ytd-video-description-transcript-section-renderer, ytd-message-renderer')?.removeAttribute('hidden');
    } else if (target.closest('ytd-menu-renderer button')) {
      this.interactions.push('open actions menu');
      this.actionsMenu?.removeAttribute('hidden');
    } else if (this.actionsMenu?.contains(target) && target.closest('button')?.getAttribute('aria-label') === this.text.closeActions) {
      this.interactions.push('close actions menu');
      this.actionsMenu.setAttribute('hidden', '');
    } else if (target.closest('ytd-video-description-transcript-section-renderer button, ytd-menu-service-item-renderer')
      && target.textContent?.trim() === this.text.show) {
      this.interactions.push('open transcript');
      if (this.actionsMenu?.contains(target)) this.actionsMenu.setAttribute('hidden', '');
      setTimeout(() => this.openPanel(false), this.options.panelDelayMs ?? 0);
    } else if (this.panel.contains(target) && target.closest('[aria-label]')?.getAttribute('aria-label') === this.text.close) {
      this.interactions.push('close transcript');
      this.panel.setAttribute('hidden', '');
      this.panel.removeAttribute('data-synthetic-video-id');
      this.panel.removeAttribute('data-synthetic-track-id');
      this.panel.replaceChildren();
      if (this.options.layout !== 'legacy') this.panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
    }
  }

  private cueElement(cue: SyntheticCue): HTMLElement {
    return this.options.layout === 'legacy'
      ? this.h('div', { class: 'cue-group' }, this.h('div', { class: 'cue-group-start-offset' }, cue.at),
        this.h('div', { class: 'cues' }, this.h('div', { class: 'cue' }, cue.text)))
      : this.h('ytd-transcript-segment-renderer', {}, this.h('div', { class: 'segment-timestamp' }, cue.at),
        this.h('yt-formatted-string', { class: 'segment-text' }, cue.text));
  }

  private cueElements(cues: SyntheticCue[], offset: number): Child[] {
    return cues.flatMap((cue, index) => {
      const chapters = (this.options.chapters ?? []).filter(chapter => chapter.beforeIndex === offset + index)
        .map(chapter => this.h('ytd-transcript-section-header-renderer', {}, chapter.title));
      return [...chapters, this.cueElement(cue)];
    });
  }

  private openPanel(initial: boolean): void {
    const { options } = this;
    const legacy = options.layout === 'legacy';
    const cues = options.cues ?? [];
    const visible = options.loading && !initial ? cues.slice(0, options.loading.visibleCues) : cues;
    const listAttributes: Record<string, string> = options.captionLanguage ? { lang: options.captionLanguage } : {};
    const list = this.h(legacy ? 'ytd-transcript-body-renderer' : 'ytd-transcript-segment-list-renderer', listAttributes,
      ...this.cueElements(visible, 0));
    const content: Child[] = [this.h('button', { 'aria-label': this.text.close })];
    if (options.panelMessage !== undefined) {
      content.push(this.h('ytd-message-renderer', {}, options.panelMessage));
    } else {
      content.push(this.h('ytd-transcript-search-box-renderer', {}, this.h('input', options.search ? { value: options.search } : {})), list);
      if (options.trackLabel) content.push(this.h('ytd-transcript-footer-renderer', {}, options.trackLabel));
    }
    const transcript = legacy ? this.panel : this.h('ytd-transcript-renderer');
    transcript.replaceChildren(...content);
    if (!legacy) this.panel.replaceChildren(transcript);
    if (options.loading && !initial) {
      const spinner = this.h('tp-yt-paper-spinner', { active: '' });
      transcript.append(spinner);
      setTimeout(() => {
        list.append(...this.cueElements(cues.slice(options.loading!.visibleCues), options.loading!.visibleCues));
        spinner.remove();
      }, options.loading.durationMs);
    }
    if (options.continuation && !initial) this.appendContinuation(list, cues.length);
    // The marker describes the fixture that supplied the cues, independent of the current watch view and request.
    this.panel.setAttribute('data-synthetic-video-id', options.videoId);
    if (options.syntheticTrackId !== undefined) this.panel.setAttribute('data-synthetic-track-id', options.syntheticTrackId);
    if (!legacy) this.panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
    this.panel.removeAttribute('hidden');
  }

  private appendContinuation(list: HTMLElement, offset: number): void {
    const continuation = this.h('ytd-continuation-item-renderer');
    const { continuation: more } = this.options;
    continuation.scrollIntoView = () => {
      this.interactions.push('load more cues');
      if (more === 'stalled' || !more) return;
      setTimeout(() => {
        continuation.remove();
        list.append(...this.cueElements(more.cues, offset));
      }, more.delayMs);
    };
    list.append(continuation);
  }
}

/**
 * Delivers requests to a reader bound to a synthetic page through the same validated message protocol and listener
 * as a collection tab. It accepts only a SyntheticWatchPage, so it can never read a live YouTube document.
 */
export class SyntheticPanelCollector implements PanelCollector {
  readonly live = false;
  private readonly handler: ReturnType<typeof createPanelMessageHandler>;
  private readonly sender: chrome.runtime.MessageSender;

  constructor(page: SyntheticWatchPage, runtimeId = 'synthetic-extension') {
    if (!(page instanceof SyntheticWatchPage)) throw new TypeError('A synthetic collector reads only synthetic pages');
    this.handler = createPanelMessageHandler(runtimeId, page);
    this.sender = { id: runtimeId, url: `chrome-extension://${runtimeId}/panel.html` };
  }

  collect(request: PanelReadRequest, signal: AbortSignal): Promise<unknown> {
    const abortError = () => new PanelCollectionError(signal.reason === 'timeout' ? 'timeout' : 'cancelled');
    if (signal.aborted) return Promise.reject(abortError());

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const cancel: PanelCancelRequest = { type: 'transcript-panel.cancel', requestId: request.requestId,
          generation: request.generation, videoId: request.videoId };
        this.handler(cancel, this.sender, () => {});
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const answered = (response: unknown) => {
        signal.removeEventListener('abort', onAbort);
        resolve(response);
      };
      if (!this.handler(request, this.sender, answered)) answered(undefined);
    });
  }
}
