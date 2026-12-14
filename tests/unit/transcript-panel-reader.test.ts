// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alignedBoundary, captionMenuLabel, captionOptions, findPanelEntry, inspectPanel, playerMenuItems } from '../../src/content/transcript-panel-dom';
import type { PanelReadRequest, PanelResponse } from '../../src/content/panel-protocol';
import { createPanelMessageHandler, readTranscriptPanel } from '../../src/content/transcript-panel-session';
import {
  SyntheticPanelCollector, SyntheticWatchPage, type SyntheticCue, type SyntheticWatchOptions,
} from '../../src/dashboard/synthetic-watch-page';
import type { CaptionResult, CaptionVideo, LanguagePolicy } from '../../src/providers/caption-contract';
import { PanelCollectionError, TranscriptPanelProvider } from '../../src/providers/transcript-panel';
import { openCorpusStore } from '../../src/storage/corpus-store';
import { channel, channelId, video as catalogVideo } from '../fixtures/records';

const videoId = 'EXAMPLE0001';
const syntheticTrackId = 'reader-fixture';
const budgetMs = 5_000;
const cues: SyntheticCue[] = [
  { at: '0:01', text: 'Bonjour, café & thé !' },
  { at: '0:04', text: 'Same second.' },
  { at: '0:04', text: 'Same second.' },
  { at: '12:30', text: 'Unicode: Déjà vu — 東京 — مرحبا' },
];
const expectedCues = [
  { startMs: 1_000, endMs: null, text: 'Bonjour, café & thé !' },
  { startMs: 4_000, endMs: null, text: 'Same second.' },
  { startMs: 4_000, endMs: null, text: 'Same second.' },
  { startMs: 750_000, endMs: null, text: 'Unicode: Déjà vu — 東京 — مرحبا' },
];

interface Run {
  result: CaptionResult;
  page: SyntheticWatchPage;
}

async function read(options: Partial<SyntheticWatchOptions>, { video = { videoId } as CaptionVideo, policy = {} as LanguagePolicy,
  during }: { video?: CaptionVideo; policy?: LanguagePolicy; during?: (page: SyntheticWatchPage, controller: AbortController) => void } = {}): Promise<Run> {
  const page = new SyntheticWatchPage({ videoId, syntheticTrackId, captionLanguage: 'en', cues, ...options });
  const provider = new TranscriptPanelProvider(new SyntheticPanelCollector(page), {
    timeoutMs: budgetMs, now: () => new Date('2026-12-13T10:00:00Z'),
  });
  const controller = new AbortController();
  const pending = provider.acquire(video, policy, controller.signal);
  during?.(page, controller);
  await vi.advanceTimersByTimeAsync(budgetMs + 6_000);
  return { result: await pending, page };
}

const panelIsOpen = (page: SyntheticWatchPage) =>
  page.document.querySelector('ytd-engagement-panel-section-list-renderer')?.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
  || page.document.querySelector('ytd-transcript-renderer:not([hidden])') !== null;

function onRenderedCues(page: SyntheticWatchPage, callback: () => void) {
  new MutationObserver((_, observer) => {
    if (!page.document.querySelector('.segment-text, .cue')) return;
    observer.disconnect();
    callback();
  }).observe(page.document, { childList: true, subtree: true });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('synthetic collector', () => {
  it.each([['timeout', 'timeout'], ['operator stopped the read', 'cancelled']] as const)(
    'rejects a pre-aborted signal (%s) before starting a read', async (reason, status) => {
      const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', playing: true });
      const collector = new SyntheticPanelCollector(page);
      const signal = AbortSignal.abort(reason);
      const listen = vi.spyOn(signal, 'addEventListener');
      const request: PanelReadRequest = {
        type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001', generation: 1, videoId, budgetMs,
      };

      const result = Promise.allSettled([collector.collect(request, signal)]);
      await vi.advanceTimersByTimeAsync(budgetMs);
      expect(await result).toEqual([{ status: 'rejected', reason: expect.any(PanelCollectionError) }]);
      expect(await result).toMatchObject([{ reason: { status } }]);
      expect(listen).not.toHaveBeenCalled();
      expect(page.interactions).toEqual([]);
    },
  );
});

describe('storage contract', () => {
  it('stores and refreshes two fixture track identities for the same video, language and caption type independently', async () => {
    const tracks = [];
    for (const [id, text] of [
      ['french-a', 'Same text.'], ['french-b', 'Same text.'],
      ['french-a', 'Refreshed A.'], ['french-b', 'Refreshed B.'],
    ] as const) {
      const { result } = await read({ syntheticTrackId: id, captionLanguage: 'fr', cues: [{ at: '0:01', text }] });
      if (result.status !== 'success') throw new Error(`Expected success, got ${result.status}`);
      tracks.push(result.track);
    }

    vi.useRealTimers();
    const store = await openCorpusStore({ indexedDB: new IDBFactory() });
    try {
      const jobId = 'synthetic-track-job';
      await store.putChannel(channel);
      await store.createJob({ jobId, channelId, status: 'running', options: { preferredLanguages: ['fr'], refreshCompleted: false } });
      await store.recordDiscoveryPage(jobId, { videos: [catalogVideo(videoId)], expectedRevision: 0,
        expectedCursor: null, cursor: null, complete: true });
      for (const [index, track] of tracks.entries()) {
        if (index > 0) await store.requeueItem(jobId, videoId);
        const saved = await store.saveTranscriptResult(await store.claimItem(jobId, videoId, 'worker', 60_000), track);
        expect(saved.item.trackKey).toBe(track.trackKey);
      }
      expect(await store.listTracksByVideo(videoId)).toHaveLength(2);
      for (const [id, text] of [['french-a', 'Refreshed A.'], ['french-b', 'Refreshed B.']] as const) {
        expect(await store.getTrack(videoId, `panel:${id}`)).toMatchObject({
          contentRevision: 2, language: 'fr', captionType: 'unknown', cues: [{ text }],
        });
      }
    } finally {
      store.close();
    }
  });
});

describe('supported layouts', () => {
  it('reads the modern English panel in order, skipping section headers, and restores the page', async () => {
    const { result, page } = await read({ ui: 'en', trackLabel: 'English (auto-generated)', playing: true, panelDelayMs: 300,
      chapters: [{ beforeIndex: 0, title: 'Introduction' }, { beforeIndex: 3, title: 'Second chapter' }] });
    expect(result).toMatchObject({ status: 'success', evidence: 'visible_panel_read', track: {
      videoId, language: 'en', captionType: 'automatic', trackKey: 'panel:reader-fixture', complete: true, source: 'transcript_panel',
      cues: expectedCues,
    } });
    expect(page.interactions).toEqual(['pause', 'expand description', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it('reads the modern French panel through localized controls with an equivalent result', async () => {
    const { result, page } = await read({ ui: 'fr', trackLabel: 'Anglais (générés automatiquement)', panelDelayMs: 300 });
    expect(result).toMatchObject({ status: 'success', track: { language: 'en', captionType: 'automatic', cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it.each(['en', 'fr'] as const)('reads the legacy panel with a %s interface into the same normalized cues', async ui => {
    const { result, page } = await read({ ui, layout: 'legacy', panelDelayMs: 300 });
    expect(result).toMatchObject({ status: 'success', track: { language: 'en', captionType: 'unknown', cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['disabled first', 'shared target', 'competing first', 'competing last'] as const)(
    'resolves legacy transcript controls with %s', async fixture => {
      const alternateClick = vi.fn();
      const { result, page } = await read({ layout: 'legacy' }, { during: page => {
        const doc = page.document;
        const opener = doc.querySelector('ytd-menu-service-item-renderer[aria-controls]')!;
        const alternate = opener.cloneNode(true) as Element;
        const panel = doc.createElement('ytd-transcript-renderer');
        if (fixture !== 'shared target') {
          panel.id = 'alternate-transcript-panel';
          panel.hidden = true;
          panel.dataset.syntheticVideoId = videoId;
          panel.dataset.syntheticTrackId = 'alternate-track';
          panel.innerHTML = `<ytd-transcript-body-renderer lang="en"><div class="cue-group">
            <div class="cue-group-start-offset">0:09</div><div class="cue">Alternate cue.</div>
          </div></ytd-transcript-body-renderer>`;
          doc.body.append(panel);
          alternate.setAttribute('aria-controls', panel.id);
          alternate.addEventListener('click', event => {
            alternateClick();
            event.stopPropagation();
            panel.hidden = false;
          });
        }
        if (fixture === 'disabled first') alternate.setAttribute('aria-disabled', 'true');
        opener.insertAdjacentElement(fixture === 'competing last' ? 'afterend' : 'beforebegin', alternate);
      } });
      if (fixture.startsWith('competing')) {
        expect(result).toEqual({ status: 'ambiguous' });
        expect(page.interactions).toEqual(['open actions menu']);
      } else {
        expect(result).toMatchObject({ status: 'success', track: { videoId, trackKey: 'panel:reader-fixture', cues: expectedCues } });
        expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
      }
      expect(alternateClick).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['modern', '#expand'], ['legacy', 'ytd-menu-renderer button'],
  ] as const)('skips a disabled %s entry before its enabled counterpart', async (layout, selector) => {
    const disabledClick = vi.fn();
    const { result, page } = await read({ layout }, { during: page => {
      const control = page.document.querySelector(selector)!;
      const disabled = control.cloneNode(true) as Element;
      disabled.setAttribute('aria-disabled', 'true');
      disabled.addEventListener('click', disabledClick);
      control.before(disabled);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(disabledClick).not.toHaveBeenCalled();
    expect(page.interactions).toEqual([layout === 'modern' ? 'expand description' : 'open actions menu', 'open transcript', 'close transcript']);
  });

  it.each(['same root', 'earlier root', 'later root'] as const)('rejects More actions buttons linked to different menus (%s)', async location => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const menu = doc.querySelector('ytd-menu-popup-renderer')!.cloneNode(true) as Element;
      menu.id = 'alternate-actions-menu';
      doc.body.append(menu);
      const actions = doc.querySelector('ytd-menu-renderer button')!;
      const alternate = actions.cloneNode(true) as Element;
      alternate.setAttribute('aria-controls', menu.id);
      if (location === 'same root') actions.after(alternate);
      else {
        const metadata = actions.closest('ytd-video-primary-info-renderer')!;
        const other = metadata.cloneNode(false) as Element;
        const renderer = actions.parentElement!.cloneNode(false) as Element;
        renderer.append(alternate);
        other.append(renderer);
        metadata.insertAdjacentElement(location === 'earlier root' ? 'beforebegin' : 'afterend', other);
      }
    } });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual([]);
  });

  it.each(['hidden', 'style="visibility: hidden"'])('uses the French legacy menu beside %s modern metadata', async attributes => {
    const { result, page } = await read({ layout: 'legacy', ui: 'fr' }, { during: page => {
      page.document.querySelector('ytd-video-primary-info-renderer')!.insertAdjacentHTML('beforebegin',
        `<ytd-watch-metadata ${attributes}></ytd-watch-metadata>`);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it('uses the visible legacy actions button when a hidden metadata root comes first', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const metadata = page.document.querySelector('ytd-video-primary-info-renderer')!;
      const hidden = metadata.cloneNode(true) as HTMLElement;
      hidden.hidden = true;
      metadata.before(hidden);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
  });

  it('uses a visible description inside modern metadata with hidden visibility', async () => {
    const { result, page } = await read({}, { during: page => {
      page.document.querySelector<HTMLElement>('ytd-watch-metadata')!.style.visibility = 'hidden';
      page.document.querySelector<HTMLElement>('ytd-text-inline-expander')!.style.visibility = 'visible';
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it('ignores a hidden section before the transcript section revealed by description expansion', async () => {
    const { result, page } = await read({}, { during: page => {
      page.document.querySelector('ytd-text-inline-expander')!.insertAdjacentHTML('beforebegin',
        '<ytd-video-description-transcript-section-renderer hidden></ytd-video-description-transcript-section-renderer>');
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it.each(['absence before', 'absence after', 'empty before'] as const)('uses the transcript section with a control (%s)', async layout => {
    const { result, page } = await read({}, { during: page => {
      const expander = page.document.querySelector('ytd-text-inline-expander')!;
      const other = page.document.createElement('ytd-video-description-transcript-section-renderer');
      if (layout !== 'empty before') other.innerHTML = '<ytd-message-renderer>Transcript is not available.</ytd-message-renderer>';
      expander.insertAdjacentElement(layout === 'absence after' ? 'afterend' : 'beforebegin', other);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it.each(['disabled opener', 'shared target', 'competing target'] as const)('resolves two rendered transcript sections with a %s', async fixture => {
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const section = doc.querySelector('ytd-video-description-transcript-section-renderer')!;
      section.removeAttribute('hidden');
      section.parentElement!.setAttribute('is-expanded', '');
      const other = section.cloneNode(true) as Element;
      const alternate = other.querySelector('button')!;
      if (fixture === 'competing target') {
        const panel = doc.querySelector('ytd-engagement-panel-section-list-renderer')!.cloneNode() as Element;
        panel.id = 'alternate-transcript-panel';
        doc.body.append(panel);
        alternate.setAttribute('aria-controls', panel.id);
      }
      if (fixture === 'disabled opener') alternate.disabled = true;
      section.parentElement!.before(other);
    } });
    if (fixture === 'competing target') {
      expect(result).toEqual({ status: 'ambiguous' });
      expect(page.interactions).toEqual([]);
    } else {
      expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
      expect(page.interactions).toEqual(['open transcript', 'close transcript']);
    }
  });

  it.each([
    ['alternate target', 'before', 'ambiguous'], ['alternate target', 'after', 'ambiguous'],
    ['same target', 'before', 'success'], ['same target', 'after', 'success'],
    ['absence', 'before', 'success'], ['loading', 'after', 'timeout'], ['barrier', 'after', 'restricted'],
  ] as const)('aggregates %s in a modern metadata root %s the original', async (scenario, order, status) => {
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const metadata = doc.querySelector('ytd-watch-metadata')!;
      const section = metadata.querySelector('ytd-video-description-transcript-section-renderer')!;
      section.removeAttribute('hidden');
      section.parentElement!.setAttribute('is-expanded', '');
      const other = doc.createElement('ytd-watch-metadata');
      const extra = section.cloneNode(true) as Element;
      other.append(extra);
      if (scenario === 'alternate target') {
        const panel = doc.createElement('ytd-transcript-renderer');
        panel.id = 'alternate-transcript-panel';
        panel.hidden = true;
        panel.dataset.syntheticVideoId = videoId;
        panel.dataset.syntheticTrackId = 'alternate-track';
        panel.innerHTML = `<ytd-transcript-body-renderer lang="en"><div class="cue-group">
          <div class="cue-group-start-offset">0:09</div><div class="cue">Alternate cue.</div>
        </div></ytd-transcript-body-renderer>`;
        doc.body.append(panel);
        const opener = extra.querySelector('button')!;
        opener.setAttribute('aria-controls', panel.id);
        opener.addEventListener('click', event => {
          event.stopPropagation();
          panel.hidden = false;
        });
      } else if (scenario !== 'same target') {
        extra.innerHTML = scenario === 'loading' ? '<div role="progressbar"></div>'
          : `<ytd-message-renderer>${scenario === 'barrier' ? 'Private video' : 'Transcript is not available.'}</ytd-message-renderer>`;
      }
      metadata.insertAdjacentElement(order === 'before' ? 'beforebegin' : 'afterend', other);
    } });
    if (status === 'success') {
      expect(result).toMatchObject({ status, track: { videoId, trackKey: 'panel:reader-fixture', cues: expectedCues } });
      expect(page.interactions).toEqual(['open transcript', 'close transcript']);
    } else {
      expect(result).toEqual({ status });
      expect(page.interactions).toEqual([]);
      expect(panelIsOpen(page)).toBe(false);
    }
  });

  it('rejects a visible modern opener alongside a linked legacy actions button', async () => {
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const section = doc.querySelector('ytd-video-description-transcript-section-renderer')!;
      section.removeAttribute('hidden');
      section.parentElement!.setAttribute('is-expanded', '');
      section.closest('ytd-watch-metadata')!.insertAdjacentHTML('afterend', `<ytd-video-primary-info-renderer>
        <ytd-menu-renderer><button aria-controls="alternate-menu">More actions</button></ytd-menu-renderer>
      </ytd-video-primary-info-renderer>`);
      doc.body.insertAdjacentHTML('beforeend', `<ytd-menu-popup-renderer id="alternate-menu" hidden>
        <ytd-menu-service-item-renderer aria-controls="alternate-panel">Show transcript</ytd-menu-service-item-renderer>
      </ytd-menu-popup-renderer><ytd-transcript-renderer id="alternate-panel" hidden></ytd-transcript-renderer>`);
    } });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual([]);
  });

  it('keeps hour-level timestamps, equal seconds and repeated text of a long video', async () => {
    const long = [{ at: '59:59', text: 'Avant.' }, { at: '1:00:00', text: 'Une heure.' }, { at: '1:02:03', text: 'Encore.' },
      { at: '1:02:03', text: 'Encore.' }, { at: '10:00:00', text: 'Dix heures.' }];
    const { result } = await read({ cues: long, captionLanguage: 'fr' }, { video: { videoId, metadata: { language: 'fr', durationMs: 36_000_000 } } });
    expect(result).toMatchObject({ status: 'success', track: { cues: [
      { startMs: 3_599_000, text: 'Avant.' }, { startMs: 3_600_000, text: 'Une heure.' }, { startMs: 3_723_000, text: 'Encore.' },
      { startMs: 3_723_000, text: 'Encore.' }, { startMs: 36_000_000, text: 'Dix heures.' },
    ] } });
  });

  it('does not treat a silent ending before the known duration as incomplete', async () => {
    const { result } = await read({ cues: [{ at: '0:05', text: 'Only an intro is spoken.' }] },
      { video: { videoId, metadata: { language: 'en', durationMs: 3_600_000 } } });
    expect(result).toMatchObject({ status: 'success', track: { complete: true, cues: [{ startMs: 5_000 }] } });
  });

  it('never takes the caption language from the interface language', async () => {
    const { result } = await read({ ui: 'fr', captionLanguage: null });
    expect(result).toMatchObject({ status: 'success', track: { language: 'und', captionType: 'unknown',
      qualityFlags: ['second_resolution', 'unknown_caption_type', 'unknown_language'] } });
  });

  it('pauses only a playing video', async () => {
    const { page } = await read({ playing: false });
    expect(page.interactions).not.toContain('pause');
  });

  it.each(['visible', 'display: none', 'visibility: hidden'])('pauses a playing video only if its control is visible (%s)', async style => {
    const { result, page } = await read({ playing: true }, { during: page => {
      if (style !== 'visible') page.document.querySelector('.ytp-play-button')!.setAttribute('style', style);
    } });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
    expect(page.interactions.filter(action => action === 'pause')).toHaveLength(style === 'visible' ? 1 : 0);
  });
});

describe('completion evidence', () => {
  it('waits for delayed rendering within the budget', async () => {
    const { result } = await read({ renderDelayMs: 1_500, panelDelayMs: 2_000 });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it('reports a timeout when the panel never renders within the budget', async () => {
    const { result, page } = await read({ panelDelayMs: 60_000 });
    expect(result).toEqual({ status: 'timeout' });
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
  });

  it('waits for a loading indicator to clear before reading', async () => {
    const { result } = await read({ loading: { visibleCues: 1, durationMs: 2_000 } });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it('reports a partial panel that keeps loading as incomplete', async () => {
    const { result, page } = await read({ loading: { visibleCues: 1, durationMs: 60_000 } });
    expect(result).toEqual({ status: 'incomplete' });
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each([1, 2])('accounts for two hidden direct rows after general loading (%i rendered)', async count => {
    const { result, page } = await read({ trackLabel: 'English', cues: cues.slice(0, 2),
      loading: { visibleCues: 2, durationMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const list = doc.querySelector('ytd-transcript-segment-list-renderer')!;
        const rows = cues.slice(0, 2).map(({ at, text }) => {
          const row = doc.createElement('transcript-segment-view-model');
          row.hidden = true;
          row.innerHTML = `<div class="ytwTranscriptSegmentViewModelTimestamp">${at}</div><span role="text"></span>`;
          row.querySelector('span')!.textContent = text;
          return row;
        });
        list.insertAdjacentHTML('afterend', `<ytd-menu-popup-renderer>
          <transcript-segment-view-model><div class="ytwTranscriptSegmentViewModelTimestamp">0:09</div>
            <span role="text">Foreign cue.</span></transcript-segment-view-model>
        </ytd-menu-popup-renderer>`);
        list.replaceWith(...rows);
        setTimeout(() => rows.forEach((row, index) => {
          if (index < count) row.hidden = false;
          else row.remove();
        }), 75);
      }),
    });
    if (count === 1) expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { complete: true, cues: expectedCues.slice(0, 2) } });
    expect(panelIsOpen(page)).toBe(false);
  });

  it('does not count pending rows from either of two hidden sources during general loading', () => {
    const panel = document.createElement('ytd-engagement-panel-section-list-renderer');
    panel.innerHTML = `<div role="progressbar"></div>
      <transcript-segment-view-model hidden></transcript-segment-view-model>
      <ytd-transcript-segment-list-renderer hidden><ytd-transcript-segment-renderer></ytd-transcript-segment-renderer>
      </ytd-transcript-segment-list-renderer>`;
    document.body.append(panel);
    try {
      expect(inspectPanel(panel)).toMatchObject({ state: 'loading', partial: false, rows: [] });
    } finally {
      panel.remove();
    }
  });

  it.each(['drops a cue', 'appends a cue', 'restores a cue before appending'] as const)('checks the readable prefix when general loading %s', async change => {
    const loadingCues = [
      { at: '0:01', text: 'First cue.' }, { at: '0:02', text: 'Second cue.' }, { at: '0:03', text: 'Third cue.' },
    ];
    const { result } = await read({ cues: loadingCues, loading: { visibleCues: 2, durationMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const [first, second] = page.document.querySelectorAll('ytd-transcript-segment-renderer');
        if (change !== 'appends a cue') setTimeout(() => second.remove(), 30);
        if (change === 'restores a cue before appending') setTimeout(() => first.after(second), 60);
      }),
    });
    if (change === 'drops a cue') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: loadingCues.map(({ text }, i) => ({
      startMs: (i + 1) * 1_000, endMs: null, text,
    })) } });
  });

  it.each(['disappears', 'returns and fills in', 'fills in place'] as const)(
    'waits for a row with pending text that %s during general loading', async change => {
      const { result, page } = await read({
        cues: [{ at: '0:01', text: 'First cue.' }, { at: '0:02', text: '' }],
        loading: { visibleCues: 2, durationMs: 100 },
      }, {
        during: page => onRenderedCues(page, () => {
          const [first, pending] = page.document.querySelectorAll('ytd-transcript-segment-renderer');
          const text = pending.querySelector('.segment-text')!;
          if (change !== 'fills in place') setTimeout(() => pending.remove(), 30);
          if (change === 'returns and fills in') setTimeout(() => first.after(pending), 200);
          if (change !== 'disappears') setTimeout(() => { text.textContent = 'Second cue.'; }, 300);
        }),
      });
      if (change === 'disappears') expect(result).toEqual({ status: 'incomplete' });
      else expect(result).toMatchObject({ status: 'success', track: { complete: true, cues: [
        { startMs: 1_000, endMs: null, text: 'First cue.' },
        { startMs: 2_000, endMs: null, text: 'Second cue.' },
      ] } });
      expect(panelIsOpen(page)).toBe(false);
    },
  );

  it('loads an outstanding continuation before establishing completion', async () => {
    const { result, page } = await read({ continuation: { cues: [{ at: '13:00', text: 'Loaded later.' }], delayMs: 1_000 } });
    expect(result).toMatchObject({ status: 'success', track: { cues: [...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded later.' }] } });
    expect(page.interactions).toContain('load more cues');
  });

  it.each(['inside the continuation', 'hidden outside it'] as const)('scrolls an available continuation with a loading indicator %s', async position => {
    const { result, page } = await read({ continuation: { cues: [{ at: '13:00', text: 'Loaded later.' }], delayMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const continuation = doc.querySelector('ytd-continuation-item-renderer')!;
        if (position === 'inside the continuation') continuation.innerHTML = '<div role="progressbar"></div>';
        else continuation.insertAdjacentHTML('beforebegin', '<div role="progressbar" style="visibility: hidden"></div>');
      }),
    });
    expect(page.interactions).toContain('load more cues');
    expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded later.' },
    ] } });
  });

  it.each(['replaces', 'appends to'] as const)('checks the readable prefix when loading with a continuation %s it', async change => {
    const { result, page } = await read({
      cues: [{ at: '0:01', text: 'First cue.' }],
      loading: { visibleCues: 1, durationMs: 60_000 },
      continuation: 'stalled',
    }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const first = doc.querySelector('ytd-transcript-segment-renderer')!;
        const next = first.cloneNode(true) as Element;
        next.querySelector('.segment-timestamp')!.textContent = '0:09';
        next.querySelector('.segment-text')!.textContent = 'Later cue.';
        setTimeout(() => {
          if (change === 'replaces') first.replaceWith(next);
          else first.after(next);
          doc.querySelector('tp-yt-paper-spinner')!.remove();
          doc.querySelector('ytd-continuation-item-renderer')!.remove();
        }, 100);
      }),
    });
    expect(page.interactions).not.toContain('load more cues');
    if (change === 'replaces') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      { startMs: 1_000, text: 'First cue.' },
      { startMs: 9_000, text: 'Later cue.' },
    ] } });
  });

  it('withholds completion while a continuation never loads', async () => {
    const { result } = await read({ continuation: 'stalled' });
    expect(result).toEqual({ status: 'incomplete' });
  });

  it.each([
    'attached with growth', 'detached with growth', 'detached without growth',
    'detached with a changed prefix', 'detached permanently',
  ] as const)('checks a scrolled continuation during general loading when the list is %s', async mode => {
    const first = { at: '0:01', text: 'First cue.' };
    const more = { at: '0:09', text: 'Later cue.' };
    const expectSuccess = mode === 'attached with growth' || mode === 'detached with growth';
    const stalls = mode === 'detached without growth' || mode === 'detached permanently';
    const stillOpen = vi.fn();
    const { result, page } = await read({
      cues: [first], continuation: stalls ? 'stalled' : { cues: [more], delayMs: 100 },
    }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const marker = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const loading = doc.createElement('div');
      loading.setAttribute('role', 'progressbar');
      const scroll = marker.scrollIntoView.bind(marker);
      marker.scrollIntoView = () => {
        scroll();
        list.after(loading, marker);
        if (mode !== 'attached with growth') list.remove();
        setTimeout(() => stillOpen(panelIsOpen(page)), 50);
        setTimeout(() => {
          if (mode === 'detached with a changed prefix') list.querySelector('.segment-text')!.textContent = 'Changed cue.';
          if (mode !== 'detached permanently') loading.before(list);
          loading.remove();
          if (stalls) marker.remove();
        }, 150);
      };
    }) });
    expect(result).toMatchObject(expectSuccess ? { status: 'success', track: { cues: [
      { startMs: 1_000, endMs: null, text: first.text }, { startMs: 9_000, endMs: null, text: more.text },
    ] } } : { status: 'incomplete' });
    expect(stillOpen).toHaveBeenCalledExactlyOnceWith(true);
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'load more cues', 'close transcript']);
  });

  it.each(['restores the rows', 'fills an existing row', 'appends a row', 'appends after hiding observed rows'] as const)(
    'checks a continuation during loading when the cue list is hidden and the panel %s', async mode => {
      const appends = mode === 'appends a row' || mode === 'appends after hiding observed rows';
      const { result, page } = await read({ loading: { visibleCues: cues.length, durationMs: 60_000 }, continuation: 'stalled' }, {
        during: page => onRenderedCues(page, () => {
          const doc = page.document;
          const list = doc.querySelector<HTMLElement>('ytd-transcript-segment-list-renderer')!;
          const text = list.querySelector('.segment-text')!;
          const original = text.textContent;
          if (mode === 'fills an existing row') text.textContent = '';
          if (mode === 'appends after hiding observed rows') setTimeout(() => { list.hidden = true; }, 50);
          else list.hidden = true;
          setTimeout(() => {
            if (mode === 'fills an existing row') text.textContent = original;
            if (appends) list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
              <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded later.</div>
            </ytd-transcript-segment-renderer>`);
            list.hidden = false;
            list.querySelector('ytd-continuation-item-renderer')!.remove();
            doc.querySelector('tp-yt-paper-spinner')!.remove();
          }, 100);
        }),
      });
      expect(page.interactions).not.toContain('load more cues');
      if (appends) expect(result).toMatchObject({ status: 'success', track: { cues: [
        ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded later.' },
      ] } });
      else expect(result).toEqual({ status: 'incomplete' });
    },
  );

  it.each(['disappears', 'appends'] as const)('checks for growth after scrolling a continuation that %s after initial loading', async mode => {
    const scroll = vi.fn();
    const { result } = await read({
      loading: { visibleCues: 1, durationMs: 100 },
      continuation: 'stalled',
    }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const marker = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      marker.scrollIntoView = () => {
        const list = marker.parentElement!;
        scroll(list.querySelectorAll('.segment-text').length);
        marker.remove();
        if (mode === 'appends') setTimeout(() => list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
          <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded on demand.</div>
        </ytd-transcript-segment-renderer>`), 100);
      };
    }) });
    expect(scroll).toHaveBeenCalledExactlyOnceWith(expectedCues.length);
    if (mode === 'disappears') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded on demand.' },
    ] } });
  });

  it.each(['restores the rows', 'appends a row'] as const)('preserves pending row positions when scrolling a detached list that %s', async mode => {
    const scroll = vi.fn();
    const { result } = await read({ loading: { visibleCues: cues.length, durationMs: 60_000 }, continuation: 'stalled' }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const list = doc.querySelector<HTMLElement>('ytd-transcript-segment-list-renderer')!;
        const marker = list.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
        list.hidden = true;
        marker.scrollIntoView = () => {
          scroll(list.isConnected);
          if (mode === 'appends a row') list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
            <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded on demand.</div>
          </ytd-transcript-segment-renderer>`);
          list.hidden = false;
          marker.replaceWith(list);
        };
        setTimeout(() => {
          list.replaceWith(marker);
          doc.querySelector('tp-yt-paper-spinner')!.remove();
        }, 100);
      }),
    });
    expect(scroll).toHaveBeenCalledExactlyOnceWith(false);
    if (mode === 'restores the rows') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded on demand.' },
    ] } });
  });

  it.each(['remains hidden', 'is replaced by more cues'] as const)('waits after scrolling a continuation that %s', async completion => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const marker = page.document.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const scroll = marker.scrollIntoView;
      marker.scrollIntoView = () => {
        scroll.call(marker);
        marker.style.display = 'none';
        if (completion === 'is replaced by more cues') setTimeout(() => {
          marker.insertAdjacentHTML('beforebegin', `<ytd-transcript-segment-renderer>
            <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded later.</div>
          </ytd-transcript-segment-renderer>`);
          marker.remove();
        }, 100);
      };
    }) });
    if (completion === 'remains hidden') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded later.' },
    ] } });
    expect(page.interactions.filter(action => action === 'load more cues')).toHaveLength(1);
  });

  it('keeps a hidden continuation in the active source pending without scrolling it', async () => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      page.document.querySelector<HTMLElement>('ytd-continuation-item-renderer')!.style.visibility = 'hidden';
    }) });
    expect(result).toEqual({ status: 'incomplete' });
    expect(page.interactions).not.toContain('load more cues');
  });

  it.each(['direct move', 'detach and reattach'] as const)('keeps a scrolled continuation pending after a %s into a hidden list', async move => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const marker = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const hiddenList = doc.createElement(list.localName);
      hiddenList.hidden = true;
      list.after(hiddenList);
      const scroll = marker.scrollIntoView;
      marker.scrollIntoView = () => {
        scroll.call(marker);
        if (move === 'detach and reattach') marker.remove();
        setTimeout(() => {
          hiddenList.append(marker);
          list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
            <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded later.</div>
          </ytd-transcript-segment-renderer>`);
        }, 100);
      };
    }) });
    expect(result).toEqual({ status: 'incomplete' });
    expect(page.interactions.filter(action => action === 'load more cues')).toHaveLength(1);
  });

  it.each(['moves into a hidden nested panel', 'leaves the panel'] as const)('checks cue growth after a continuation %s', async move => {
    const scrollForeign = vi.fn();
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const panel = doc.querySelector('ytd-engagement-panel-section-list-renderer')!;
      const marker = panel.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const nested = doc.createElement(panel.localName);
      nested.hidden = true;
      const foreign = doc.createElement('ytd-continuation-item-renderer');
      foreign.scrollIntoView = scrollForeign;
      nested.append(foreign);
      panel.append(nested);
      const scroll = marker.scrollIntoView;
      marker.scrollIntoView = () => {
        scroll.call(marker);
        if (move === 'moves into a hidden nested panel') nested.append(marker);
        else marker.remove();
        list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
          <div class="segment-timestamp">13:00</div><div class="segment-text">Loaded later.</div>
        </ytd-transcript-segment-renderer>`);
      };
    }) });
    if (move === 'moves into a hidden nested panel') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'Loaded later.' },
    ] } });
    expect(page.interactions.filter(action => action === 'load more cues')).toHaveLength(1);
    expect(scrollForeign).not.toHaveBeenCalled();
  });

  it.each(['appends later', 'never appends', 'loads twice', 'second load stalls'] as const)('waits for new cues after a continuation is removed and %s', async mode => {
    const { result } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const marker = page.document.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const appendCue = (time: string, text: string) => {
        list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
          <div class="segment-timestamp">${time}</div><div class="segment-text">${text}</div>
        </ytd-transcript-segment-renderer>`);
      };
      marker.scrollIntoView = () => {
        marker.remove();
        if (mode === 'never appends') return;
        setTimeout(() => {
          appendCue('13:00', 'First continuation.');
          if (mode === 'appends later') return;
          const next = page.document.createElement('ytd-continuation-item-renderer');
          next.scrollIntoView = () => {
            next.remove();
            if (mode === 'loads twice') setTimeout(() => appendCue('14:00', 'Second continuation.'), 100);
          };
          list.append(next);
        }, 100);
      };
    }) });
    if (mode === 'never appends' || mode === 'second load stalls') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      ...expectedCues, { startMs: 780_000, endMs: null, text: 'First continuation.' },
      ...(mode === 'loads twice' ? [{ startMs: 840_000, endMs: null, text: 'Second continuation.' }] : []),
    ] } });
  });

  it.each([
    ['modern', false], ['modern', true], ['legacy', false], ['legacy', true],
  ] as const)('checks the %s row boundary when a pending row fills (new row: %s)', async (layout, append) => {
    const { result } = await read({ layout, cues: [cues[0]], continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const marker = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const row = list.firstElementChild!.cloneNode(true) as Element;
      const timestamp = row.querySelector('.segment-timestamp, .cue-group-start-offset')!;
      timestamp.textContent = '';
      marker.before(row);
      marker.scrollIntoView = () => {
        marker.remove();
        setTimeout(() => { timestamp.textContent = '0:01'; }, 100);
        if (append) setTimeout(() => { list.append(row.cloneNode(true)); }, 200);
      };
    }) });
    if (append) expect(result).toMatchObject({ status: 'success', track: { cues: Array(3).fill(expectedCues[0]) } });
    else expect(result).toEqual({ status: 'incomplete' });
  });

  it.each(['removes', 'preserves'] as const)('checks a continuation that %s a readable row after a pending timestamp', async change => {
    const initial = [
      { at: '0:01', text: 'First cue.' }, { at: '', text: 'Pending timestamp.' }, { at: '0:03', text: 'Third cue.' },
    ];
    const later = [{ at: '0:04', text: 'Fourth cue.' }, { at: '0:05', text: 'Fifth cue.' }];
    const { result, page } = await read({ cues: initial, continuation: { cues: later, delayMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const [, pending, third] = doc.querySelectorAll('ytd-transcript-segment-renderer');
        const marker = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
        const loadMore = marker.scrollIntoView.bind(marker);
        marker.scrollIntoView = () => {
          setTimeout(() => {
            pending.querySelector('.segment-timestamp')!.textContent = '0:02';
            if (change === 'removes') third.remove();
          }, 100);
          loadMore();
        };
      }),
    });
    expect(page.interactions).toContain('load more cues');
    if (change === 'removes') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [...initial, ...later].map(({ text }, i) => ({
      startMs: (i + 1) * 1_000, text, endMs: null,
    })) } });
  });

  it.each(['overlaps the first', 'replaces the first before its cues arrive'] as const)('reports incomplete when a second continuation %s', async mode => {
    const scrollSecond = vi.fn();
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const marker = page.document.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const second = page.document.createElement('ytd-continuation-item-renderer');
      second.scrollIntoView = () => {
        scrollSecond();
        second.remove();
      };
      const appendCue = () => list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
        <div class="segment-timestamp">13:00</div><div class="segment-text">First continuation.</div>
      </ytd-transcript-segment-renderer>`);
      const overlapping = mode === 'overlaps the first';
      if (overlapping) marker.after(second);
      marker.scrollIntoView = () => {
        if (overlapping) {
          marker.remove();
          appendCue();
        } else {
          marker.replaceWith(second);
          setTimeout(appendCue, 100);
        }
      };
    }) });
    expect(result).toEqual({ status: 'incomplete' });
    expect(scrollSecond).not.toHaveBeenCalled();
    expect(page.interactions.at(-1)).toBe('close transcript');
  });

  it('keeps a scrolled marker pending when it moves beside the cue list and becomes hidden', async () => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: page => onRenderedCues(page, () => {
      const marker = page.document.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
      const list = marker.parentElement!;
      const scroll = marker.scrollIntoView;
      marker.scrollIntoView = () => {
        scroll.call(marker);
        list.after(marker);
        marker.style.display = 'none';
        setTimeout(() => list.insertAdjacentHTML('beforeend', `<ytd-transcript-segment-renderer>
          <div class="segment-timestamp">13:00</div><div class="segment-text">More cues.</div>
        </ytd-transcript-segment-renderer>`), 100);
      };
    }) });
    expect(result).toEqual({ status: 'incomplete' });
    expect(page.interactions.filter(action => action === 'load more cues')).toHaveLength(1);
  });

  it.each(['replaces the first cue', 'drops a duplicate cue'] as const)('reports incomplete when a continuation %s', async mutation => {
    const first = { at: '0:01', text: 'First cue.' };
    const { result, page } = await read({
      cues: mutation === 'replaces the first cue' ? [first] : [first, first],
      continuation: { cues: [{ at: '0:09', text: 'Loaded on demand.' }], delayMs: 100 },
    }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const continuation = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
        const loadMore = continuation.scrollIntoView.bind(continuation);
        continuation.scrollIntoView = () => {
          setTimeout(() => doc.querySelector('ytd-transcript-segment-renderer')!.remove(), 100);
          loadMore();
        };
      }),
    });
    expect(page.interactions).toContain('load more cues');
    expect(result).toEqual({ status: 'incomplete' });
  });

  it('reports an observed prefix loss even when the pending continuation later restores it', async () => {
    const { result } = await read({ continuation: { cues: [{ at: '13:00', text: 'Loaded later.' }], delayMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const row = page.document.querySelector('ytd-transcript-segment-renderer')!;
        const list = row.parentElement!;
        setTimeout(() => row.remove(), 30);
        setTimeout(() => list.prepend(row), 60);
      }),
    });
    expect(result).toEqual({ status: 'incomplete' });
  });

  it.each(['clears', 'persists'] as const)('loads more cues when an absence message %s', async notice => {
    const first = { at: '0:01', text: 'First cue.' };
    const more = { at: '0:09', text: 'Loaded on demand.' };
    const { result, page } = await read({ cues: [first], continuation: { cues: [more], delayMs: 100 } }, {
      during: page => onRenderedCues(page, () => {
        const doc = page.document;
        const message = doc.createElement('ytd-message-renderer');
        message.textContent = 'Transcript is not available.';
        doc.querySelector('ytd-transcript-renderer')!.append(message);
        if (notice === 'clears') {
          const continuation = doc.querySelector<HTMLElement>('ytd-continuation-item-renderer')!;
          const loadMore = continuation.scrollIntoView;
          continuation.scrollIntoView = () => {
            message.remove();
            loadMore.call(continuation);
          };
        }
      }),
    });
    expect(page.interactions).toContain('load more cues');
    if (notice === 'persists') expect(result).toEqual({ status: 'ambiguous' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      { startMs: 1000, text: first.text }, { startMs: 9000, text: more.text },
    ] } });
  });

  it('defers an absence message during loading even before the first cue', async () => {
    const { result } = await read({ loading: { visibleCues: 0, durationMs: 100 } }, {
      during: page => setTimeout(() => {
        const doc = page.document;
        const message = doc.createElement('ytd-message-renderer');
        message.textContent = 'Transcript is not available.';
        doc.querySelector('ytd-transcript-renderer')!.append(message);
      }, 50),
    });
    expect(result).toEqual({ status: 'ambiguous' });
  });

  it('wakes on an owned search input event before any cues render', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, loading: { visibleCues: 0, durationMs: 60_000 } });
    const outside = page.document.createElement('input');
    outside.type = 'search';
    page.document.body.append(outside);
    const controller = new AbortController();
    const settled = vi.fn();
    const added = vi.spyOn(page.document, 'addEventListener');
    const removed = vi.spyOn(page.document, 'removeEventListener');
    const pending = readTranscriptPanel(page, videoId, controller.signal).then(settled);
    try {
      await vi.advanceTimersByTimeAsync(100);
      const input = page.document.querySelector<HTMLInputElement>('ytd-transcript-search-box-renderer input')!;
      input.value = 'café';
      expect(input.hasAttribute('value')).toBe(false);
      outside.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      const listener = added.mock.calls.filter(([type]) => type === 'input').at(-1);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'incomplete' });
      expect(listener).toBeDefined();
      expect(removed.mock.calls).toContainEqual(listener);
    } finally {
      controller.abort();
      await pending;
    }
  });

  it.each([
    ['visible', 'First'], ['hidden', 'First'],
    ['visible', ' '], ['hidden', ' '],
    ['visible', ''], ['hidden', ''],
  ] as const)('checks a %s search field with value %j', async (visibility, searchTerm) => {
    const first = { at: '0:01', text: 'First.' };
    const second = { at: '0:02', text: 'Second.' };
    const { result } = await read({ search: searchTerm, cues: [first, second] }, {
      during: page => onRenderedCues(page, () => {
        const search = page.document.querySelector<HTMLElement>('ytd-transcript-search-box-renderer')!;
        search.hidden = visibility === 'hidden';
        if (searchTerm !== '') page.document.querySelectorAll('ytd-transcript-segment-renderer')[1].remove();
      }),
    });
    if (searchTerm !== '') expect(result).toEqual({ status: 'incomplete' });
    else expect(result).toMatchObject({ status: 'success', track: { cues: [
      { startMs: 1000, text: first.text }, { startMs: 2000, text: second.text },
    ] } });
  });

  it.each(['No results found.', 'Transcript is not available.'])('prioritizes search over the panel message %j', async message => {
    const { result } = await read({ search: 'café' }, { during: page => onRenderedCues(page, () => {
      const notice = page.document.createElement('ytd-message-renderer');
      notice.textContent = message;
      page.document.querySelector('ytd-transcript-renderer')!.append(notice);
    }) });
    expect(result).toEqual({ status: 'incomplete' });
  });

  it.each([
    ['search', 'incomplete'],
    ['loading', 'incomplete'],
    ['text', 'ambiguous'],
    ['language', 'ambiguous'],
    ['track identity', 'ambiguous'],
    ['timestamp', 'malformed'],
  ])('rechecks a labelled panel when %s changes after its ready snapshot', async (change, status) => {
    const { result } = await read({ trackLabel: 'English (auto-generated)' }, { during: page => {
      const doc = page.document;
      doc.querySelector('ytd-video-description-transcript-section-renderer button')!.addEventListener('click', () => {
        // Register behind the reader's observer in the same mutation delivery.
        queueMicrotask(() => onRenderedCues(page, () => {
          if (change === 'search') doc.querySelector('ytd-transcript-search-box-renderer input')!.setAttribute('value', 'café');
          if (change === 'loading') doc.querySelector('ytd-transcript-renderer')!.append(doc.createElement('yt-content-loading-renderer'));
          if (change === 'text') doc.querySelector('.segment-text')!.textContent = 'New text';
          if (change === 'language') doc.querySelector('ytd-transcript-segment-list-renderer')!.setAttribute('lang', 'en-GB');
          if (change === 'track identity') doc.querySelector('ytd-engagement-panel-section-list-renderer')!
            .setAttribute('data-synthetic-track-id', 'different-track');
          if (change === 'timestamp') doc.querySelector('.segment-timestamp')!.textContent = 'Invalid';
        }));
      });
    } });
    expect(result).toEqual({ status });
  });

  it.each(['modern', 'legacy'] as const)('reads only visible %s cue descendants in order', async layout => {
    const { result } = await read({ layout }, { during: page => onRenderedCues(page, () => {
      page.document.querySelector('.segment-text, .cue')!.innerHTML =
        'Bonjour, <b>café<span hidden>copie</span></b> &amp; <span style="display: none"><b>masqué</b></span><span>thé</span> !';
    }) });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it.each(['modern', 'legacy'] as const)('keeps visible %s cue breaks and contiguous inline fragments', async layout => {
    const { result } = await read({ layout, cues: [{ at: '0:01', text: 'Fixture cue.' }] }, {
      during: page => onRenderedCues(page, () => {
        page.document.querySelector('.segment-text, .cue')!.innerHTML =
          '<b>Bon</b><i>jour</i><br>le<br hidden><br style="display: none"><br style="visibility: hidden">cteur';
      }),
    });
    expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 1_000, text: 'Bonjour lecteur' }] } });
  });

  it('uses computed CSS to skip hidden cue breaks', () => {
    document.body.innerHTML = `<style>.collapsed { display: none; } .invisible { visibility: hidden; }</style>
      <ytd-transcript-renderer data-synthetic-track-id="${syntheticTrackId}"><ytd-transcript-body-renderer><div class="cue-group">
        <div class="cue-group-start-offset">0:01</div>
        <div class="cue">first<br>se<br class="collapsed"><br class="invisible">cond</div>
      </div></ytd-transcript-body-renderer></ytd-transcript-renderer>`;
    try {
      const panel = document.querySelector('ytd-transcript-renderer')!;
      expect(inspectPanel(panel)).toMatchObject({ state: 'ready', transcript: { cues: [{ startMs: 1_000, text: 'first\nsecond' }] } });
    } finally {
      document.body.replaceChildren();
    }
  });

  it.each(['modern', 'legacy'] as const)('reads nested %s cue spans once and retains sibling cue text in order', async layout => {
    const { result } = await read({ layout, cues: [{ at: '0:01', text: 'Fixture cue.' }] }, {
      during: page => onRenderedCues(page, () => {
        const cue = page.document.querySelector('.segment-text, .cue')!;
        const name = cue.className;
        cue.innerHTML = `Bon<span class="${name}">jour<span hidden>copie</span></span>`;
        cue.insertAdjacentHTML('afterend', `<span class="${name}">le<span class="${name}">cteur</span></span>`);
        cue.after(page.document.createTextNode(' '));
      }),
    });
    expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 1_000, text: 'Bonjour lecteur' }] } });
  });

  it.each(['modern', 'legacy'] as const)('reads the one visible %s timestamp and skips its hidden descendants', async layout => {
    const { result } = await read({ layout, cues: [{ at: '0:05', text: 'Visible cue.' }] }, { during: page => onRenderedCues(page, () => {
      const timestamp = page.document.querySelector('.segment-timestamp, .cue-group-start-offset')!;
      const hidden = timestamp.cloneNode() as Element;
      hidden.setAttribute('hidden', '');
      hidden.textContent = '0:50';
      timestamp.before(hidden);
      timestamp.innerHTML = '0:<span hidden>50</span><span style="display: none"><b>59</b></span>05';
    }) });
    expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 5_000, text: 'Visible cue.' }] } });
  });

  it.each(['present', 'delayed', 'missing', 'hidden', 'with a text span in the timestamp', 'around the timestamp'] as const)(
    'excludes timestamps in the expanded view with cue text %s', async fixture => {
      const { result, page } = await read({ trackLabel: 'English', cues: [{ at: '0:01', text: 'Actual cue.' }] }, {
        during: page => onRenderedCues(page, () => {
          const doc = page.document;
          const row = doc.createElement('transcript-segment-view-model');
          row.innerHTML = `
            <div class="ytwTranscriptSegmentViewModelTimestamp">${fixture === 'with a text span in the timestamp'
              ? '<span role="text">0:01</span>' : '0:01'}</div>
            <div class="ytwTranscriptSegmentViewModelTimestampA11yLabel"><span role="text">1 second</span></div>`;
          const cue = doc.createElement('span');
          cue.setAttribute('role', 'text');
          cue.innerHTML = 'Actual <span role="text">cue.<span hidden> Placeholder.</span></span>';
          if (fixture === 'around the timestamp') cue.prepend(...row.children);
          if (fixture === 'hidden') cue.hidden = true;
          if (fixture === 'delayed') setTimeout(() => row.append(cue), 100);
          else if (fixture !== 'missing') row.append(cue);
          doc.querySelector('ytd-transcript-segment-list-renderer')!.replaceWith(row);
        }),
      });
      if (fixture === 'missing' || fixture === 'hidden') expect(result).toEqual({ status: 'incomplete' });
      else expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 1_000, endMs: null, text: 'Actual cue.' }] } });
      expect(panelIsOpen(page)).toBe(false);
    },
  );

  it('rejects a cue with more than one visible timestamp', async () => {
    const { result } = await read({}, { during: page => onRenderedCues(page, () => {
      const timestamp = page.document.querySelector('.segment-timestamp')!;
      const alternate = timestamp.cloneNode() as Element;
      alternate.textContent = '0:50';
      timestamp.after(alternate);
    }) });
    expect(result).toEqual({ status: 'ambiguous' });
  });

  it.each(['same layout', 'legacy layout', 'segment view', 'hidden duplicate', 'hidden duplicate during loading'] as const)('checks the cue source with a %s', async extra => {
    const hiddenDuplicate = extra === 'hidden duplicate' || extra === 'hidden duplicate during loading';
    const options = extra === 'hidden duplicate during loading' ? { loading: { visibleCues: 1, durationMs: 100 } } : {};
    const { result } = await read(options, { during: page => onRenderedCues(page, () => {
      const list = page.document.querySelector('ytd-transcript-segment-list-renderer')!;
      if (extra === 'legacy layout') {
        list.insertAdjacentHTML('beforebegin', `<ytd-transcript-body-renderer lang="fr"><div class="cue-group">
          <div class="cue-group-start-offset">0:50</div><div class="cue">Other cue.</div>
        </div></ytd-transcript-body-renderer>`);
      } else if (extra === 'segment view') {
        list.insertAdjacentHTML('beforebegin', `<transcript-segment-view-model>
          <div class="ytwTranscriptSegmentViewModelTimestamp">0:50</div><span role="text">Other cue.</span>
        </transcript-segment-view-model>`);
      } else {
        const duplicate = list.cloneNode(true) as Element;
        if (hiddenDuplicate) {
          duplicate.setAttribute('hidden', '');
          duplicate.append(page.document.createElement('ytd-continuation-item-renderer'));
        }
        duplicate.setAttribute('lang', 'fr');
        duplicate.querySelector('.segment-text')!.textContent = 'Other cue.';
        list.before(duplicate);
      }
    }) });
    if (hiddenDuplicate) expect(result).toMatchObject({ status: 'success', track: { language: 'en', cues: expectedCues } });
    else expect(result).toEqual({ status: 'ambiguous' });
  });

  it.each([
    ['modern', 'visible'], ['legacy', 'visible'], ['modern', 'hidden'], ['legacy', 'hidden'], ['modern', 'visible descendant'],
  ] as const)('checks a recognized %s cue outside the selected list with %s visibility', async (layout, visibility) => {
    const { result } = await read({ layout }, { during: page => onRenderedCues(page, () => {
      const cue = page.document.querySelector('ytd-transcript-segment-renderer, .cue-group')!;
      const extra = cue.cloneNode(true) as HTMLElement;
      if (visibility !== 'visible') extra.style.visibility = 'hidden';
      if (visibility === 'visible descendant') extra.querySelector<HTMLElement>('.segment-text')!.style.visibility = 'visible';
      cue.parentElement!.before(extra);
    }) });
    if (visibility === 'hidden') expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
    else expect(result).toEqual({ status: 'ambiguous' });
  });

  it.each([
    ['modern', true], ['legacy', true], ['modern', false], ['legacy', false],
  ] as const)('waits for empty %s cue text (fills before deadline: %s)', async (layout, fills) => {
    const { result } = await read({ layout }, { during: page => onRenderedCues(page, () => {
      const text = page.document.querySelector('.segment-text, .cue')!;
      const displayed = text.textContent;
      text.innerHTML = ' <span hidden>Placeholder</span> ';
      if (fills) setTimeout(() => { text.textContent = displayed; }, 1_000);
    }) });
    if (fills) expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
    else expect(result).toEqual({ status: 'incomplete' });
  });

  it('rejects oversized cue text instead of retaining a prefix', async () => {
    const { result } = await read({ cues: [{ at: '0:01', text: 'a'.repeat(65_536) + 'b' }] });
    expect(result).toEqual({ status: 'malformed' });
  });

  it('counts a visible break toward the cue text limit', async () => {
    const { result } = await read({ cues: [{ at: '0:01', text: 'Fixture cue.' }] }, {
      during: page => onRenderedCues(page, () => {
        const cue = page.document.querySelector('.segment-text')!;
        cue.replaceChildren('a'.repeat(65_535), page.document.createElement('br'), 'b');
      }),
    });
    expect(result).toEqual({ status: 'malformed' });
  });

  it.each(['hidden', 'style'] as const)('does not report a selected cue list as complete when a cue is hidden by %s', async attribute => {
    const { result } = await read({}, { during: page => onRenderedCues(page, () => {
      const cue = page.document.querySelector('ytd-transcript-segment-renderer')!;
      cue.setAttribute(attribute, attribute === 'style' ? 'visibility: hidden' : '');
    }) });
    expect(result).toEqual({ status: 'incomplete' });
  });

  it('waits for a cue whose timestamp is still being filled in', async () => {
    const { result } = await read({}, { during: page => new MutationObserver((_, observer) => {
      const timestamp = page.document.querySelector('.segment-timestamp');
      if (!timestamp) return;
      observer.disconnect();
      const displayed = timestamp.textContent;
      timestamp.textContent = '';
      setTimeout(() => { timestamp.textContent = displayed; }, 1_000);
    }).observe(page.document, { childList: true, subtree: true }) });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it('rejects an unreadable timestamp as malformed', async () => {
    const { result } = await read({ cues: [{ at: '0:01', text: 'Fine.' }, { at: '0:0 1', text: 'Broken.' }] });
    expect(result).toEqual({ status: 'malformed' });
  });

  it('preserves localized timestamps with surrounding and colon-adjacent spaces and directional marks', async () => {
    const { result } = await read({ cues: [{ at: ' \u200f१ : ०२ : ०३\u200e ', text: 'Visible cue.' }] });
    expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 3_723_000, text: 'Visible cue.' }] } });
  });
});

describe('missing transcripts', () => {
  it('uses the visible control label, with precedence for an explicit ARIA label', () => {
    const doc = document.implementation.createHTMLDocument('');
    doc.body.innerHTML = `<ytd-watch-metadata><ytd-video-description-transcript-section-renderer>
      <button>Show <span style="display: none">old </span>transcript</button>
    </ytd-video-description-transcript-section-renderer></ytd-watch-metadata>`;
    const button = doc.querySelector('button')!;
    expect(findPanelEntry(doc, () => {})).toEqual({ kind: 'button', element: button });
    button.setAttribute('aria-label', 'Other action');
    expect(findPanelEntry(doc, () => {})).toBeUndefined();
    button.setAttribute('aria-label', 'Afficher la transcription');
    expect(findPanelEntry(doc, () => {})).toEqual({ kind: 'button', element: button });
    button.style.visibility = 'hidden';
    expect(findPanelEntry(doc, () => {})).toBeUndefined();
  });

  it('waits for the transcript control while the expanded description is loading', async () => {
    const { result } = await read({}, { during: page => {
      const doc = page.document;
      const expander = doc.querySelector('ytd-text-inline-expander')!;
      const section = expander.querySelector('ytd-video-description-transcript-section-renderer')!;
      const spinner = doc.createElement('tp-yt-paper-spinner');
      spinner.setAttribute('active', '');
      section.remove();
      expander.append(spinner);
      setTimeout(() => {
        spinner.remove();
        section.removeAttribute('hidden');
        expander.append(section);
      }, 1_000);
    } });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it('times out when the expanded description offers no evidence about captions', async () => {
    const { result } = await read({}, { during: page => {
      page.document.querySelector('ytd-video-description-transcript-section-renderer')!.remove();
    } });
    expect(result).toEqual({ status: 'timeout' });
  });

  it('times out on a legacy transcript item with an unsupported label', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      page.document.addEventListener('click', () => {
        const items = page.document.querySelectorAll('ytd-menu-service-item-renderer');
        if (items.length) items[items.length - 1].textContent = 'Mostrar transcripción';
      }, { once: true });
    } });
    expect(result).toEqual({ status: 'timeout' });
    expect(page.interactions).toEqual(['open actions menu', 'close actions menu']);
  });

  it('classifies explicit transcript absence in the modern description', async () => {
    const { result, page } = await read({ captions: false });
    expect(result).toEqual({ status: 'no_captions' });
    expect(page.interactions).toEqual(['expand description']);
  });

  it('accepts a genuine modern absence notice after an empty metadata root', async () => {
    const { result, page } = await read({ captions: false }, { during: page => {
      page.document.querySelector('ytd-watch-metadata')!.insertAdjacentHTML('beforebegin', '<ytd-watch-metadata></ytd-watch-metadata>');
    } });
    expect(result).toEqual({ status: 'no_captions' });
    expect(page.interactions).toEqual(['expand description']);
  });

  it.each([
    ['en', 'Transcript is not available for this video.'],
    ['fr', "La transcription n'est pas disponible pour cette vidéo."],
  ] as const)('classifies explicit transcript absence inside the expanded modern section (%s)', async (ui, message) => {
    const { result, page } = await read({ ui }, { during: page => {
      const section = page.document.querySelector('ytd-video-description-transcript-section-renderer')!;
      const notice = page.document.createElement('ytd-message-renderer');
      notice.textContent = message;
      section.replaceChildren(notice);
    } });
    expect(result).toEqual({ status: 'no_captions' });
    expect(page.interactions).toEqual(['expand description']);
  });

  describe.each(['expanded', 'standalone', 'beside a description notice'] as const)('%s modern section', layout => {
    it.each([
      ['', 'no_captions'],
      ['<ytd-message-renderer>Still preparing captions.</ytd-message-renderer>', 'timeout'],
      ['<button>Unrecognized control</button>', layout === 'beside a description notice' ? 'timeout' : 'no_captions'],
      ['<button aria-controls="synthetic-transcript-panel" hidden>Preparing transcript</button>', 'no_captions'],
      ['<button aria-controls="synthetic-transcript-panel" aria-hidden="true">Preparing transcript</button>', 'no_captions'],
      ['<div role="progressbar"></div>', 'timeout'],
      ['<ytd-message-renderer>Private video</ytd-message-renderer><div role="progressbar"></div>', 'restricted'],
      ['keep control', 'success'],
    ])('rechecks modern section absence alongside %j', async (extra, status) => {
      const { result } = await read({}, { during: page => {
        const section = page.document.querySelector('ytd-video-description-transcript-section-renderer')!;
        if (layout === 'standalone') {
          section.closest('ytd-text-inline-expander')!.replaceWith(section);
          section.removeAttribute('hidden');
        }
        const noticePosition = layout === 'beside a description notice' ? 'afterend' : 'beforeend';
        section.insertAdjacentHTML(noticePosition, '<ytd-message-renderer>Transcript is not available.</ytd-message-renderer>');
        if (extra !== 'keep control') {
          section.querySelector('button')!.remove();
          section.insertAdjacentHTML('beforeend', extra);
        }
      } });
      expect(result.status).toBe(status);
    });
  });

  it.each(['standalone', 'expanded'] as const)('waits for a delayed transcript label in the %s modern section', async layout => {
    const { result, page } = await read({}, { during: page => {
      const section = page.document.querySelector('ytd-video-description-transcript-section-renderer')!;
      const expander = section.closest('ytd-text-inline-expander')!;
      if (layout === 'standalone') expander.replaceWith(section);
      else expander.setAttribute('is-expanded', '');
      section.removeAttribute('hidden');
      const button = section.querySelector('button')!;
      button.setAttribute('aria-label', 'Preparing transcript');
      button.textContent = 'Preparing transcript';
      section.insertAdjacentHTML('beforeend', '<ytd-message-renderer>Transcript is not available.</ytd-message-renderer>');
      setTimeout(() => {
        section.querySelector('ytd-message-renderer')!.remove();
        button.setAttribute('aria-label', 'Show transcript');
        button.textContent = 'Show transcript';
      }, 20);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open transcript', 'close transcript']);
  });

  it('does not conclude that captions are missing before the description has rendered', async () => {
    const doc = document.implementation.createHTMLDocument('');
    doc.body.innerHTML = `<ytd-watch-flexy video-id="${videoId}"><ytd-watch-metadata></ytd-watch-metadata></ytd-watch-flexy>`;
    const controller = new AbortController();
    const outcome = readTranscriptPanel({ document: doc, href: () => `https://www.youtube.com/watch?v=${videoId}` }, videoId, controller.signal);
    let settled: unknown = null;
    void outcome.then(value => { settled = value; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBeNull();
    const expander = doc.createElement('ytd-text-inline-expander');
    expander.setAttribute('is-expanded', '');
    const message = doc.createElement('ytd-message-renderer');
    message.textContent = 'Transcript is not available for this video.';
    expander.append(message);
    doc.querySelector('ytd-watch-metadata')!.append(expander);
    expect(await outcome).toEqual({ status: 'no_captions' });
  });

  it('classifies explicit transcript absence in the legacy actions menu', async () => {
    const { result, page } = await read({ captions: false, layout: 'legacy', ui: 'fr' });
    expect(result).toEqual({ status: 'no_captions' });
    expect(page.interactions).toEqual(['open actions menu']);
  });

  it.each([
    ['existing panel', 'ambiguous'],
    ['delayed panel', 'ambiguous'],
    ['unrelated target', 'no_captions'],
  ] as const)('checks a legacy absence notice against a modern opener (%s)', async (scenario, status) => {
    const { result, page } = await read({ captions: false, layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const panel = doc.querySelector('ytd-transcript-renderer')!;
      if (scenario === 'delayed panel') panel.remove();
      doc.querySelector('ytd-menu-renderer button')!.addEventListener('click', () => {
        doc.querySelector('ytd-watch-flexy')!.insertAdjacentHTML('beforeend', `
          <ytd-watch-metadata><ytd-video-description-transcript-section-renderer>
            <button aria-controls="${scenario === 'unrelated target' ? 'synthetic-actions-menu' : panel.id}">Show transcript</button>
          </ytd-video-description-transcript-section-renderer></ytd-watch-metadata>`);
        if (scenario === 'delayed panel') setTimeout(() => doc.body.append(panel), 40);
      });
    } });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual(['open actions menu']);
  });

  it.each([
    ['shared target', 'success'],
    ['competing target', 'ambiguous'],
    ['competing target with loading', 'timeout'],
    ['competing target with restriction', 'restricted'],
  ] as const)('handles a late modern opener with a %s during the legacy menu click', async (scenario, status) => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const panel = doc.querySelector('ytd-transcript-renderer')!;
      const popup = doc.querySelector('ytd-menu-popup-renderer')!;
      const alternate = panel.cloneNode() as Element;
      alternate.id = 'alternate-transcript-panel';
      doc.body.append(alternate);
      doc.querySelector('ytd-menu-renderer button')!.addEventListener('click', () => {
        doc.querySelector('ytd-watch-flexy')!.insertAdjacentHTML('beforeend', `
          <ytd-watch-metadata><ytd-video-description-transcript-section-renderer>
            <button aria-controls="${scenario === 'shared target' ? panel.id : alternate.id}">Show transcript</button>
          </ytd-video-description-transcript-section-renderer></ytd-watch-metadata>`);
        if (scenario === 'competing target with loading') popup.insertAdjacentHTML('beforeend', '<div role="progressbar"></div>');
        if (scenario === 'competing target with restriction') popup.insertAdjacentHTML('beforeend',
          '<ytd-message-renderer>This video is private.</ytd-message-renderer>');
      });
    } });
    if (status === 'success') {
      expect(result).toMatchObject({ status, track: { videoId, cues: expectedCues } });
      expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
    } else {
      expect(result).toEqual({ status });
      expect(page.interactions).toEqual(['open actions menu', ...(status === 'timeout' ? ['close actions menu'] : [])]);
    }
    expect(panelIsOpen(page)).toBe(false);
  });

  it('uses the legacy transcript control despite foreign panel metadata claiming absence', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      page.document.querySelector('ytd-watch-flexy')!.insertAdjacentHTML('afterbegin', `
        <ytd-engagement-panel-section-list-renderer><ytd-watch-metadata>
          <ytd-text-inline-expander is-expanded>
            <ytd-message-renderer>Transcript is not available.</ytd-message-renderer>
          </ytd-text-inline-expander>
        </ytd-watch-metadata></ytd-engagement-panel-section-list-renderer>`);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
  });

  it.each(['modern metadata', 'linked legacy menu'] as const)('ignores a foreign panel loading indicator inside %s', async surface => {
    const layout = surface === 'modern metadata' ? 'modern' : 'legacy';
    const { result, page } = await read({ layout }, { during: page => {
      const owner = page.document.querySelector(layout === 'modern' ? 'ytd-watch-metadata' : 'ytd-menu-popup-renderer')!;
      owner.insertAdjacentHTML('beforeend', `
        <ytd-engagement-panel-section-list-renderer><div role="progressbar"></div></ytd-engagement-panel-section-list-renderer>`);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual([layout === 'modern' ? 'expand description' : 'open actions menu', 'open transcript', 'close transcript']);
  });

  it.each(['modern', 'legacy'] as const)('ignores a foreign panel control alongside confirmed %s absence', async layout => {
    const { result, page } = await read({ captions: false, layout }, { during: page => {
      const doc = page.document;
      if (layout === 'modern') {
        doc.querySelector('ytd-text-inline-expander')!.insertAdjacentHTML('beforeend', `
          <ytd-video-description-transcript-section-renderer>
            <ytd-engagement-panel-section-list-renderer><button>Other control</button></ytd-engagement-panel-section-list-renderer>
          </ytd-video-description-transcript-section-renderer>`);
      } else {
        doc.querySelector('ytd-menu-popup-renderer')!.insertAdjacentHTML('beforeend', `
          <ytd-engagement-panel-section-list-renderer>
            <ytd-menu-service-item-renderer aria-controls="pending-panel">Other control</ytd-menu-service-item-renderer>
          </ytd-engagement-panel-section-list-renderer>`);
      }
    } });
    expect(result).toEqual({ status: 'no_captions' });
    expect(page.interactions).toEqual([layout === 'modern' ? 'expand description' : 'open actions menu']);
  });

  it.each([
    ['no notice', 'success'],
    ['visible control', 'success'],
    ['delayed target', 'success'],
    ['hidden control', 'no_captions'],
    ['ARIA-hidden control', 'no_captions'],
    ['unrelated menu', 'no_captions'],
    ['unrelated target', 'no_captions'],
  ] as const)('handles a delayed legacy transcript label with %s', async (scenario, status) => {
    const { result, page } = await read({ layout: 'legacy', ui: 'fr' }, { during: page => {
      const doc = page.document;
      const popup = doc.querySelector('ytd-menu-popup-renderer')!;
      const item = popup.querySelector('ytd-menu-service-item-renderer[aria-controls]')!;
      const label = item.textContent;
      const target = doc.getElementById(item.getAttribute('aria-controls')!)!;
      item.textContent = 'Préparation de la transcription';
      if (scenario === 'delayed target') target.remove();
      if (scenario === 'hidden control') item.setAttribute('hidden', '');
      if (scenario === 'ARIA-hidden control') item.setAttribute('aria-hidden', 'true');
      if (scenario === 'unrelated menu') {
        const otherMenu = doc.createElement('ytd-menu-popup-renderer');
        otherMenu.append(item);
        popup.append(otherMenu);
      }
      if (scenario === 'unrelated target') item.setAttribute('aria-controls', popup.id);
      const notice = doc.createElement('ytd-message-renderer');
      notice.textContent = "La transcription n'est pas disponible.";
      if (scenario !== 'no notice') popup.append(notice);
      doc.addEventListener('click', () => setTimeout(() => {
        item.textContent = label;
        if (scenario === 'delayed target') doc.body.append(target);
        notice.remove();
      }, 40), { once: true });
    } });
    if (status === 'success') {
      expect(result).toMatchObject({ status, track: { videoId, cues: expectedCues } });
      expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
    } else {
      expect(result).toEqual({ status });
      expect(page.interactions).toEqual(['open actions menu']);
    }
  });

  it.each([
    '<ytd-message-renderer>Transcript is not available for this video.</ytd-message-renderer>',
    '<ytd-menu-service-item-renderer>Show transcript</ytd-menu-service-item-renderer>',
    '<ytd-message-renderer>This is a members-only video.</ytd-message-renderer>',
  ])('ignores a preexisting unrelated popup containing %s while waiting for the linked legacy menu', async content => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const unrelated = doc.createElement('ytd-menu-popup-renderer');
      unrelated.innerHTML = content;
      doc.querySelector('ytd-watch-flexy')!.prepend(unrelated);
      const actions = doc.querySelector('ytd-menu-renderer button')!;
      doc.addEventListener('click', () => {
        const popup = doc.getElementById(actions.getAttribute('aria-controls')!)!;
        popup.setAttribute('hidden', '');
        setTimeout(() => popup.removeAttribute('hidden'), 100);
      }, { once: true });
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
    expect(page.document.querySelector('ytd-watch-flexy ytd-menu-popup-renderer')?.innerHTML).toBe(content);
  });

  it.each(['missing', 'duplicate', 'already open', 'replaced'] as const)('rejects a legacy actions menu with %s ownership', async state => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const actions = doc.querySelector('ytd-menu-renderer button')!;
      const popup = doc.getElementById(actions.getAttribute('aria-controls')!)!;
      if (state === 'missing') actions.removeAttribute('aria-controls');
      else if (state === 'duplicate') popup.after(popup.cloneNode(true));
      else if (state === 'already open') popup.removeAttribute('hidden');
      else doc.addEventListener('click', () => popup.replaceWith(popup.cloneNode(true)), { once: true });
    } });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual(state === 'replaced' ? ['open actions menu'] : []);
  });

  it.each(['menu', 'panel'] as const)('opens a linked legacy %s initially hidden by CSS', async surface => {
    const selector = surface === 'menu' ? 'ytd-menu-popup-renderer' : 'ytd-transcript-renderer';
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const element = doc.querySelector<HTMLElement>(selector)!;
      element.style.visibility = 'hidden';
      element.removeAttribute('hidden');
      if (surface === 'menu') {
        doc.querySelector('ytd-menu-renderer button')!.addEventListener('click', () => element.style.removeProperty('visibility'));
      } else {
        onRenderedCues(page, () => element.style.removeProperty('visibility'));
      }
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', 'close transcript']);
  });

  it.each([
    ['menu', 'visible'], ['menu', 'visible descendant'], ['panel', 'visible'], ['panel', 'visible descendant'],
  ] as const)('refuses a linked legacy %s that is already %s', async (surface, visibility) => {
    const { result, page } = await read({ layout: 'legacy', preopened: surface === 'panel' }, { during: page => {
      const element = page.document.querySelector<HTMLElement>(surface === 'menu' ? 'ytd-menu-popup-renderer' : 'ytd-transcript-renderer')!;
      element.removeAttribute('hidden');
      if (visibility === 'visible descendant') {
        element.style.visibility = 'hidden';
        element.insertAdjacentHTML('afterbegin', '<div style="visibility: visible">Already open</div>');
      }
    } });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual([]);
  });

  it.each(['modern', 'legacy'] as const)('skips notices without rendered text before the visible %s absence', async layout => {
    const { result } = await read({ captions: false, layout }, {
      during: page => {
        const doc = page.document;
        doc.addEventListener('click', () => {
          const container = doc.querySelector(layout === 'modern' ? 'ytd-text-inline-expander' : 'tp-yt-paper-listbox')!;
          container.insertAdjacentHTML('afterbegin', `
            <ytd-message-renderer style="visibility: hidden">Other notice.</ytd-message-renderer>
            <ytd-message-renderer> <span hidden>Other notice.</span></ytd-message-renderer>
          `);
        }, { once: true });
      },
    });
    expect(result).toEqual({ status: 'no_captions' });
  });

  it.each(['absence message', 'old button'] as const)('rechecks a description %s after the mutation that made it visible', async stale => {
    const staleClick = vi.fn();
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const section = doc.querySelector('ytd-video-description-transcript-section-renderer')!;
      const button = section.querySelector('button')!;
      doc.addEventListener('click', () => {
        const placeholder = doc.createElement('ytd-message-renderer');
        placeholder.textContent = 'Transcript is not available.';
        const old = stale === 'absence message' ? placeholder : button.cloneNode(true) as HTMLButtonElement;
        const oldSection = stale === 'absence message' ? old : section.cloneNode() as Element;
        if (stale === 'old button') oldSection.append(old);
        old.addEventListener('click', staleClick);
        section.remove();
        queueMicrotask(() => {
          // Observe behind the reader in the same mutation delivery.
          new MutationObserver((_, observer) => {
            observer.disconnect();
            oldSection.replaceWith(section);
          }).observe(doc, { childList: true, subtree: true });
          doc.querySelector('ytd-text-inline-expander')!.append(oldSection);
        });
      }, { once: true });
    } });
    expect(staleClick).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it('rechecks an absence message replaced by cues in the same panel mutation delivery', async () => {
    const { result } = await read({ panelMessage: 'Transcript is not available.', panelDelayMs: 100 }, {
      during: page => {
        const doc = page.document;
        doc.querySelector('ytd-video-description-transcript-section-renderer button')!.addEventListener('click', () => {
          queueMicrotask(() => new MutationObserver((_, observer) => {
            const notice = doc.querySelector('ytd-transcript-renderer ytd-message-renderer');
            if (!notice) return;
            observer.disconnect();
            notice.insertAdjacentHTML('afterend', `<ytd-transcript-segment-list-renderer lang="en">
              <ytd-transcript-segment-renderer><div class="segment-timestamp">0:01</div>
              <div class="segment-text">Now available.</div></ytd-transcript-segment-renderer>
            </ytd-transcript-segment-list-renderer>`);
            notice.remove();
          }).observe(doc, { childList: true, subtree: true }));
        });
      },
    });
    expect(result).toMatchObject({ status: 'success', track: { cues: [{ startMs: 1_000, text: 'Now available.' }] } });
  });

  it.each(['modern', 'legacy'] as const)('waits for a late %s control when only hidden text claims absence', async layout => {
    const { result } = await read({ layout }, {
      during: page => {
        const doc = page.document;
        doc.addEventListener('click', () => {
          const entry = layout === 'modern'
            ? doc.querySelector('ytd-video-description-transcript-section-renderer')!
            : doc.querySelector('ytd-menu-service-item-renderer[aria-controls]')!;
          const message = doc.createElement('ytd-message-renderer');
          message.innerHTML = 'Still preparing captions.<span hidden>Transcript is not available.</span>';
          entry.replaceWith(message);
          setTimeout(() => message.replaceWith(entry), 100);
        }, { once: true });
      },
    });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it.each([
    ['Transcript is not available for this video.', 'no_captions'],
    ["La transcription n'est pas disponible.", 'no_captions'],
    ['Transcript is not available while captions are being prepared.', 'ambiguous'],
    ['Something went wrong.', 'ambiguous'],
  ])('classifies the panel message %j', async (panelMessage, status) => {
    const { result, page } = await read({ panelMessage });
    expect(result).toEqual({ status });
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['hidden text', 'visible descendant'] as const)('checks a panel notice with %s alongside ready cues', async visibility => {
    const { result } = await read({}, {
      during: page => onRenderedCues(page, () => {
        page.document.querySelector('ytd-transcript-renderer')!.insertAdjacentHTML('beforeend', `
          <ytd-message-renderer style="visibility: hidden">
            <span style="visibility: ${visibility === 'visible descendant' ? 'visible' : 'inherit'}">Other notice.</span>
          </ytd-message-renderer>
        `);
      }),
    });
    expect(result).toMatchObject(visibility === 'hidden text'
      ? { status: 'success', track: { cues: expectedCues } }
      : { status: 'ambiguous' });
  });
});

describe('identity and navigation', () => {
  function hiddenWatch(doc: Document): HTMLElement {
    const watch = doc.createElement('ytd-watch-flexy');
    watch.setAttribute('video-id', 'EXAMPLE0002');
    watch.style.visibility = 'hidden';
    return watch;
  }

  it('uses the visible watch view and its player despite a hidden earlier view', async () => {
    const pauseVisible = vi.fn();
    const pauseHidden = vi.fn();
    const { result } = await read({ playing: true, trackLabel: 'English (auto-generated)' }, {
      during: page => {
        const doc = page.document;
        const watch = doc.querySelector('ytd-watch-flexy')!;
        watch.querySelector('.ytp-play-button')!.addEventListener('click', pauseVisible);
        const hiddenWatch = watch.cloneNode(true) as Element;
        hiddenWatch.setAttribute('video-id', 'EXAMPLE0002');
        hiddenWatch.setAttribute('style', 'visibility: hidden');
        hiddenWatch.querySelector('.ytp-play-button')!.addEventListener('click', pauseHidden);
        watch.before(hiddenWatch);
      },
    });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(pauseVisible).toHaveBeenCalledOnce();
    expect(pauseHidden).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'still visible'] as const)('rejects a second visible video with the old view %s and an unchanged URL', async oldView => {
    const { result, page } = await read({}, {
      during: page => onRenderedCues(page, () => {
        const watch = page.document.querySelector('ytd-watch-flexy')!;
        if (oldView === 'hidden') watch.setAttribute('hidden', '');
        watch.insertAdjacentHTML('afterend', '<ytd-watch-flexy video-id="EXAMPLE0002"></ytd-watch-flexy>');
      }),
    });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(panelIsOpen(page)).toBe(true);
    expect(page.interactions).not.toContain('close transcript');
  });

  it.each(['modern', 'legacy'] as const)('waits for the linked panel when a foreign %s panel arrives first', async layout => {
    const closeForeign = vi.fn();
    const foreign = new SyntheticWatchPage({ videoId, syntheticTrackId, layout, preopened: true, captionLanguage: 'en',
      cues: [{ at: '0:01', text: 'Stale text.' }] });
    const panel = foreign.document.querySelector('ytd-engagement-panel-section-list-renderer, ytd-transcript-renderer')!;
    panel.removeAttribute('id');
    panel.querySelector('button')!.addEventListener('click', closeForeign);
    const { result, page } = await read({ panelDelayMs: 60 }, { during: page => setTimeout(() => {
      page.document.body.prepend(panel);
    }, 20) });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
    expect(closeForeign).not.toHaveBeenCalled();
    expect(panel.parentElement).toBe(page.document.body);
  });

  it.each(['ytd-engagement-panel-section-list-renderer', 'ytd-transcript-renderer', 'ytd-menu-popup-renderer'])(
    'excludes cues and controls in a nested %s surface', async tag => {
      const closeForeign = vi.fn((event: Event) => event.stopPropagation());
      const { result, page } = await read({ trackLabel: 'English' }, { during: page => onRenderedCues(page, () => {
        const list = page.document.querySelector('ytd-transcript-segment-list-renderer')!;
        const body = list.parentElement!;
        list.outerHTML = `<transcript-segment-view-model>
          <div class="ytwTranscriptSegmentViewModelTimestamp">0:01</div><span role="text">Owned cue.</span>
        </transcript-segment-view-model>`;
        body.insertAdjacentHTML('beforeend', `<${tag} visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"
          data-synthetic-video-id="EXAMPLE0002" data-synthetic-track-id="foreign-track">
          <button aria-label="Close transcript"></button>
          <transcript-segment-view-model>
            <div class="ytwTranscriptSegmentViewModelTimestamp">0:02</div><span role="text">Foreign cue.</span>
          </transcript-segment-view-model>
        </${tag}>`);
        body.lastElementChild!.querySelector('button')!.addEventListener('click', closeForeign);
        body.append(body.querySelector(':scope > button')!);
      }) });
      expect.soft(result).toMatchObject({ status: 'success', track: {
        videoId, trackKey: `panel:${syntheticTrackId}`, cues: [{ startMs: 1000, endMs: null, text: 'Owned cue.' }],
      } });
      expect.soft(closeForeign).not.toHaveBeenCalled();
      expect.soft(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
    },
  );

  it.each(['ytd-engagement-panel-section-list-renderer', 'ytd-menu-popup-renderer'])(
    'ignores notices, track metadata, loading and search evidence from a nested %s', async tag => {
    const scrollForeign = vi.fn();
    const { result, page } = await read({ trackLabel: 'English (auto-generated)' }, { during: page => onRenderedCues(page, () => {
      const body = page.document.querySelector('ytd-transcript-renderer')!;
      body.insertAdjacentHTML('beforeend', `<div role="textbox"><${tag}
        data-synthetic-video-id="EXAMPLE0002" data-synthetic-track-id="foreign-track">
        <ytd-message-renderer>This is a members-only video.</ytd-message-renderer>
        <yt-playability-error-supported-renderers>Sign in.</yt-playability-error-supported-renderers>
        <input type="search" value="foreign filter">
        <yt-content-loading-renderer></yt-content-loading-renderer>
        <ytd-continuation-item-renderer></ytd-continuation-item-renderer>
        <ytd-transcript-footer-renderer>French (auto-translated)</ytd-transcript-footer-renderer>
        <ytd-transcript-body-renderer lang="fr"><div class="cue-group">
          <div class="cue-group-start-offset">0:07</div><div class="cue">Foreign cue.</div>
        </div></ytd-transcript-body-renderer>
      </${tag}></div>`);
      body.querySelector<HTMLElement>('ytd-continuation-item-renderer')!.scrollIntoView = scrollForeign;
      body.querySelector('.segment-text')!.insertAdjacentHTML('beforeend', `<${tag}>
        <span class="segment-timestamp">0:07</span><span class="segment-text">Foreign text.</span>
      </${tag}>`);
    }) });
    expect(result).toMatchObject({ status: 'success', track: { videoId, language: 'en', captionType: 'automatic', cues: expectedCues } });
    expect(scrollForeign).not.toHaveBeenCalled();
    expect(page.interactions.at(-1)).toBe('close transcript');
  });

  it.each(['player', 'pause control'] as const)('ignores a foreign %s inside a legacy menu', async element => {
    const pausedForeign = vi.fn(event => event.stopPropagation());
    const pausedOwned = vi.fn();
    const { result, page } = await read({ playing: true }, { during: page => {
      const player = page.document.querySelector('.html5-video-player')!;
      player.querySelector('.ytp-play-button')!.addEventListener('click', pausedOwned);
      const menu = page.document.createElement('ytd-menu-popup-renderer');
      const button = page.document.createElement('button');
      button.className = 'ytp-play-button';
      button.textContent = 'Foreign pause';
      button.addEventListener('click', pausedForeign);
      if (element === 'player') {
        const foreignPlayer = page.document.createElement('div');
        foreignPlayer.className = 'html5-video-player playing-mode';
        foreignPlayer.append(button);
        menu.append(foreignPlayer);
        player.parentElement!.before(menu);
      } else {
        menu.append(button);
        player.prepend(menu);
      }
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(pausedForeign).not.toHaveBeenCalled();
    expect(pausedOwned).toHaveBeenCalledOnce();
    expect(page.interactions).toEqual(['pause', 'expand description', 'open transcript', 'close transcript']);
  });

  it.each(['player', 'pause control'] as const)('ignores a visible %s in a nested watch view', async element => {
    const foreignClick = vi.fn((event: Event) => event.stopPropagation());
    const ownedClick = vi.fn();
    const { result, page } = await read({ playing: true }, { during: page => {
      const doc = page.document;
      const player = doc.querySelector('.html5-video-player')!;
      player.querySelector('.ytp-play-button')!.addEventListener('click', ownedClick);
      const foreign = hiddenWatch(doc);
      foreign.innerHTML = element === 'player'
        ? '<div class="html5-video-player playing-mode" style="visibility: visible"><button class="ytp-play-button"></button></div>'
        : '<button class="ytp-play-button" style="visibility: visible"></button>';
      foreign.querySelector('button')!.addEventListener('click', foreignClick);
      if (element === 'player') player.before(foreign);
      else player.prepend(foreign);
    } });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect.soft(foreignClick).not.toHaveBeenCalled();
    expect(ownedClick).toHaveBeenCalledOnce();
    expect(page.interactions).toEqual(['pause', 'expand description', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['modern', 'legacy'] as const)('ignores a visible %s transcript opener in a nested watch view', async layout => {
    const foreignClick = vi.fn((event: Event) => event.stopPropagation());
    const { result, page } = await read({ layout }, { during: page => {
      const doc = page.document;
      const opener = doc.querySelector(layout === 'modern'
        ? 'ytd-video-description-transcript-section-renderer button' : 'ytd-menu-service-item-renderer[aria-controls]')!;
      const foreign = hiddenWatch(doc);
      const foreignOpener = opener.cloneNode(true) as HTMLElement;
      foreignOpener.style.visibility = 'visible';
      foreignOpener.addEventListener('click', foreignClick);
      foreign.append(foreignOpener);
      opener.before(foreign);
    } });
    expect.soft(foreignClick).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual([layout === 'modern' ? 'expand description' : 'open actions menu',
      'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it('ignores a visible close control in a nested watch view inside the linked panel', async () => {
    const foreignClick = vi.fn((event: Event) => event.stopPropagation());
    const { result, page } = await read({}, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const close = doc.querySelector('button[aria-label="Close transcript"]')!;
      const foreign = hiddenWatch(doc);
      foreign.innerHTML = '<button aria-label="Close transcript" style="visibility: visible"></button>';
      foreign.querySelector('button')!.addEventListener('click', foreignClick);
      close.before(foreign);
    }) });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect.soft(foreignClick).not.toHaveBeenCalled();
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['missing link', 'duplicate target'] as const)('rejects a transcript control with a %s', async fault => {
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const control = doc.querySelector('ytd-video-description-transcript-section-renderer button')!;
      if (fault === 'missing link') control.removeAttribute('aria-controls');
      else doc.body.append(doc.getElementById(control.getAttribute('aria-controls')!)!.cloneNode());
    } });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual(['expand description']);
  });

  it.each(['removed before opening', 'moved outside the watch after opening', 'moved into a nested watch view after opening'] as const)(
    'leaves the panel open when its opener is %s', async change => {
      const { result, page } = await read({ panelDelayMs: 100 }, { during: page => {
        const doc = page.document;
        const control = doc.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer button')!;
        if (change === 'removed before opening') {
          setTimeout(() => control.remove(), 50);
        } else if (change === 'moved outside the watch after opening') {
          onRenderedCues(page, () => doc.body.append(control));
        } else {
          onRenderedCues(page, () => {
            const foreign = hiddenWatch(doc);
            control.before(foreign);
            foreign.append(control);
            control.style.visibility = 'visible';
          });
        }
      } });
      expect(result).toEqual({ status: 'ambiguous' });
      expect(page.interactions).toEqual(['expand description', 'open transcript']);
      expect(panelIsOpen(page)).toBe(true);
    },
  );

  it('leaves the linked legacy panel open when its actions metadata moves into a nested watch view', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => onRenderedCues(page, () => {
      const doc = page.document;
      const metadata = doc.querySelector<HTMLElement>('ytd-video-primary-info-renderer')!;
      const foreign = hiddenWatch(doc);
      metadata.before(foreign);
      foreign.append(metadata);
      metadata.style.visibility = 'visible';
    }) });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript']);
    expect(panelIsOpen(page)).toBe(true);
  });

  it.each([null, 'EXAMPLE0002'])('rejects an open linked panel with provenance %j', async provenance => {
    const { result, page } = await read({}, { during: page => onRenderedCues(page, () => {
      const panel = page.document.querySelector('ytd-engagement-panel-section-list-renderer')!;
      if (provenance === null) panel.removeAttribute('data-synthetic-video-id');
      else panel.setAttribute('data-synthetic-video-id', provenance);
    }) });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
    expect(panelIsOpen(page)).toBe(true);
  });

  it('rejects a labelled panel if the confirmed video identity disappears', async () => {
    const { result, page } = await read({ trackLabel: 'English (auto-generated)', panelDelayMs: 1_000 }, {
      during: page => setTimeout(() => {
        page.document.querySelector('ytd-watch-flexy')!.removeAttribute('video-id');
      }, 500),
    });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
  });

  it('checks identity again before interacting when a wait has already resolved', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, playing: true, trackLabel: 'English (auto-generated)' });
    const pending = readTranscriptPanel(page, videoId, new AbortController().signal);
    page.document.querySelector('ytd-watch-flexy')!.removeAttribute('video-id');
    await vi.advanceTimersByTimeAsync(budgetMs);
    expect(await pending).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual([]);
  });

  it.each(['navigation', 'cancellation'] as const)('leaves a replacement panel open after %s', async interruption => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: (page, controller) => setTimeout(() => {
      const panel = page.document.querySelector('ytd-engagement-panel-section-list-renderer')!;
      panel.replaceWith(panel.cloneNode(true));
      if (interruption === 'navigation') page.navigate('EXAMPLE0002');
      else controller.abort();
    }, 500) });
    expect(result).toEqual({ status: interruption === 'navigation' ? 'identity_mismatch' : 'cancelled' });
    expect(panelIsOpen(page)).toBe(true);
    expect(page.interactions).not.toContain('close transcript');
  });

  it('rejects the stale transcript after in-app navigation during the read', async () => {
    const { result, page } = await read({ panelDelayMs: 1_000 }, { during: page => setTimeout(() => page.navigate('EXAMPLE0002', 2_000), 500) });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
  });

  it('rejects a URL change without a navigation event while the old video is still rendered', async () => {
    const { result } = await read({ panelDelayMs: 1_000 }, { during: page => setTimeout(() => page.replaceUrl('https://www.youtube.com/watch?v=EXAMPLE0002'), 500) });
    expect(result).toEqual({ status: 'identity_mismatch' });
  });

  it('rejects a page whose rendered identity disagrees with its URL without interacting', async () => {
    const { result, page } = await read({ renderedVideoId: 'EXAMPLE0002' });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual([]);
  });

  it('rejects a page showing another video than the requested one', async () => {
    const { result, page } = await read({ url: 'https://www.youtube.com/watch?v=EXAMPLE0002', renderedVideoId: 'EXAMPLE0002' });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual([]);
  });

  it('rejects a matching watch path on an unexpected port before interacting', async () => {
    const { result, page } = await read({ url: `https://www.youtube.com:444/watch?v=${videoId}`, playing: true });
    expect(result).toEqual({ status: 'identity_mismatch' });
    expect(page.interactions).toEqual([]);
  });

  it('rejects a panel that was already open before the session', async () => {
    const { result, page } = await read({ preopened: true });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual([]);
  });

  it.each([
    [false, false], [true, false], [false, true],
  ] as const)('leaves the linked modern panel alone when it is already expanded and loading (hidden metadata: %s, CSS-hidden panel: %s)', async (placeholder, cssHidden) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, playing: true });
    if (placeholder) {
      page.document.querySelector('ytd-watch-metadata')!.insertAdjacentHTML('beforebegin',
        '<ytd-watch-metadata hidden></ytd-watch-metadata>');
      page.document.querySelector<HTMLButtonElement>('ytd-video-description-transcript-section-renderer button')!.disabled = true;
    }
    const panel = page.document.querySelector('ytd-engagement-panel-section-list-renderer')!;
    panel.removeAttribute('target-id');
    panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
    panel.removeAttribute('hidden');
    if (cssHidden) panel.setAttribute('style', 'visibility: hidden');
    panel.innerHTML = '<div role="progressbar"></div>';
    const controller = new AbortController();
    const result = readTranscriptPanel(page, videoId, controller.signal);
    await vi.advanceTimersByTimeAsync(budgetMs);
    controller.abort('timeout');
    expect(await result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual([]);
    expect(panelIsOpen(page)).toBe(true);
  });

  it('reads the linked modern panel after delayed opening and ignores an unrelated expanded panel', async () => {
    const { result, page } = await read({ panelDelayMs: 100, loading: { visibleCues: 0, durationMs: 100 } }, {
      during: page => {
        const doc = page.document;
        doc.querySelector('ytd-engagement-panel-section-list-renderer')!.removeAttribute('target-id');
        doc.body.insertAdjacentHTML('beforeend', `<ytd-engagement-panel-section-list-renderer
          visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"><div role="progressbar"></div>
          </ytd-engagement-panel-section-list-renderer>`);
      },
    });
    expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each([false, true])('waits for identity even with controls or preopened cues (preopened: %s)', async preopened => {
    const { result, page } = await read({ renderedVideoId: null, playing: true, preopened });
    expect(result).toEqual({ status: 'timeout' });
    expect(page.interactions).toEqual([]);
  });
});

describe('access barriers', () => {
  it.each([
    [null, 'restricted'],
    ['Sign in to watch.', 'restricted'],
    ['Video unavailable', 'restricted'],
    ['Unusual traffic.', 'rate_limited'],
  ] as const)('classifies a private-video notice without a video ID alongside %j', async (playbackNotice, status) => {
    const { result, page } = await read({ renderedVideoId: null, playing: true }, { during: page => {
      const doc = page.document;
      doc.querySelector('ytd-watch-metadata')!.insertAdjacentHTML('beforeend',
        '<ytd-message-renderer>This video is private.</ytd-message-renderer>');
      if (playbackNotice) doc.body.insertAdjacentHTML('beforeend',
        `<yt-playability-error-supported-renderers>${playbackNotice}</yt-playability-error-supported-renderers>`);
    } });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual([]);
  });

  it('reports a restriction from a playback error in the only visible watch view without a video ID', async () => {
    const { result, page } = await read({ renderedVideoId: null, barrier: 'This video is private.', playing: true });
    expect(result).toEqual({ status: 'restricted' });
    expect(page.interactions).toEqual([]);
  });

  it('waits for the video ID after an unclassified playback error in the watch view', async () => {
    const { result, page } = await read({ renderedVideoId: null, barrier: 'Video unavailable', playing: true });
    expect(result).toEqual({ status: 'timeout' });
    expect(page.interactions).toEqual([]);
  });

  it('ignores hidden watch view notices while the visible view has no video ID', async () => {
    const { result, page } = await read({ renderedVideoId: null, playing: true }, { during: page => {
      page.document.querySelector('.html5-video-player')!.insertAdjacentHTML('afterbegin', `
      <ytd-watch-flexy video-id="EXAMPLE0002" style="visibility: hidden">
        <yt-playability-error-supported-renderers style="visibility: visible">Unusual traffic.</yt-playability-error-supported-renderers>
        <ytd-message-renderer style="visibility: visible">This video is private.</ytd-message-renderer>
      </ytd-watch-flexy>`);
    } });
    expect(result).toEqual({ status: 'timeout' });
    expect(page.interactions).toEqual([]);
  });

  it.each([
    ['another URL', 'identity_mismatch'],
    ['another video ID', 'identity_mismatch'],
    ['competing watch views', 'identity_mismatch'],
    ['cancellation', 'cancelled'],
  ] as const)('prioritizes %s over a private-video notice', async (scenario, status) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, renderedVideoId: null, playing: true });
    const controller = new AbortController();
    const pending = readTranscriptPanel(page, videoId, controller.signal);
    const watch = page.document.querySelector('ytd-watch-flexy')!;
    watch.insertAdjacentHTML('beforeend', '<ytd-message-renderer>This video is private.</ytd-message-renderer>');
    if (scenario === 'another URL') page.navigate('EXAMPLE0002', 100);
    if (scenario === 'another video ID') watch.setAttribute('video-id', 'EXAMPLE0002');
    if (scenario === 'competing watch views') watch.after(page.document.createElement('ytd-watch-flexy'));
    if (scenario === 'cancellation') controller.abort();
    await vi.advanceTimersByTimeAsync(budgetMs);
    expect(await pending).toEqual({ status });
    expect(page.interactions).toEqual([]);
  });

  it.each([
    ['modern', 'ytd-watch-metadata'],
    ['legacy', 'ytd-video-primary-info-renderer'],
  ] as const)('stops on a direct %s metadata restriction before interacting', async (layout, metadata) => {
    const { result, page } = await read({ layout, playing: true }, { during: page => {
      page.document.querySelector(metadata)!.insertAdjacentHTML('beforeend',
        '<ytd-message-renderer>This is a private video.</ytd-message-renderer>');
    } });
    expect(result).toEqual({ status: 'restricted' });
    expect(page.interactions).toEqual([]);
  });

  it('ignores hidden legacy metadata notices and notices in comments or a foreign menu', async () => {
    const { result } = await read({ layout: 'legacy' }, { during: page => {
      page.document.querySelector('ytd-video-primary-info-renderer')!.insertAdjacentHTML('beforeend', `
        <ytd-message-renderer hidden>This is a private video.</ytd-message-renderer>
        <ytd-comments><ytd-message-renderer>Sign in to comment</ytd-message-renderer></ytd-comments>
        <ytd-menu-popup-renderer><ytd-message-renderer>Unusual traffic.</ytd-message-renderer></ytd-menu-popup-renderer>`);
    } });
    expect(result).toMatchObject({ status: 'success', track: { cues: expectedCues } });
  });

  it.each(['another watch view', 'the confirmed watch view', 'the page body'] as const)(
    'scopes a playback restriction with a visible reason in %s', async location => {
      const { result, page } = await read({ playing: true }, { during: page => {
        const doc = page.document;
        const watch = doc.querySelector('ytd-watch-flexy')!;
        const restriction = `<yt-playability-error-supported-renderers style="visibility: hidden">
          <span style="visibility: visible">This is a members-only video.</span>
        </yt-playability-error-supported-renderers>`;
        if (location === 'another watch view') {
          watch.insertAdjacentHTML('beforebegin', `<ytd-watch-flexy video-id="EXAMPLE0002" style="visibility: hidden">
            ${restriction}
          </ytd-watch-flexy>`);
        } else {
          (location === 'the confirmed watch view' ? watch : doc.body).insertAdjacentHTML('beforeend', restriction);
        }
      } });
      if (location === 'another watch view') {
        expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
        expect(page.interactions).toEqual(['pause', 'expand description', 'open transcript', 'close transcript']);
      } else {
        expect(result).toEqual({ status: 'restricted' });
        expect(page.interactions).toEqual([]);
      }
    },
  );

  it.each(['unrelated menu', 'linked menu', 'acquired panel'] as const)('scopes a playback restriction in the %s', async surface => {
    const restriction = '<yt-playability-error-supported-renderers>This is a members-only video.</yt-playability-error-supported-renderers>';
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      if (surface === 'unrelated menu') {
        doc.querySelector('ytd-video-primary-info-renderer')!.insertAdjacentHTML('beforeend',
          `<ytd-menu-popup-renderer>${restriction}</ytd-menu-popup-renderer>`);
      } else if (surface === 'linked menu') {
        doc.querySelector('ytd-menu-popup-renderer')!.insertAdjacentHTML('beforeend', restriction);
      } else {
        onRenderedCues(page, () => doc.querySelector('ytd-transcript-renderer')!.insertAdjacentHTML('beforeend', restriction));
      }
    } });
    if (surface === 'unrelated menu') {
      expect(result).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    } else {
      expect(result).toEqual({ status: 'restricted' });
    }
    expect(page.interactions).toEqual(surface === 'linked menu' ? ['open actions menu'] : ['open actions menu', 'open transcript', 'close transcript']);
  });

  it('stops on an already rendered description barrier before pausing the player', async () => {
    const { result, page } = await read({ playing: true }, { during: page => {
      page.document.querySelector('ytd-text-inline-expander')!.insertAdjacentHTML('beforeend', `
        <ytd-message-renderer>Transcript is not available. Sign in to view it.</ytd-message-renderer>`);
    } });
    expect(result).toEqual({ status: 'auth_required' });
    expect(page.interactions).toEqual([]);
  });

  it.each([
    ['Video unavailable', 'This is a members-only video.', 'restricted'],
    ['Video unavailable', 'Sign in to watch.', 'auth_required'],
    ['Video unavailable', 'Unusual traffic.', 'rate_limited'],
    ['This video is private.', 'Unusual traffic.', 'rate_limited'],
  ] as const)('resolves playback message %j and watch notice %j before interacting', async (barrier, notice, status) => {
    const { result, page } = await read({ playing: true }, { during: page => {
      page.document.querySelector('ytd-watch-flexy')!.insertAdjacentHTML('beforeend', `
        <yt-playability-error-supported-renderers>${barrier}</yt-playability-error-supported-renderers>
        <ytd-message-renderer>${notice}</ytd-message-renderer>
        <ytd-menu-popup-renderer><ytd-message-renderer>Unusual traffic.</ytd-message-renderer></ytd-menu-popup-renderer>`);
    } });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual([]);
  });

  it('prioritizes a restriction in the linked legacy menu alongside generic playback unavailability', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => {
      const doc = page.document;
      const actions = doc.querySelector('ytd-menu-renderer button')!;
      actions.addEventListener('click', () => {
        const popup = doc.getElementById(actions.getAttribute('aria-controls')!)!;
        popup.insertAdjacentHTML('beforeend', '<ytd-message-renderer>Private video.</ytd-message-renderer>');
        doc.body.insertAdjacentHTML('beforeend',
          '<yt-playability-error-supported-renderers>Video unavailable</yt-playability-error-supported-renderers>');
      });
    } });
    expect(result).toEqual({ status: 'restricted' });
    expect(page.interactions).toEqual(['open actions menu']);
  });

  it.each(['opening click', 'open panel', 'queued close'] as const)('stops on a watch restriction during %s', async phase => {
    const { result, page } = await read({}, { during: page => {
      const doc = page.document;
      const addRestriction = () => doc.querySelector('ytd-text-inline-expander')!.insertAdjacentHTML('beforeend',
        '<ytd-message-renderer>This is a members-only video.</ytd-message-renderer>');
      if (phase === 'opening click') {
        doc.querySelector('ytd-video-description-transcript-section-renderer button')!.addEventListener('click', addRestriction);
      } else if (phase === 'open panel') {
        onRenderedCues(page, addRestriction);
      } else {
        doc.addEventListener('click', event => {
          if ((event.target as Element).matches('[aria-label="Close transcript"]')) queueMicrotask(addRestriction);
        });
      }
    } });
    expect(result).toEqual({ status: 'restricted' });
    if (phase !== 'opening click') {
      expect(page.interactions.at(-1)).toBe('close transcript');
      expect(panelIsOpen(page)).toBe(false);
    }
  });

  it.each(['delayed opening', 'open panel', 'queued close'] as const)('stops on a legacy menu restriction during %s', async phase => {
    const { result, page } = await read({ layout: 'legacy', panelDelayMs: 1_000 }, { during: page => {
      const doc = page.document;
      const actions = doc.querySelector('ytd-menu-renderer button')!;
      const popup = doc.getElementById(actions.getAttribute('aria-controls')!)!;
      expect(popup.closest('ytd-watch-flexy')).toBeNull();
      const addRestriction = () => {
        popup.removeAttribute('hidden');
        popup.insertAdjacentHTML('beforeend', '<ytd-message-renderer>Sign in to confirm your age.</ytd-message-renderer>');
      };
      if (phase === 'open panel') onRenderedCues(page, addRestriction);
      doc.addEventListener('click', event => {
        const target = event.target as Element;
        if (phase === 'delayed opening' && target.matches('ytd-menu-service-item-renderer[aria-controls]')) {
          setTimeout(addRestriction, 100);
        }
        if (phase === 'queued close' && target.matches('[aria-label="Close transcript"]')) queueMicrotask(addRestriction);
      });
    } });
    expect(result).toEqual({ status: 'restricted' });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript', ...(phase === 'delayed opening' ? [] : ['close transcript'])]);
    if (phase !== 'delayed opening') expect(panelIsOpen(page)).toBe(false);
  });

  it('does not close a legacy panel after the actions menu loses its linkage', async () => {
    const { result, page } = await read({ layout: 'legacy' }, { during: page => onRenderedCues(page, () => {
      page.document.querySelector('ytd-menu-renderer button')!.removeAttribute('aria-controls');
    }) });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions).toEqual(['open actions menu', 'open transcript']);
    expect(panelIsOpen(page)).toBe(true);
  });

  it.each([
    ['modern', 'Transcript is not available. This is a members-only video.', 'restricted', 'expand description'],
    ['legacy', "La transcription n'est pas disponible. Connectez-vous.", 'auth_required', 'open actions menu'],
  ] as const)('prioritizes the barrier in a %s entry notice over absence and loading', async (layout, message, status, action) => {
    const { result, page } = await read({ captions: false, layout }, { during: page => {
      const doc = page.document;
      doc.addEventListener('click', () => {
        const absence = doc.querySelector('ytd-message-renderer')!;
        const barrier = doc.createElement('ytd-message-renderer');
        barrier.textContent = message;
        const spinner = doc.createElement('div');
        spinner.setAttribute('role', 'progressbar');
        absence.after(barrier, spinner);
      }, { once: true });
    } });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual([action]);
  });

  it.each([
    ['Transcript is not available. This is a members-only video.', 'restricted'],
    ["La transcription n'est pas disponible. Connectez-vous.", 'auth_required'],
  ] as const)('classifies a panel notice containing both absence and a barrier (%s)', async (panelMessage, status) => {
    const { result } = await read({ panelMessage });
    expect(result).toEqual({ status });
  });

  it('stops on a panel barrier even during an active search and loading', async () => {
    const { result, page } = await read({ search: 'café', loading: { visibleCues: 1, durationMs: 60_000 } }, {
      during: page => onRenderedCues(page, () => {
        page.document.querySelector('ytd-transcript-renderer')!.insertAdjacentHTML('beforeend', `
          <ytd-message-renderer>No results found.</ytd-message-renderer>
          <ytd-message-renderer>Sign in to confirm you're not a bot.</ytd-message-renderer>`);
      }),
    });
    expect(result).toEqual({ status: 'rate_limited' });
    expect(page.interactions.at(-1)).toBe('close transcript');
  });

  it.each([
    ['Sign in to watch this video', 'auth_required'],
    ['Connectez-vous pour regarder cette vidéo', 'auth_required'],
    ['Sign in to confirm your age', 'restricted'],
    ['This video is private', 'restricted'],
    ['Cette vidéo est privée', 'restricted'],
    ['Join this channel to get access to members-only content', 'restricted'],
    ['Video unavailable', 'unavailable'],
    ['Vidéo non disponible', 'unavailable'],
    ["Sign in to confirm you're not a bot", 'rate_limited'],
    ['Our systems have detected unusual traffic from your computer network', 'rate_limited'],
  ])('stops on %j as %s without interacting', async (barrier, status) => {
    const { result, page } = await read({ barrier, playing: true });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual([]);
  });

  it.each([
    ['Video unavailable', 'Sign in to confirm your age', 'restricted'],
    ['Sign in to confirm your age', 'Video unavailable', 'restricted'],
    ['Sign in', 'This video is private', 'restricted'],
    ['This video is private', 'Unusual traffic', 'rate_limited'],
  ])('prioritizes visible playback notices %j and %j without interacting', async (first, second, status) => {
    const { result, page } = await read({ playing: true, renderDelayMs: 10 }, {
      during: page => {
        page.document.body.insertAdjacentHTML('beforeend', `
          <yt-playability-error-supported-renderers>${first}</yt-playability-error-supported-renderers>
          <yt-playability-error-supported-renderers style="visibility: hidden">Unusual traffic</yt-playability-error-supported-renderers>
          <yt-playability-error-supported-renderers>${second}</yt-playability-error-supported-renderers>
        `);
      },
    });
    expect(result).toEqual({ status });
    expect(page.interactions).toEqual([]);
  });

  it('classifies the visible sign-in prompt without a hidden rate-limit notice', async () => {
    const { result, page } = await read({ renderDelayMs: 10 }, {
      during: page => {
        page.document.body.insertAdjacentHTML('beforeend', `<yt-playability-error-supported-renderers>
          Sign in to watch this video<span style="display: none">Unusual traffic</span>
        </yt-playability-error-supported-renderers>`);
      },
    });
    expect(result).toEqual({ status: 'auth_required' });
    expect(page.interactions).toEqual([]);
  });

  it('ignores a wholly invisible barrier and uses the next visible barrier', async () => {
    const { result, page } = await read({ renderDelayMs: 10 }, {
      during: page => {
        page.document.body.insertAdjacentHTML('beforeend', `
          <yt-playability-error-supported-renderers style="visibility: hidden">Unusual traffic</yt-playability-error-supported-renderers>
          <yt-playability-error-supported-renderers>Sign in</yt-playability-error-supported-renderers>
        `);
      },
    });
    expect(result).toEqual({ status: 'auth_required' });
    expect(page.interactions).toEqual([]);
  });

  it('reports an ongoing live stream as unavailable', async () => {
    const { result } = await read({ live: true });
    expect(result).toEqual({ status: 'unavailable' });
  });

  it('stops when a barrier appears during the read and closes the panel it opened', async () => {
    const { result, page } = await read({ loading: { visibleCues: 1, durationMs: 60_000 } }, { during: page => setTimeout(() => {
      const error = page.document.createElement('yt-playability-error-supported-renderers');
      error.textContent = 'Sign in to watch this video';
      page.document.body.append(error);
    }, 500) });
    expect(result).toEqual({ status: 'auth_required' });
    expect(page.interactions.at(-1)).toBe('close transcript');
  });
});

describe('cancellation and messaging', () => {
  it('cancels during asynchronous work, closes the panel and stops observing', async () => {
    const { result, page } = await read({ continuation: 'stalled' }, { during: (_, controller) => setTimeout(() => controller.abort(), 500) });
    expect(result).toEqual({ status: 'cancelled' });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'load more cues', 'close transcript']);
    page.document.body.append(page.document.createElement('ytd-continuation-item-renderer'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.interactions).toHaveLength(4);
  });

  const runtimeId = 'synthetic-extension';
  const sender = { id: runtimeId, url: `chrome-extension://${runtimeId}/panel.html` };
  const request = (generation: number, overrides: Record<string, unknown> = {}) => ({
    type: 'transcript-panel.read', requestId: `00000000-0000-4000-8000-00000000000${generation}`, generation, videoId, budgetMs: budgetMs, ...overrides,
  });

  it.each([
    ['cancellation', 'cancelled'],
    ['deadline timer', 'timeout'],
    ['elapsed budget before the timer fires', 'timeout'],
  ] as const)('can retry after %s while the transcript item in its legacy actions menu is disabled', async (interruption, status) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', layout: 'legacy', ui: 'fr' });
    const popup = page.document.querySelector<HTMLElement>('ytd-menu-popup-renderer')!;
    const item = popup.querySelector('[aria-controls]')!;
    item.setAttribute('aria-disabled', 'true');
    let elapsed = 0;
    const handler = createPanelMessageHandler(runtimeId, page, () => elapsed);
    const first = vi.fn<(response: PanelResponse) => void>();
    const firstRequest = request(1, { budgetMs: 200 });
    handler(firstRequest, sender, first);
    await vi.advanceTimersByTimeAsync(50);
    expect(popup.hidden).toBe(false);
    expect(panelIsOpen(page)).toBe(false);
    expect(first).not.toHaveBeenCalled();

    if (interruption === 'cancellation') {
      handler({ type: 'transcript-panel.cancel', requestId: firstRequest.requestId, generation: 1, videoId }, sender, first);
    } else if (interruption === 'elapsed budget before the timer fires') {
      elapsed = firstRequest.budgetMs;
      popup.setAttribute('data-wake', '');
    }
    await vi.advanceTimersByTimeAsync(interruption === 'deadline timer' ? 150 : 0);
    expect(first).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status } }));
    expect.soft(popup.hidden).toBe(true);

    item.removeAttribute('aria-disabled');
    const retry = vi.fn<(response: PanelResponse) => void>();
    handler(request(2), sender, retry);
    await vi.advanceTimersByTimeAsync(100);
    expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: {
      status: 'read', transcript: {
        syntheticTrackId, language: 'en', captionType: 'unknown',
        cues: expectedCues.map(({ startMs, text }) => ({ startMs, text })),
      },
    } }));
    expect(page.interactions).toEqual(['open actions menu', 'close actions menu', 'open actions menu', 'open transcript', 'close transcript']);
    expect(panelIsOpen(page)).toBe(false);
  });

  const menuCleanupCases = [
    'already open', 'already closed', 'replaced menu', 'lost linkage', 'changed video',
    'replaced watch', 'foreign close button', 'disabled close button',
  ].flatMap(state => [[state, 'cancelled'], [state, 'timeout']] as const);

  it.each(menuCleanupCases)('leaves the legacy actions menu alone on cleanup (%s, %s)', async (state, interruption) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', layout: 'legacy' });
    const doc = page.document;
    const watch = doc.querySelector('ytd-watch-flexy')!;
    const popup = doc.querySelector<HTMLElement>('ytd-menu-popup-renderer')!;
    const close = popup.querySelector<HTMLButtonElement>('button')!;
    const click = vi.spyOn(close, 'click');
    const replacementClick = vi.fn();
    popup.querySelector('[aria-controls]')!.setAttribute('aria-disabled', 'true');
    if (state === 'already open') popup.hidden = false;
    const controller = new AbortController();
    const pending = readTranscriptPanel(page, videoId, controller.signal);
    await vi.advanceTimersByTimeAsync(50);
    expect(popup.hidden).toBe(false);

    switch (state) {
      case 'already closed': popup.hidden = true; break;
      case 'replaced menu': {
        const replacement = popup.cloneNode(true) as Element;
        replacement.querySelector('button')!.addEventListener('click', replacementClick);
        popup.replaceWith(replacement);
        break;
      }
      case 'lost linkage': watch.querySelector('ytd-menu-renderer button')!.removeAttribute('aria-controls'); break;
      case 'changed video': page.replaceUrl('https://www.youtube.com/watch?v=EXAMPLE0002'); break;
      case 'replaced watch': {
        const replacement = watch.cloneNode() as Element;
        replacement.append(...watch.childNodes);
        watch.replaceWith(replacement);
        break;
      }
      case 'foreign close button': {
        const nestedMenu = doc.createElement('ytd-menu-popup-renderer');
        nestedMenu.append(close);
        popup.append(nestedMenu);
        break;
      }
      case 'disabled close button': close.setAttribute('aria-disabled', 'true'); break;
    }

    controller.abort(interruption);
    const status = state === 'already open' ? 'ambiguous'
      : state === 'changed video' && interruption === 'timeout' ? 'identity_mismatch' : interruption;
    expect(await pending).toEqual({ status });
    expect(click).not.toHaveBeenCalled();
    expect(replacementClick).not.toHaveBeenCalled();
    expect(page.interactions).toEqual(state === 'already open' ? [] : ['open actions menu']);
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each([
    ['unchanged URL', 'incomplete'], ['silent URL change', 'identity_mismatch'], ['silent URL change and cancellation', 'cancelled'],
  ] as const)(
    'checks a stalled continuation near the deadline with %s', async (scenario, status) => {
      const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', continuation: 'stalled' });
      const handler = createPanelMessageHandler(runtimeId, page);
      const respond = vi.fn<(response: PanelResponse) => void>();
      const readRequest = request(1);
      expect(handler(readRequest, sender, respond)).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(page.interactions).toContain('load more cues');
      if (scenario !== 'unchanged URL') page.replaceUrl('https://www.youtube.com/watch?v=EXAMPLE0002');
      await vi.advanceTimersByTimeAsync(budgetMs - 501);
      expect(respond).not.toHaveBeenCalled();
      if (scenario === 'silent URL change and cancellation') {
        handler({ type: 'transcript-panel.cancel', requestId: readRequest.requestId, generation: 1, videoId }, sender, respond);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status } }));
      expect(panelIsOpen(page)).toBe(scenario !== 'unchanged URL');
    },
  );

  it.each([
    ['changed', false, false, 'identity_mismatch'],
    ['changed', true, false, 'identity_mismatch'],
    ['lost', false, false, 'identity_mismatch'],
    ['lost', true, false, 'identity_mismatch'],
    ['conflicting', false, false, 'identity_mismatch'],
    ['conflicting', true, false, 'identity_mismatch'],
    ['hidden competitor', true, false, 'incomplete'],
    ['never rendered', true, false, 'timeout'],
    ['changed', true, true, 'cancelled'],
  ] as const)('checks rendered identity %s (at deadline: %s, cancelled: %s)', async (state, atDeadline, cancelled, status) => {
    const renderedVideoId = state === 'never rendered' ? null : videoId;
    const page = new SyntheticWatchPage({ videoId, renderedVideoId, syntheticTrackId, cues, captionLanguage: 'en', continuation: 'stalled' });
    let elapsed = 0;
    const handler = createPanelMessageHandler(runtimeId, page, () => elapsed);
    const respond = vi.fn<(response: PanelResponse) => void>();
    const readRequest = request(1);
    const href = page.href();
    expect(handler(readRequest, sender, respond)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(page.interactions.includes('load more cues')).toBe(renderedVideoId !== null);
    expect(respond).not.toHaveBeenCalled();

    elapsed = atDeadline ? budgetMs : budgetMs - 1;
    const watch = page.document.querySelector('ytd-watch-flexy')!;
    if (state === 'changed') watch.setAttribute('video-id', 'EXAMPLE0002');
    else if (state === 'lost') watch.removeAttribute('video-id');
    else if (state === 'conflicting' || state === 'hidden competitor') {
      const competingWatch = page.document.createElement('ytd-watch-flexy');
      competingWatch.hidden = state === 'hidden competitor';
      watch.after(competingWatch);
    } else watch.setAttribute('data-fixture-wake', '');
    if (cancelled) {
      handler({ type: 'transcript-panel.cancel', requestId: readRequest.requestId, generation: 1, videoId }, sender, respond);
    }

    await vi.advanceTimersByTimeAsync(50);
    expect(page.href()).toBe(href);
    expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status } }));
    expect(panelIsOpen(page)).toBe(renderedVideoId !== null && state !== 'hidden competitor');
  });

  it('lets the same provider replace a read while an identified panel is still loading', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en',
      loading: { visibleCues: 1, durationMs: 100 } });
    const provider = new TranscriptPanelProvider(new SyntheticPanelCollector(page), { timeoutMs: budgetMs });
    const first = provider.acquire({ videoId }, {}, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(50);
    expect(panelIsOpen(page)).toBe(true);

    const replacement = provider.acquire({ videoId }, {}, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(150);
    expect(await first).toEqual({ status: 'cancelled' });
    expect(await replacement).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript', 'open transcript', 'close transcript']);
  });

  it.each(['none', 'synchronous navigation', 'queued navigation event', 'queued URL change'] as const)(
    'checks video identity after closing its panel with %s', async change => {
      const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en' });
      const handler = createPanelMessageHandler(runtimeId, page);
      const respond = vi.fn<(response: PanelResponse) => void>();
      page.document.addEventListener('click', event => {
        if (!(event.target as Element).matches('[aria-label="Close transcript"]')) return;
        if (change === 'synchronous navigation') page.navigate('EXAMPLE0002');
        if (change === 'queued navigation event') queueMicrotask(() => page.document.dispatchEvent(new Event('yt-navigate-start')));
        if (change === 'queued URL change') queueMicrotask(() => page.replaceUrl('https://www.youtube.com/watch?v=EXAMPLE0002'));
      });

      expect(handler(request(1), sender, respond)).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        videoId, outcome: change === 'none' ? expect.objectContaining({ status: 'read' }) : { status: 'identity_mismatch' },
      }));
      expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
      expect(panelIsOpen(page)).toBe(false);
    },
  );

  it.each([
    ['deferred closure', 'success'],
    ['unchanged open panel', 'success'],
    ['panel restriction', 'restricted'],
    ['lost linkage', 'ambiguous'],
    ['changed cue', 'ambiguous'],
    ['active filter', 'incomplete'],
    ['cancellation', 'cancelled'],
  ] as const)('rechecks the associated panel after a close with %s', async (change, status) => {
    const close = vi.fn();
    const { result, page } = await read({}, { during: (page, controller) => onRenderedCues(page, () => {
      const doc = page.document;
      const button = doc.querySelector<HTMLButtonElement>('[aria-label="Close transcript"]')!;
      button.addEventListener('click', event => {
        close();
        event.stopPropagation();
        queueMicrotask(() => {
          if (change === 'deferred closure') button.click();
          if (change === 'panel restriction') button.parentElement!.insertAdjacentHTML('beforeend',
            '<ytd-message-renderer>Private video</ytd-message-renderer>');
          if (change === 'lost linkage') doc.querySelector('[aria-label="Show transcript"]')!.remove();
          if (change === 'changed cue') doc.querySelector('.segment-text')!.textContent = 'Changed first cue.';
          if (change === 'active filter') doc.querySelector('ytd-transcript-search-box-renderer input')!.setAttribute('value', 'café');
          if (change === 'cancellation') controller.abort();
        });
      }, { once: true });
    }) });
    expect(result.status).toBe(status);
    expect(close).toHaveBeenCalledOnce();
    expect(panelIsOpen(page)).toBe(change !== 'deferred closure');
  });

  it.each([undefined, { visibleCues: 1, durationMs: 100 }])(
    'reports cue loss as incomplete when closing a read panel with initial loading %j', async loading => {
      const close = vi.fn();
      const { result, page } = await read({ loading }, { during: page => onRenderedCues(page, () => {
        const button = page.document.querySelector('[aria-label="Close transcript"]')!;
        button.addEventListener('click', event => {
          close();
          event.stopPropagation();
          queueMicrotask(() => {
            const list = button.parentElement!.querySelector('ytd-transcript-segment-list-renderer')!;
            list.insertAdjacentHTML('afterend', '<ytd-message-renderer>Transcript is not available.</ytd-message-renderer>');
            list.remove();
          });
        }, { once: true });
      }) });
      expect(close).toHaveBeenCalledOnce();
      expect(panelIsOpen(page)).toBe(true);
      expect(result).toEqual({ status: 'incomplete' });
    },
  );

  it.each([
    ['ordinary closure', 'no_captions'],
    ['navigation', 'identity_mismatch'],
    ['watch restriction', 'restricted'],
    ['unchanged open panel', 'no_captions'],
    ['panel restriction', 'restricted'],
    ['removed absence', 'ambiguous'],
    ['new loading indicator', 'incomplete'],
  ] as const)('rechecks panel-level absence after a close with %s', async (change, status) => {
    const close = vi.fn();
    const staysOpen = ['unchanged open panel', 'panel restriction', 'removed absence', 'new loading indicator'].includes(change);
    const { result, page } = await read({ panelMessage: 'Transcript is not available.' }, { during: page => {
      const doc = page.document;
      new MutationObserver((_, observer) => {
        const button = doc.querySelector('[aria-label="Close transcript"]');
        if (!button) return;
        observer.disconnect();
        button.addEventListener('click', event => {
          close();
          if (staysOpen) event.stopPropagation();
          queueMicrotask(() => {
            if (change === 'navigation') page.navigate('EXAMPLE0002');
            if (change === 'watch restriction') doc.querySelector('ytd-watch-flexy')!.insertAdjacentHTML('beforeend',
              '<ytd-message-renderer>This is a members-only video.</ytd-message-renderer>');
            if (change === 'panel restriction') button.parentElement!.insertAdjacentHTML('beforeend',
              '<ytd-message-renderer>Private video.</ytd-message-renderer>');
            if (change === 'removed absence') button.parentElement!.querySelector('ytd-message-renderer')!.remove();
            if (change === 'new loading indicator') button.parentElement!.insertAdjacentHTML('beforeend', '<div role="progressbar"></div>');
          });
        }, { once: true });
      }).observe(doc, { childList: true, subtree: true });
    } });
    expect(result).toEqual({ status });
    expect(close).toHaveBeenCalledOnce();
    expect(panelIsOpen(page)).toBe(staysOpen);
  });

  it('ignores invalid senders and payloads without touching the page', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues });
    const handler = createPanelMessageHandler(runtimeId, page);
    const respond = vi.fn();
    expect(handler(request(1), { id: runtimeId, url: 'https://www.youtube.com/watch?v=EXAMPLE0001', tab: { id: 3 } as chrome.tabs.Tab }, respond)).toBeUndefined();
    expect(handler(request(1), { id: 'otherextensionidotherextensionid', url: 'chrome-extension://otherextensionidotherextensionid/x.html' }, respond)).toBeUndefined();
    expect(handler(request(1, { url: 'https://example.com/' }), sender, respond)).toBeUndefined();
    expect(handler({ type: 'transcript-panel.fetch', url: 'https://www.youtube.com/' }, sender, respond)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(respond).not.toHaveBeenCalled();
    expect(page.interactions).toEqual([]);
  });

  it.each(['during inspection', 'while closing the panel'])('enforces the monotonic deadline %s before the timer fires', async stage => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en' });
    const doc = page.document;
    let elapsed = 0;
    const handler = createPanelMessageHandler(runtimeId, page, () => elapsed);
    const respond = vi.fn<(response: PanelResponse) => void>();
    const laterCue = vi.fn();
    if (stage === 'during inspection') {
      new MutationObserver((_, observer) => {
        const [first, second] = doc.querySelectorAll('ytd-transcript-segment-renderer');
        if (!first) return;
        observer.disconnect();
        const firstQuery = first.querySelectorAll.bind(first);
        const secondQuery = second.querySelectorAll.bind(second);
        vi.spyOn(first, 'querySelectorAll').mockImplementation(selector => {
          elapsed = budgetMs;
          return firstQuery(selector);
        });
        vi.spyOn(second, 'querySelectorAll').mockImplementation(selector => {
          laterCue();
          return secondQuery(selector);
        });
      }).observe(doc, { childList: true, subtree: true });
    } else {
      doc.addEventListener('click', event => {
        if ((event.target as Element).matches('[aria-label="Close transcript"]')) elapsed = budgetMs;
      });
    }

    handler(request(1), sender, respond);
    await vi.advanceTimersByTimeAsync(100);
    expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: { status: stage === 'during inspection' ? 'incomplete' : 'timeout' },
    }));
    expect(laterCue).not.toHaveBeenCalled();
    expect(panelIsOpen(page)).toBe(false);
  });

  it('lets a newer generation supersede the active read and ignores older requests', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', panelDelayMs: 1_000 });
    const handler = createPanelMessageHandler(runtimeId, page);
    const responses: PanelResponse[] = [];
    expect(handler(request(1), sender, response => responses.push(response))).toBe(true);
    expect(handler(request(2), sender, response => responses.push(response))).toBe(true);
    expect(handler(request(1), sender, response => responses.push(response))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(budgetMs);
    expect(responses.map(response => [response.generation, response.outcome.status])).toEqual([[1, 'cancelled'], [2, 'read']]);
  });

  it.each(['read', 'timeout', 'cancelled', 'superseded'] as const)(
    'handles a replacement during cleanup with outcome %s', async outcome => {
      const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en',
        loading: { visibleCues: 1, durationMs: 100 } });
      let elapsed = 0;
      const handler = createPanelMessageHandler(runtimeId, page, () => elapsed);
      const responses: PanelResponse[] = [];
      const respond = (response: PanelResponse) => responses.push(response);
      handler(request(1), sender, respond);
      await vi.advanceTimersByTimeAsync(50);
      expect(panelIsOpen(page)).toBe(true);

      const replacement = request(2, { budgetMs: 200 });
      page.document.querySelector('button[aria-label="Close transcript"]')!.addEventListener('click', () => {
        if (outcome === 'timeout') elapsed = 200;
        if (outcome === 'cancelled') handler({ type: 'transcript-panel.cancel', requestId: replacement.requestId, generation: 2, videoId }, sender, respond);
        if (outcome === 'superseded') handler(request(3), sender, respond);
      }, { once: true });
      handler(replacement, sender, respond);
      await vi.advanceTimersByTimeAsync(200);

      const statuses = responses.sort((a, b) => a.generation - b.generation).map(response => [response.generation, response.outcome.status]);
      expect(statuses).toEqual([[1, 'cancelled'], [2, outcome === 'superseded' ? 'cancelled' : outcome],
        ...(outcome === 'superseded' ? [[3, 'read']] : [])]);
      expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript',
        ...(outcome === 'read' || outcome === 'superseded' ? ['open transcript', 'close transcript'] : [])]);
      expect(panelIsOpen(page)).toBe(false);
    },
  );

  it.each([
    ['modern', '#expand', 'aria-disabled', 'expand description'],
    ['modern', 'ytd-video-description-transcript-section-renderer button', 'disabled', 'expand description'],
    ['modern', 'ytd-video-description-transcript-section-renderer button', 'inert ancestor', 'expand description'],
    ['legacy', 'ytd-menu-renderer button', 'disabled', 'open actions menu'],
    ['legacy', 'ytd-menu-service-item-renderer[aria-controls]', 'aria-disabled', 'open actions menu'],
  ] as const)('waits for the %s entry %s with %s to become actionable', async (layout, selector, attribute, entryInteraction) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', layout });
    const control = page.document.querySelector<HTMLElement>(selector)!;
    const owner = attribute === 'inert ancestor' ? control.parentElement! : control;
    const blockedBy = attribute === 'inert ancestor' ? 'inert' : attribute;
    owner.setAttribute(blockedBy, attribute === 'aria-disabled' ? 'true' : '');
    const click = vi.spyOn(control, 'click');
    const handler = createPanelMessageHandler(runtimeId, page);
    const respond = vi.fn<(response: PanelResponse) => void>();
    handler(request(1, { budgetMs: 200 }), sender, respond);
    setTimeout(() => owner.removeAttribute(blockedBy), 25);

    await vi.advanceTimersByTimeAsync(24);
    expect(click).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(176);
    expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      videoId,
      outcome: { status: 'read', transcript: {
        syntheticTrackId, language: 'en', captionType: 'unknown',
        cues: expectedCues.map(({ startMs, text }) => ({ startMs, text })),
      } },
    }));
    expect(click).toHaveBeenCalledOnce();
    expect(page.interactions).toEqual([entryInteraction, 'open transcript', 'close transcript']);
  });

  it('can retry on the same document after the disabled transcript opener times out', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en' });
    const opener = page.document.querySelector<HTMLButtonElement>('ytd-video-description-transcript-section-renderer button')!;
    opener.disabled = true;
    const handler = createPanelMessageHandler(runtimeId, page);
    const first = vi.fn<(response: PanelResponse) => void>();
    handler(request(1, { budgetMs: 200 }), sender, first);
    await vi.advanceTimersByTimeAsync(200);
    expect(first).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status: 'timeout' } }));
    expect(page.interactions).toEqual(['expand description']);

    opener.disabled = false;
    const retry = vi.fn<(response: PanelResponse) => void>();
    handler(request(2, { budgetMs: 200 }), sender, retry);
    await vi.advanceTimersByTimeAsync(200);
    expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      videoId, outcome: expect.objectContaining({ status: 'read' }),
    }));
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);
  });

  it.each(['disabled', 'aria-disabled'] as const)('can retry on the same document with a %s close button before an enabled one', async attribute => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', layout: 'legacy' });
    const provider = new TranscriptPanelProvider(new SyntheticPanelCollector(page), { timeoutMs: budgetMs });
    const disabledClick = vi.fn();
    for (let attempt = 0; attempt < 2; attempt++) {
      onRenderedCues(page, () => {
        const close = page.document.querySelector('ytd-transcript-renderer button')!;
        const disabled = close.cloneNode(true) as Element;
        disabled.setAttribute(attribute, attribute === 'aria-disabled' ? 'true' : '');
        disabled.addEventListener('click', disabledClick);
        close.before(disabled);
      });
      const pending = provider.acquire({ videoId }, {}, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(budgetMs);
      expect(await pending).toMatchObject({ status: 'success', track: { videoId, cues: expectedCues } });
    }
    expect(disabledClick).not.toHaveBeenCalled();
    expect(panelIsOpen(page)).toBe(false);
    expect(page.interactions).toEqual([
      'open actions menu', 'open transcript', 'close transcript', 'open actions menu', 'open transcript', 'close transcript',
    ]);
  });

  it.each(['navigation', 'supersession'] as const)('blocks a late panel after an unresolved open and %s', async interruption => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', panelDelayMs: 1_000 });
    const handler = createPanelMessageHandler(runtimeId, page);
    const first = vi.fn<(response: PanelResponse) => void>();
    const second = vi.fn<(response: PanelResponse) => void>();
    handler(request(1), sender, first);
    await vi.advanceTimersByTimeAsync(500);
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
    expect(panelIsOpen(page)).toBe(false);
    expect(first).not.toHaveBeenCalled();

    const nextVideoId = interruption === 'navigation' ? 'EXAMPLE0002' : videoId;
    if (interruption === 'navigation') {
      page.navigate(nextVideoId);
      await vi.advanceTimersByTimeAsync(0);
    }
    handler(request(2, { videoId: nextVideoId }), sender, second);
    await vi.advanceTimersByTimeAsync(500);
    expect(first).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: { status: interruption === 'navigation' ? 'identity_mismatch' : 'cancelled' },
    }));
    expect(second).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status: 'ambiguous' } }));
    expect(panelIsOpen(page)).toBe(true);
    expect(page.interactions).toEqual(['expand description', 'open transcript']);

    page.document.querySelector<HTMLElement>('button[aria-label="Close transcript"]')!.click();
    expect(panelIsOpen(page)).toBe(false);
    const retry = vi.fn<(response: PanelResponse) => void>();
    handler(request(3, { videoId: nextVideoId }), sender, retry);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: { status: 'ambiguous' } }));
    expect(page.interactions).toEqual(['expand description', 'open transcript', 'close transcript']);

    const fresh = new SyntheticWatchPage({ videoId: nextVideoId, syntheticTrackId, captionLanguage: 'en', cues: [{ at: '0:03', text: 'Fresh transcript.' }] });
    const result = readTranscriptPanel(fresh, nextVideoId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toEqual({ status: 'read', transcript: {
      syntheticTrackId, language: 'en', captionType: 'unknown', cues: [{ startMs: 3_000, text: 'Fresh transcript.' }],
    } });
  });

  it('rejects a parallel read while the first panel is still opening', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', panelDelayMs: 1_000 });
    const first = readTranscriptPanel(page, videoId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(500);
    const second = vi.fn();
    void readTranscriptPanel(page, videoId, new AbortController().signal).then(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toHaveBeenCalledExactlyOnceWith({ status: 'ambiguous' });
    expect(page.interactions).toEqual(['expand description', 'open transcript']);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toMatchObject({ status: 'read' });
    expect(panelIsOpen(page)).toBe(false);
  });

  it('can reopen a panel after a cancelled read has identified and closed it', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', loading: { visibleCues: 1, durationMs: 100 } });
    const controller = new AbortController();
    const first = readTranscriptPanel(page, videoId, controller.signal);
    await vi.advanceTimersByTimeAsync(50);
    expect(panelIsOpen(page)).toBe(true);
    controller.abort();
    expect(await first).toEqual({ status: 'cancelled' });
    expect(panelIsOpen(page)).toBe(false);
    const retry = readTranscriptPanel(page, videoId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200);
    expect(await retry).toMatchObject({ status: 'read', transcript: {
      cues: expectedCues.map(({ startMs, text }) => ({ startMs, text })),
    } });
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each([
    ['modern', 'owned'], ['legacy', 'owned'], ['modern', 'navigation'],
    ['modern', 'replacement'], ['modern', 'foreign video'], ['modern', 'lost linkage'],
  ] as const)('cleans up an abort at first exposure of a %s panel (%s)', async (layout, scenario) => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', layout });
    const doc = page.document;
    const panel = doc.querySelector<HTMLElement>('#synthetic-transcript-panel')!;
    const controller = new AbortController();
    const removeAttribute = panel.removeAttribute.bind(panel);
    const exposure = vi.spyOn(panel, 'removeAttribute').mockImplementation(name => {
      removeAttribute(name);
      if (name !== 'hidden') return;
      exposure.mockRestore();
      if (scenario === 'navigation') page.navigate('EXAMPLE0002');
      if (scenario === 'replacement') panel.replaceWith(panel.cloneNode(true));
      if (scenario === 'foreign video') panel.setAttribute('data-synthetic-video-id', 'EXAMPLE0002');
      if (scenario === 'lost linkage') doc.querySelector('button[aria-controls="synthetic-transcript-panel"]')!.removeAttribute('aria-controls');
      controller.abort();
    });

    const first = readTranscriptPanel(page, videoId, controller.signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toEqual({ status: scenario === 'navigation' ? 'identity_mismatch' : 'cancelled' });
    if (scenario !== 'owned') {
      expect(panelIsOpen(page)).toBe(true);
      expect(page.interactions).not.toContain('close transcript');
      return;
    }
    expect.soft(panelIsOpen(page)).toBe(false);
    expect.soft(page.interactions.at(-1)).toBe('close transcript');
    // A manual close cannot recover the retry if the first reader left an unresolved reservation.
    if (panelIsOpen(page)) panel.querySelector<HTMLElement>('button[aria-label="Close transcript"]')!.click();
    const retry = readTranscriptPanel(page, videoId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(await retry).toMatchObject({ status: 'read', transcript: {
      cues: expectedCues.map(({ startMs, text }) => ({ startMs, text })),
    } });
    expect(panelIsOpen(page)).toBe(false);
  });

  it('cancels only the active request named by a cancel message', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, cues, captionLanguage: 'en', panelDelayMs: 1_000 });
    const handler = createPanelMessageHandler(runtimeId, page);
    const responses: PanelResponse[] = [];
    handler(request(1), sender, response => responses.push(response));
    const cancel = { type: 'transcript-panel.cancel', requestId: request(1).requestId, generation: 1 };
    handler({ ...cancel, videoId: 'EXAMPLE0002' }, sender, () => {});
    handler({ ...cancel, generation: 2, videoId }, sender, () => {});
    await vi.advanceTimersByTimeAsync(500);
    expect(responses).toEqual([]);
    handler({ ...cancel, videoId }, sender, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(responses.map(response => response.outcome.status)).toEqual(['cancelled']);
  });
});

describe('visible track evidence', () => {
  it.each([
    ['French (auto-generated)', 'fr', 'automatic'],
    ['Français (générés automatiquement)', 'fr', 'automatic'],
    ['Anglais (généré automatiquement)', 'en', 'automatic'],
    ['Français', 'fr', 'unknown'],
    ['English', 'en', 'unknown'],
    ['English (United States) (auto-generated)', 'en-US', 'automatic'],
    ['Anglais (États-Unis) (générés automatiquement)', 'en-US', 'automatic'],
    ['French (Canada)', 'fr-CA', 'unknown'],
    ['Français (France)', 'fr-FR', 'unknown'],
    ['Unrecognized', 'und', 'unknown'],
  ])('reads the active label %s without a list language', async (trackLabel, language, captionType) => {
    const { result } = await read({ captionLanguage: null, trackLabel });
    expect(result).toMatchObject({ status: 'success', track: { language, captionType, trackKey: 'panel:reader-fixture' } });
  });

  it('rejects a conflicting language and preserves a matching regional tag', async () => {
    expect((await read({ captionLanguage: 'en-GB', trackLabel: 'English (United States)' })).result).toEqual({ status: 'ambiguous' });
    expect((await read({ trackLabel: 'English (United Kingdom)' })).result).toMatchObject({ track: { language: 'en-GB' } });
    expect((await read({ trackLabel: 'French (auto-generated)' })).result).toEqual({ status: 'ambiguous' });
    expect((await read({ captionLanguage: 'fr-CA', trackLabel: 'French' })).result)
      .toMatchObject({ track: { language: 'fr-CA', captionType: 'unknown' } });
  });

  it.each([
    ['fr', 'Spanish (auto-generated)', null],
    ['fr', 'Espagnol (générés automatiquement)', null],
    ['es', 'Spanish (auto-generated)', 'es'],
    ['es', 'Espagnol (générés automatiquement)', 'es'],
    ['es-MX', 'Spanish (auto-generated)', 'es-MX'],
    [null, 'Espagnol (générés automatiquement)', 'es'],
  ] as const)('compares list language %j with active Spanish label %j', async (captionLanguage, trackLabel, language) => {
    const { result } = await read({ captionLanguage, trackLabel });
    if (language === null) expect(result).toEqual({ status: 'ambiguous' });
    else expect(result).toMatchObject({ status: 'success', track: { language, captionType: 'automatic' } });
  });

  it.each([
    ['en', 'English', 'French', null, 'unknown'],
    ['en', 'English (United States)', 'English (United Kingdom)', null, 'unknown'],
    ['en', 'English (auto-generated)', 'English (United Kingdom)', 'en-GB', 'automatic'],
    ['en', 'Transcript language', 'English (United Kingdom)', 'en-GB', 'unknown'],
    ['fr', 'Français (Canada)', 'Français', 'fr-CA', 'unknown'],
    [null, 'English', 'French', null, 'unknown'],
    ['und', 'Transcript language', 'English', 'en', 'unknown'],
    ['UND', 'Transcript language', 'English', 'en', 'unknown'],
  ] as const)('compares list language %j with accessible label %j and rendered track %j', async (captionLanguage, aria, trackLabel, language, captionType) => {
    const { result } = await read({ captionLanguage, trackLabel }, { during: page => onRenderedCues(page, () => {
      page.document.querySelector('ytd-transcript-footer-renderer')!.setAttribute('aria-label', aria);
    }) });
    if (language === null) expect(result).toEqual({ status: 'ambiguous' });
    else expect(result).toMatchObject({ status: 'success', track: { language, captionType, trackKey: 'panel:reader-fixture' } });
  });

  it.each([
    ['en', 'modern', 'English (auto-translated)'],
    ['fr', 'legacy', 'Anglais (traduit automatiquement)'],
  ] as const)('rejects an active auto-translated %s label even with a matching cue language', async (ui, layout, trackLabel) => {
    const { result, page } = await read({ ui, layout, trackLabel });
    expect(result).toEqual({ status: 'ambiguous' });
    expect(page.interactions.at(-1)).toBe('close transcript');
  });

  it.each([
    ['visibility: hidden', 'visibility: inherit', 'English (auto-translated)', 'success', 'en', 'unknown'],
    ['display: none', 'visibility: visible', 'English (auto-translated)', 'success', 'en', 'unknown'],
    ['visibility: hidden', 'visibility: visible', 'English (United Kingdom) (auto-generated)', 'success', 'en-GB', 'automatic'],
    ['visibility: hidden', 'visibility: visible', 'French', 'ambiguous', null, null],
    ['visibility: hidden', 'visibility: visible', 'English (auto-translated)', 'ambiguous', null, null],
  ] as const)('checks a footer styled %s with a descendant styled %s labeled %s', async (footerStyle, textStyle, label, status, language, captionType) => {
    const { result } = await read({ trackLabel: 'French (auto-translated)' }, { during: page => onRenderedCues(page, () => {
      const footer = page.document.querySelector('ytd-transcript-footer-renderer')!;
      footer.setAttribute('style', footerStyle);
      footer.setAttribute('aria-label', 'French (auto-translated)');
      footer.insertAdjacentHTML('beforeend', `<span style="${textStyle}">${label}</span>`);
    }) });
    if (status === 'ambiguous') expect(result).toEqual({ status });
    else expect(result).toMatchObject({ status, track: { language, captionType, cues: expectedCues } });
  });

  function modernView(content: string) {
    document.body.innerHTML = `<ytd-engagement-panel-section-list-renderer visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED" lang="en"
      data-synthetic-track-id="${syntheticTrackId}">
      <transcript-segment-view-model>
        <div class="ytwTranscriptSegmentViewModelTimestamp">1:02</div>
        <div class="ytwTranscriptSegmentViewModelTimestampA11yLabel">1 minute 2 seconds</div>
        <span role="text">Café &amp; thé.</span>
      </transcript-segment-view-model>
      ${content}
    </ytd-engagement-panel-section-list-renderer>`;
    return inspectPanel(document.body.firstElementChild!);
  }

  it('reads only cue text and the selected option, ignoring the surrounding interface', () => {
    expect(modernView(`<ytd-transcript-footer-renderer>
      <div role="option" aria-selected="false">English (auto-generated)</div>
      <div role="option" aria-selected="true">French</div>
    </ytd-transcript-footer-renderer>`)).toEqual({ state: 'ready', transcript: {
      syntheticTrackId, language: 'fr', captionType: 'unknown', cues: [{ startMs: 62000, text: 'Café & thé.' }],
    } });
  });

  it.each([
    '<div role="option" aria-selected="true">English (auto-translated)</div>',
    '<div role="menuitemradio" aria-checked="true" aria-label="Anglais (traduction automatique)">Anglais</div>',
    '<div role="option" aria-selected="true" aria-label="English">English (auto-translated)</div>',
    'English (auto-translated)<div role="listbox" hidden><div role="option">English</div></div>',
  ])('rejects explicitly translated active footer evidence in %s', content => {
    expect(modernView(`<ytd-transcript-footer-renderer>${content}</ytd-transcript-footer-renderer>`))
      .toEqual({ state: 'message', status: 'ambiguous' });
  });

  it('keeps an original selected track when translated options are inactive', () => {
    expect(modernView(`<ytd-transcript-footer-renderer>
      <div role="option" aria-selected="false">French (auto-translated)</div>
      <div role="option" aria-selected="true">English (auto-generated)</div>
      <div role="option" aria-selected="true" hidden>English (auto-translated)</div>
    </ytd-transcript-footer-renderer>`)).toMatchObject({ state: 'ready', transcript: { language: 'en', captionType: 'automatic' } });
  });

  it('does not use a player choice, a hidden label or an unselected option', () => {
    expect(modernView(`<button>French (auto-generated)</button>
      <ytd-transcript-footer-renderer hidden>French (auto-generated)</ytd-transcript-footer-renderer>
      <ytd-transcript-footer-renderer><div role="option">English (auto-generated)</div></ytd-transcript-footer-renderer>`))
      .toMatchObject({ state: 'ready', transcript: { language: null, captionType: 'unknown' } });
  });

  it.each([
    '<div role="option" aria-selected="true" hidden>French</div>',
    '<div role="option" aria-selected="false">French (auto-translated)</div>',
    '',
  ])('uses the rendered active footer under a strict language policy with alternatives %j', async alternative => {
    const { result } = await read({ captionLanguage: null, trackLabel: 'English (auto-generated)' }, {
      policy: { requestedLanguage: 'en', allowFallback: false },
      during: page => onRenderedCues(page, () => {
        const footer = page.document.querySelector('ytd-transcript-footer-renderer')!;
        footer.setAttribute('aria-label', 'Transcript language');
        footer.insertAdjacentHTML('beforeend', alternative);
      }),
    });
    expect(result).toMatchObject({ status: 'success', track: { language: 'en', captionType: 'automatic', cues: expectedCues } });
  });

  it('uses compatible rendered and accessible evidence from the selected option before the direct footer', () => {
    expect(modernView(`<ytd-transcript-footer-renderer aria-label="Transcript language">French
      <div role="option" aria-selected="true" aria-label="English (United Kingdom)">English (auto-generated)</div>
    </ytd-transcript-footer-renderer>`)).toMatchObject({ state: 'ready', transcript: { language: 'en-GB', captionType: 'automatic' } });
  });

  it.each(['hidden', 'style="display: none"', 'style="visibility: hidden"'])('ignores the automatic footer suffix behind %s', hide => {
    expect(modernView(`<ytd-transcript-footer-renderer>English<span ${hide}> (auto-generated)</span></ytd-transcript-footer-renderer>`))
      .toMatchObject({ state: 'ready', transcript: { language: 'en', captionType: 'unknown' } });
  });

  it('reads one outermost expanded cue span including its nested matching text', () => {
    const content = modernView('');
    document.querySelector('span[role="text"]')!.innerHTML = 'Café <span role="text">&amp; thé.</span>';
    expect(inspectPanel(document.body.firstElementChild!)).toEqual(content);
  });

  it('rejects a visible nested cue instead of lending its timestamp and text to its parent', () => {
    modernView('');
    const panel = document.body.firstElementChild!;
    const row = panel.querySelector('transcript-segment-view-model')!;
    const outer = document.createElement('transcript-segment-view-model');
    row.replaceWith(outer);
    outer.append(row);
    expect(inspectPanel(panel)).toEqual({ state: 'message', status: 'ambiguous' });
  });

  it.each(['hidden', 'style="display: none"', 'style="visibility: hidden"'])('excludes a nested cue behind %s and keeps identical siblings', hide => {
    modernView('');
    const panel = document.body.firstElementChild!;
    const row = panel.querySelector('transcript-segment-view-model')!;
    row.after(row.cloneNode(true));
    row.querySelector('span[role="text"]')!.insertAdjacentHTML('beforeend',
      `<transcript-segment-view-model ${hide}>Hidden words.</transcript-segment-view-model>`);
    const cue = { startMs: 62000, text: 'Café & thé.' };
    expect(inspectPanel(panel)).toEqual({ state: 'ready', transcript: {
      syntheticTrackId, language: null, captionType: 'unknown', cues: [cue, cue],
    } });
  });

  it('treats a nested cue with an explicitly visible descendant as ambiguous', () => {
    modernView('');
    const panel = document.body.firstElementChild!;
    panel.querySelector('transcript-segment-view-model')!.insertAdjacentHTML('beforeend',
      `<transcript-segment-view-model style="visibility: hidden"><span role="text" style="visibility: visible">Nested words.</span>
      </transcript-segment-view-model>`);
    expect(inspectPanel(panel)).toEqual({ state: 'message', status: 'ambiguous' });
  });

  it('withholds success on conflicting selections, active search and pending content', () => {
    expect(modernView(`<ytd-transcript-footer-renderer>
      <div aria-checked="true">French</div><div aria-checked="true">English</div>
    </ytd-transcript-footer-renderer>`)).toMatchObject({ status: 'ambiguous' });
    expect(modernView('<textarea>filter</textarea>').state).toBe('filtered');
    expect(modernView('<yt-content-loading-renderer></yt-content-loading-renderer>').state).toBe('loading');
    expect(modernView('<transcript-segment-view-model></transcript-segment-view-model>').state).toBe('loading');
  });
});

describe('autonomous track identification', () => {
  const fr = 'Quand vous êtes dans une forêt, les arbres sont tout autour de vous et nous pouvons aussi les observer. ';
  const en = 'When you are in the woods, there are trees all around you and you can see their branches from here. ';
  const choices = ['Off', 'French (auto-generated)', 'English (auto-generated)'];

  it.each(['a distinct panel', 'a nested item'] as const)('ignores labels owned by %s', owner => {
    const player = document.createElement('div');
    player.className = 'html5-video-player';
    const menu = document.createElement('div');
    menu.className = 'ytp-settings-menu';
    player.append(menu);
    const tag = owner === 'a distinct panel' ? 'ytd-engagement-panel-section-list-renderer' : 'div';
    const attributes = owner === 'a nested item' ? ' class="ytp-menuitem" role="menuitem"' : '';
    const foreign = (label: string) => `<${tag}${attributes}><span class="ytp-menuitem-label">${label}</span></${tag}>`;
    menu.innerHTML = `
      <div class="ytp-menuitem">${foreign('Subtitles/CC')}<span class="ytp-menuitem-label">Quality</span></div>
      <div class="ytp-menuitem" role="menuitemradio"><span class="ytp-menuitem-label">Off</span></div>
      <div class="ytp-menuitem" role="menuitemradio">${foreign('French (auto-generated)')}
        <span class="ytp-menuitem-label">French${foreign(' (auto-generated)')}</span></div>`;
    document.body.append(player);
    try {
      const [quality, off, french] = Array.from(menu.children);
      for (const item of menu.querySelectorAll('.ytp-menuitem')) {
        vi.spyOn(item, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
      }
      expect(captionMenuLabel(quality, () => {})).toBe('quality');
      expect(playerMenuItems(player, () => {})).toEqual([quality, off, french]);
      expect(captionOptions([off, french], () => {})).toEqual(['fr:standard']);
    } finally {
      player.remove();
    }
  });

  function setup(page: SyntheticWatchPage, options: string[], during?: () => void, label = 'Subtitles/CC', optionsDelayMs = 20) {
    const doc = page.document;
    const player = doc.querySelector('.html5-video-player')!;
    const settings = doc.createElement('button');
    settings.className = 'ytp-settings-button';
    settings.setAttribute('aria-expanded', 'false');
    const menu = doc.createElement('div');
    menu.className = 'ytp-settings-menu';
    player.append(settings, menu);
    function rendered(element: HTMLElement) {
      vi.spyOn(element, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
    }
    rendered(settings);
    function row(name: string, role: string) {
      const item = doc.createElement('div');
      item.className = 'ytp-menuitem';
      item.setAttribute('role', role);
      const label = doc.createElement('span');
      label.className = 'ytp-menuitem-label';
      label.textContent = name;
      item.append(label);
      rendered(item);
      return item;
    }
    const selectTrack = vi.fn<(name: string) => void>();
    let selected = 'Off';
    settings.onclick = () => {
      const opening = settings.getAttribute('aria-expanded') === 'false';
      settings.setAttribute('aria-expanded', String(opening));
      menu.replaceChildren();
      if (!opening) return;
      const cc = row(label, 'menuitem');
      cc.onclick = () => {
        during?.();
        setTimeout(() => menu.replaceChildren(...options.map(name => {
          const item = row(name, 'menuitemradio');
          item.setAttribute('aria-checked', String(selected === name));
          item.onclick = () => {
            selected = name;
            for (const option of menu.children) option.setAttribute('aria-checked', String(option === item));
            selectTrack(name);
          };
          return item;
        })), optionsDelayMs);
      };
      setTimeout(() => menu.append(cc), 20);
    };
    return { settings, selectTrack };
  }

  async function identify(text: string, options = choices, trackLabel?: string) {
    let controls!: ReturnType<typeof setup>;
    const { result } = await read({ captionLanguage: null, trackLabel, cues: [{ at: '0:00', text }] }, {
      during: page => { controls = setup(page, options); },
    });
    expect(controls.selectTrack).not.toHaveBeenCalled();
    expect(controls.settings.getAttribute('aria-expanded')).toBe('false');
    return result;
  }

  it.each(['stable', 'loses a cue during general loading'] as const)('checks transcript completeness while waiting for the CC menu (%s)', async state => {
    let controls!: ReturnType<typeof setup>;
    const text = fr.repeat(24);
    const { result, page } = await read({ captionLanguage: null, cues: [{ at: '0:00', text }] }, {
      during: page => {
        const doc = page.document;
        controls = setup(page, choices, undefined, 'Subtitles/CC', 80);
        controls.settings.addEventListener('click', () => {
          if (state === 'stable') return;
          const list = doc.querySelector('ytd-transcript-segment-list-renderer')!;
          const extra = doc.createElement('ytd-transcript-segment-renderer');
          extra.innerHTML = '<div class="segment-timestamp">0:02</div><div class="segment-text">A later cue.</div>';
          const loading = doc.createElement('div');
          loading.setAttribute('role', 'progressbar');
          list.append(extra, loading);
          setTimeout(() => {
            extra.remove();
            loading.remove();
          }, 50);
        }, { once: true });
      },
    });
    if (state === 'stable') expect(result).toMatchObject({ status: 'success', track: {
      complete: true, qualityFlags: expect.arrayContaining(['track_hint_fr_automatic']),
      cues: [{ startMs: 0, endMs: null, text: text.trim() }],
    } });
    else expect(result).toEqual({ status: 'incomplete' });
    expect(controls.selectTrack).not.toHaveBeenCalled();
    expect(controls.settings.getAttribute('aria-expanded')).toBe('false');
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['ready', 'transient continuation', 'continuation with a detached cue list'] as const)('checks a %s panel while waiting for the CC menu', async state => {
    let controls!: ReturnType<typeof setup>;
    const text = fr.repeat(24);
    const initial = [{ at: '0:00', text }, ...cues.slice(1)];
    const { result, page } = await read({ captionLanguage: null, cues: initial }, {
      during: page => {
        const doc = page.document;
        controls = setup(page, choices, () => {
          if (state === 'ready') return;
          const list = doc.querySelector('ytd-transcript-segment-list-renderer')!;
          const marker = doc.createElement('ytd-continuation-item-renderer');
          const loading = doc.createElement('div');
          loading.setAttribute('role', 'progressbar');
          setTimeout(() => {
            if (state === 'continuation with a detached cue list') list.replaceWith(loading, marker);
            else list.after(loading, marker);
          }, 10);
          setTimeout(() => {
            if (state === 'continuation with a detached cue list') loading.replaceWith(list);
            else loading.remove();
            marker.remove();
          }, 50);
        }, 'Subtitles/CC', 80);
      },
    });
    if (state === 'ready') {
      expect(result).toMatchObject({ status: 'success', track: {
        qualityFlags: expect.arrayContaining(['track_hint_fr_automatic']),
        cues: [{ startMs: 0, endMs: null, text: text.trim() }, ...expectedCues.slice(1)],
      } });
    } else {
      expect(result).toEqual({ status: 'incomplete' });
    }
    expect(controls.selectTrack).not.toHaveBeenCalled();
    expect(controls.settings.getAttribute('aria-expanded')).toBe('false');
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each(['search alone', 'search with a continuation'] as const)('stops on transient %s while waiting for the CC menu', async state => {
    let controls!: ReturnType<typeof setup>;
    let searchAtMenuClose: string | undefined;
    const { result, page } = await read({ captionLanguage: null }, {
      during: page => {
        const doc = page.document;
        controls = setup(page, choices, () => {
          const input = doc.querySelector<HTMLInputElement>('ytd-transcript-search-box-renderer input')!;
          const list = doc.querySelector('ytd-transcript-segment-list-renderer')!;
          const marker = doc.createElement('ytd-continuation-item-renderer');
          controls.settings.addEventListener('click', () => { searchAtMenuClose = input.value; }, { once: true });
          setTimeout(() => {
            input.value = 'café';
            if (state === 'search with a continuation') list.append(marker);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }, 10);
          setTimeout(() => {
            input.value = '';
            marker.remove();
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }, 50);
        }, 'Subtitles/CC', 80);
      },
    });
    expect(result).toEqual({ status: 'incomplete' });
    expect(searchAtMenuClose).toBe('café');
    expect(controls.selectTrack).not.toHaveBeenCalled();
    expect(controls.settings.getAttribute('aria-expanded')).toBe('false');
    expect(page.interactions).toContain('close transcript');
    expect(panelIsOpen(page)).toBe(false);
  });

  it.each([
    [fr.repeat(24), choices, 'fr'],
    [fr.repeat(24), ['Off', 'French (auto-generated)', 'English (United States) (auto-generated)'], 'fr'],
    [fr.repeat(24), ['Désactivés', 'Français (Canada) (générés automatiquement)', 'Anglais (États-Unis)'], 'fr'],
    [en.repeat(24), ['Off', 'English (United Kingdom) (auto-generated)'], 'en'],
    [en.repeat(24), ['Désactivés', 'Anglais (générés automatiquement)'], 'en'],
  ] as const)('corroborates unlabeled speech with the delayed CC menu (case %#)', async (text, options, language) => {
    expect(await identify(text, [...options])).toMatchObject({ status: 'success', track: {
      language: 'und', captionType: 'unknown', trackKey: 'panel:reader-fixture',
      qualityFlags: ['second_resolution', `track_hint_${language}_automatic`, 'unknown_caption_type', 'unknown_language'],
    } });
  });

  it.each([
    [en, ['Off', 'English', 'French', 'Spanish', 'French (auto-generated)'], 'en', 'manual'],
    [fr, ['Désactivés', 'Anglais (générés automatiquement)', 'Français'], 'fr', 'manual'],
    [fr, ['Off', 'English', 'French (auto-generated)'], 'fr', 'automatic'],
    [fr, ['Off', 'French', 'French (auto-generated)'], 'fr', 'unknown'],
    [fr, [...choices, 'French'], 'fr', 'unknown'],
  ] as const)('uses only matching choices for mixed menus (case %#)', async (text, options, language, captionType) => {
    expect(await identify(text.repeat(24), [...options])).toMatchObject({ status: 'success', track: {
      language: 'und', captionType: 'unknown', trackKey: 'panel:reader-fixture',
      qualityFlags: ['second_resolution', `track_hint_${language}_${captionType}`, 'unknown_caption_type', 'unknown_language'],
    } });
  });

  it.each([
    [fr, choices],
    [fr.repeat(10) + en.repeat(10) + fr.repeat(10), choices],
    ['vous '.repeat(500), choices],
    [fr.repeat(24), ['Off', 'English (auto-generated)']],
    [fr.repeat(24), ['French']],
    [fr.repeat(24), ['Off', 'French', 'Français']],
    [fr.repeat(24), ['Off', 'French', 'Other']],
    [fr.repeat(24), ['Off', 'French', 'English (United States) (auto-translated)']],
    [fr.repeat(24), ['Off', 'French', 'English (unrecognized) (auto-generated)']],
    [fr.repeat(24), ['Off', 'French (Canada)', 'French (France)']],
    [fr.repeat(24), ['Off', 'French (auto-translated)', 'French']],
    [fr.repeat(24), [...choices, 'French (auto-generated)']],
    [fr.repeat(24), ['Off', 'French (auto-translated)']],
    [fr.repeat(24), []],
  ] as const)('withholds uncertain metadata (case %#)', async (text, options) => {
    expect(await identify(text, [...options])).toMatchObject({ status: 'success', track: {
      language: 'und', captionType: 'unknown', qualityFlags: ['second_resolution', 'unknown_caption_type', 'unknown_language'],
    } });
  });

  it('requires an exact multiword bridge ending at the first new word', () => {
    const before = 'Dans la forêt nous pouvons observer';
    const after = 'plusieurs oiseaux';
    expect(alignedBoundary(before, after, 'nous pouvons observer plusieurs')).toBe(true);
    expect(alignedBoundary(before, after, 'nous pouvons observer plusieurs oiseaux')).toBe(false);
    expect(alignedBoundary(before, after, 'observer plusieurs')).toBe(false);
    expect(alignedBoundary(before, after, 'nous pouvons admirer plusieurs')).toBe(false);
  });

  it('omits diagnostic options from a submenu hidden before the click', async () => {
    const page = new SyntheticWatchPage({ videoId, syntheticTrackId, captionLanguage: null, cues });
    const openSubmenu = vi.fn();
    const { settings } = setup(page, choices, openSubmenu);
    const menu = page.document.querySelector<HTMLElement>('.ytp-settings-menu')!;
    const pending = readTranscriptPanel(page, videoId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const observer = new MutationObserver(() => {
      observer.disconnect();
      menu.style.visibility = 'hidden';
    });
    observer.observe(menu, { childList: true });
    await vi.advanceTimersByTimeAsync(budgetMs);
    const outcome = await pending;
    expect(outcome).toMatchObject({ status: 'read', transcript: { cues: cues.map((cue, i) => ({
      startMs: expectedCues[i].startMs, text: cue.text,
    })) } });
    expect(outcome.status === 'read' && outcome.transcript.trackOptions).toBeUndefined();
    expect(openSubmenu).not.toHaveBeenCalled();
    expect(settings.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    'match', 'conflict', 'cancel', 'inactive', 'short', 'enabled', 'missing', 'repeated',
    'restriction', 'restriction while waiting', 'navigation while waiting', 'acquisition timeout',
    'hidden cue', 'hidden caption', 'hidden CC', 'hidden settings', 'removed settings', 'hidden player',
    'inert cue', 'disabled track', 'disabled CC during cleanup', 'disabled CC and Off during cleanup',
  ] as const)('compares paused CC at native jumps (%s)', async mode => {
    const words = mode === 'repeated' ? Array<string>(4).fill('Encore') : ['Départ', 'Chaque', 'Parfois', 'Enfin'];
    const sample = words.map((word, i) => ({ at: `0:${i}0`, text: word + ' ' + fr.repeat(6) }));
    let video!: HTMLVideoElement;
    let button!: HTMLButtonElement;
    let controls!: ReturnType<typeof setup>;
    const jump = vi.fn();
    const toggleCC = vi.fn();
    const now = performance.now.bind(performance);
    const clock = mode === 'acquisition timeout' ? vi.spyOn(performance, 'now') : undefined;
    const awaitingCaption = ['missing', 'restriction while waiting', 'navigation while waiting'].includes(mode);
    const { result } = await read({ captionLanguage: null, cues: sample }, {
      during: (page, controller) => {
        const doc = page.document;
        Object.defineProperty(doc, 'visibilityState', { value: mode === 'inactive' ? 'hidden' : 'visible' });
        controls = setup(page, ['Off', 'French', 'French (auto-generated)']);
        const player = doc.querySelector('.html5-video-player')!;
        const menu = player.querySelector('.ytp-settings-menu')!;
        if (mode === 'disabled track') {
          new MutationObserver(() => {
            menu.querySelector('[aria-checked="false"]:not([aria-disabled])')?.setAttribute('aria-disabled', 'true');
          }).observe(menu, { childList: true });
        }
        video = player.querySelector('video')!;
        Object.defineProperties(video, {
          readyState: { value: 4 }, currentTime: { value: 1, writable: true }, paused: { value: true },
        });
        button = doc.createElement('button');
        button.className = 'ytp-subtitles-button';
        button.setAttribute('aria-pressed', String(mode === 'enabled'));
        button.onclick = () => {
          toggleCC();
          button.setAttribute('aria-pressed', 'false');
        };
        const box = doc.createElement('div');
        box.className = 'caption-window';
        const text = doc.createElement('span');
        text.className = 'ytp-caption-segment';
        vi.spyOn(text, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
        const notice = doc.createElement('ytd-message-renderer');
        notice.textContent = 'This is a members-only video.';
        box.append(text);
        player.append(button, box);
        controls.selectTrack.mockImplementation(name => {
          button.setAttribute('aria-pressed', String(name !== 'Off'));
          const word = words[Math.floor(video.currentTime / 10)];
          text.innerText = name === 'Off' ? '' : name === 'French' && mode !== 'conflict'
            ? word + ' dans la forêt' : mode === 'short' ? 'observer. ' + word : 'pouvons aussi les observer. ' + word;
          if (mode === 'hidden caption' && name === 'French') box.style.visibility = 'hidden';
          if (mode === 'hidden CC' && name === 'French') button.style.visibility = 'hidden';
          if (mode.startsWith('disabled CC') && name === 'French') button.setAttribute('aria-disabled', 'true');
          if (mode === 'disabled CC and Off during cleanup' && name === 'French') menu.firstElementChild!.setAttribute('inert', '');
          if (mode === 'hidden settings' && name === 'French') controls.settings.style.visibility = 'hidden';
          if (mode === 'removed settings' && name === 'French') controls.settings.remove();
          if (mode === 'hidden player' && name === 'French') player.setAttribute('hidden', '');
          if (name === 'French (auto-generated)') {
            if (awaitingCaption) text.innerText = '';
            if (mode === 'restriction while waiting') {
              setTimeout(() => doc.querySelector('ytd-engagement-panel-section-list-renderer')!.append(notice), 100);
            }
            if (mode === 'navigation while waiting') setTimeout(() => page.navigate('EXAMPLE0002'), 100);
            clock?.mockReturnValue(now() + budgetMs);
          }
          if (mode === 'cancel') controller.abort();
          if (mode === 'restriction' && name === 'French') doc.querySelector('ytd-engagement-panel-section-list-renderer')!.append(notice);
          if (mode === 'restriction' && name === 'French (auto-generated)') notice.remove();
        });
        doc.addEventListener('click', event => {
          if (!(event.target as Element).closest('ytd-video-description-transcript-section-renderer')) return;
          setTimeout(() => {
            const panel = doc.querySelector('ytd-engagement-panel-section-list-renderer')!;
            const rows = sample.map(({ at, text }, index) => {
              const row = doc.createElement('transcript-segment-view-model');
              row.innerHTML = `<div class="ytwTranscriptSegmentViewModelTimestamp">${at}</div><span role="text">${text}</span>`;
              vi.spyOn(row, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
              if (mode === 'hidden cue' && index === 1) {
                row.style.visibility = 'hidden';
                for (const child of row.querySelectorAll<HTMLElement>('*')) child.style.visibility = 'visible';
              }
              if (mode === 'inert cue' && index === 1) row.setAttribute('inert', '');
              row.onclick = () => { jump(); video.currentTime = index * 10 + 0.3; };
              return row;
            });
            panel.replaceChildren(...rows);
          }, 0);
        });
      },
    });
    clock?.mockRestore();
    if (mode === 'cancel') expect(result.status).toBe('cancelled');
    else if (mode === 'acquisition timeout') expect(result).toEqual({ status: 'timeout' });
    else if (mode === 'navigation while waiting') {
      expect(result).toEqual({ status: 'identity_mismatch' });
      return;
    } else if (mode === 'missing') {
      expect(result).toMatchObject({ status: 'success', track: {
        language: 'und', captionType: 'unknown',
        cues: sample.map((cue, i) => ({ startMs: i * 10_000, endMs: null, text: cue.text.trim() })),
        qualityFlags: ['second_resolution', 'track_hint_fr_unknown', 'unknown_caption_type', 'unknown_language'],
      } });
    } else if (mode === 'restriction') {
      expect(result).toEqual({ status: 'restricted' });
      expect(controls.selectTrack.mock.calls).toEqual([['French']]);
    } else if (mode === 'restriction while waiting') expect(result).toEqual({ status: 'restricted' });
    else expect(result).toMatchObject({ status: 'success', track: { language: 'und', captionType: 'unknown',
      qualityFlags: expect.arrayContaining([mode === 'match' ? 'track_hint_fr_automatic' : 'track_hint_fr_unknown']) } });
    if (mode === 'inactive' || mode === 'enabled' || mode === 'disabled track') expect(controls.selectTrack).not.toHaveBeenCalled();
    if (mode === 'hidden cue' || mode === 'inert cue') expect(jump).not.toHaveBeenCalled();
    if (mode === 'hidden caption') expect(controls.selectTrack.mock.calls).toEqual([['French']]);
    if (mode === 'hidden CC' || mode === 'disabled CC during cleanup') {
      expect(toggleCC).not.toHaveBeenCalled();
      expect(controls.selectTrack.mock.calls).toEqual([['French'], ['Off']]);
    }
    if (mode === 'disabled CC and Off during cleanup') {
      expect(toggleCC).not.toHaveBeenCalled();
      expect(controls.selectTrack.mock.calls).toEqual([['French']]);
    }
    expect(video.currentTime).toBe(1);
    expect(button.getAttribute('aria-pressed')).toBe(String(
      mode === 'enabled' || mode === 'hidden player' || mode === 'disabled CC and Off during cleanup',
    ));
    expect(controls.settings.getAttribute('aria-expanded')).toBe(String(
      mode === 'hidden settings' || mode === 'removed settings' || mode === 'hidden player',
    ));
  });

  it('does not infer manual from a partially rendered menu with an advertised count', async () => {
    const { result } = await read({ captionLanguage: null, cues: [{ at: '0:00', text: fr.repeat(24) }] }, {
      during: page => setup(page, ['Off', 'French'], undefined, 'Subtitles/CC (2)'),
    });
    expect(result).toMatchObject({ status: 'success', track: { language: 'und', captionType: 'unknown' } });
  });

  it('never overrides an explicitly labeled track', async () => {
    expect(await identify(fr.repeat(24), choices, 'English')).toMatchObject({ track: {
      language: 'en', captionType: 'unknown', qualityFlags: ['second_resolution', 'unknown_caption_type'],
    } });
  });

  it('stops when opening settings reveals a panel restriction that the CC submenu would dismiss', async () => {
    const openSubmenu = vi.fn();
    let settings!: HTMLButtonElement;
    const { result, page } = await read({ captionLanguage: null }, {
      during: page => {
        const doc = page.document;
        const notice = doc.createElement('ytd-message-renderer');
        notice.textContent = 'This is a members-only video.';
        ({ settings } = setup(page, choices, () => {
          openSubmenu();
          notice.remove();
        }));
        const toggleSettings = settings.onclick;
        settings.onclick = event => {
          toggleSettings?.call(settings, event);
          if (settings.getAttribute('aria-expanded') === 'true') {
            doc.querySelector('ytd-engagement-panel-section-list-renderer')!.append(notice);
          }
        };
      },
    });
    expect(openSubmenu).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'restricted' });
    expect(settings.getAttribute('aria-expanded')).toBe('false');
    expect(page.interactions.at(-1)).toBe('close transcript');
  });

  it.each(['navigation', 'cancellation', 'replacement'])('rejects %s during the CC lookup', async mode => {
    const { result } = await read({ captionLanguage: null }, {
      during: (page, controller) => setup(page, choices, () => {
        if (mode === 'navigation') page.navigate('EXAMPLE0002');
        if (mode === 'cancellation') controller.abort();
        if (mode === 'replacement') page.document.querySelector('.segment-text')!.textContent = 'Different';
      }),
    });
    expect(result.status).toBe(mode === 'navigation' ? 'identity_mismatch' : mode === 'cancellation' ? 'cancelled' : 'ambiguous');
  });
});
