import {
  isExtensionSender, maxPanelTextUnits, parsePanelRequest,
  type PanelCue, type PanelFailureStatus, type PanelOutcome, type PanelResponse, type PanelTranscript,
} from './panel-protocol';
import {
  alignedBoundary, captionMenuLabel, captionOptions, closeControl, closeLegacyMenuControl, detectBarrier, expandedPanelRows, findPanelEntry,
  hasOpenPanel, hasPanelProgressMarkers, hasPanelSearch, inspectPanel, isPanelOpen, isRendered, isRenderedControl,
  linkedLegacyMenu, linkedPanel, matchesCaptionMenu,
  playPauseControl, renderedWatch,
  ownsPlayerElement, ownsSurfaceElement, playerElements, playerMenuItems, urlVideoId, visibleCaption, watchPlayer, type PanelView,
} from './transcript-panel-dom';

/** The document and simulated URL used by the synthetic reader. */
export interface PanelPage {
  readonly document: Document;
  /** The current URL, read again at every checkpoint. */
  href(): string;
}

/** Why a session's signal was aborted. A timeout with cues already visible but not established as complete is `incomplete`. */
export type PanelStopReason = 'timeout' | 'cancelled' | 'superseded';

class Stop {
  constructor(readonly status: PanelFailureStatus) {}
}

type WaitForEvidence = <T>(probe: () => T | undefined, options: { timeoutMs: number; fallback: T }) => Promise<T>;
const playerInspectionLimitMs = 15_000;
const finalValidationReserveMs = 100;

// A click can open its panel after the session ends. Only the initiating session can resolve that open.
const pendingPanelOpens = new WeakMap<Document, symbol>();

/** Only a paused, foreground collection player with captions initially off can supply timing evidence. */
async function compareBoundaries(
  panel: Element, player: Element, settings: HTMLElement, items: HTMLElement[], transcript: PanelTranscript,
  choices: () => Promise<HTMLElement[]>, currentRadios: () => HTMLElement[], samePage: () => boolean,
  waitFor: WaitForEvidence, playerTimeLeft: () => number, check: () => void,
): Promise<void> {
  const doc = player.ownerDocument;
  const options = transcript.trackOptions ?? [];
  const video = playerElements<HTMLVideoElement>(player, 'video', check).next().value;
  const cc = playerElements<HTMLElement>(player, '.ytp-subtitles-button', check).next().value;
  const rows = expandedPanelRows(panel, check);
  const language = options.includes('fr:automatic') ? 'fr' : 'en';
  if (!video || !cc || !isRenderedControl(cc) || rows.length !== transcript.cues.length || rows.length < 4
    || doc.visibilityState !== 'visible' || !video.paused || video.readyState < 2 || player.classList.contains('ad-showing')
    || options.length !== 2 || !options.includes(`${language}:standard`) || !options.includes(`${language}:automatic`)
    || !matchesCaptionMenu(items, options, check) || items[0].getAttribute('aria-checked') !== 'true'
    || cc.getAttribute('aria-pressed') !== 'false') return;

  const origin = video.currentTime;
  const matches = new Set<string>();
  let off = items[0];
  const canCompare = () => playerTimeLeft() > 0 && doc.visibilityState === 'visible'
    && ownsPlayerElement(player, video) && ownsPlayerElement(player, cc) && isRenderedControl(cc)
    && video.paused && !player.classList.contains('ad-showing');
  const canRestore = () => samePage() && !player.classList.contains('ad-showing');
  const closeSettings = () => {
    if (settings.getAttribute('aria-expanded') !== 'true') return true;
    if (!ownsPlayerElement(player, settings) || !isRenderedControl(settings)) return false;
    settings.click();
    return true;
  };
  try {
    // Compare the rolling last word at native cue jumps, without playing the video.
    boundaries: for (let i = 1; i < Math.min(rows.length, 6); i++) {
      const cue = transcript.cues[i];
      const previous = transcript.cues[i - 1];
      if (cue.startMs > 60_000 || cue.startMs <= previous.startMs || cue.text.trim().split(/\s/u)[0].length < 2) continue;
      const row = rows[i];
      const canJump = () => ownsSurfaceElement(panel, row) && isRenderedControl(row);
      currentRadios();
      if (!canCompare() || !canJump() || !closeSettings()) break;
      currentRadios();
      if (!canCompare() || !canJump()) break;
      row.click();
      const positioned = () => canJump() && !video.seeking && video.readyState >= 2
        && Math.floor(video.currentTime) === cue.startMs / 1000;
      const ready = await waitFor(() => {
        currentRadios();
        return canCompare() ? positioned() || undefined : false;
      }, { timeoutMs: 2000, fallback: false });
      currentRadios();
      if (!canCompare() || !ready || !positioned()) break;
      let menu = await choices();
      const sameMenu = () => {
        const rendered = currentRadios();
        if (!canCompare() || menu.length !== rendered.length || !menu.every((item, j) => rendered[j] === item)
          || !matchesCaptionMenu(menu, options, check)) return false;
        off = menu[0];
        return true;
      };
      if (!sameMenu() || menu[0].getAttribute('aria-checked') !== 'true') break;
      let last = '';
      for (const kind of ['standard', 'automatic'] as const) {
        if (!sameMenu() || !positioned()) break boundaries;
        const index = options.indexOf(`${language}:${kind}`) + 1;
        if (!isRenderedControl(menu[index])) break boundaries;
        menu[index].click();
        const caption = await waitFor(() => {
          currentRadios();
          if (!canCompare()) return '';
          const text = visibleCaption(player, check);
          if (positioned() && cc.getAttribute('aria-pressed') === 'true' && text && text !== last) return text;
        }, { timeoutMs: 4500, fallback: '' });
        currentRadios();
        if (!caption || !canCompare() || !closeSettings()) break boundaries;
        menu = await choices();
        if (!sameMenu() || !positioned()) break boundaries;
        if (menu[index].getAttribute('aria-checked') !== 'true' || cc.getAttribute('aria-pressed') !== 'true') break boundaries;
        const aligned = alignedBoundary(previous.text, cue.text, caption);
        if (aligned !== (kind === 'automatic')) break boundaries;
        if (aligned) matches.add(caption.normalize('NFC').replace(/\s+/gu, ' ').toLowerCase());
        last = caption;
      }
      if (!sameMenu() || !isRenderedControl(menu[0]) || menu[0].getAttribute('aria-checked') !== 'false') break;
      menu[0].click();
      currentRadios();
      if (!canCompare() || cc.getAttribute('aria-pressed') !== 'false') break;
      if (matches.size >= 3) {
        transcript.alignedAutomatic = language;
        break;
      }
    }
  } finally {
    if (canRestore() && cc.getAttribute('aria-pressed') === 'true') {
      if (ownsPlayerElement(player, cc) && isRenderedControl(cc)) cc.click();
      // The confirmed Off choice can still be actionable when the CC toggle is unavailable.
      else if (ownsPlayerElement(player, off) && off.closest('.ytp-settings-menu') && isRenderedControl(off) && off.getAttribute('aria-checked') === 'false'
        && /^(off|désactivés?)$/u.test(captionMenuLabel(off, () => {}))) off.click();
    }
    if (canRestore() && ownsPlayerElement(player, video) && video.currentTime !== origin) video.currentTime = origin;
  }
}

/**
 * Opens the ordinary transcript panel of the requested video and reads its cues.
 *
 * Waits respond to DOM mutations, navigation, and input in the owned panel, within the caller's deadline.
 * Each wake-up rechecks the URL, the rendered video identity, navigation and
 * visible access barriers. A panel already open before this session is rejected, because it may still show another
 * video's transcript. The session restores the panel it opened on the same video and can dismiss its legacy
 * actions menu if cancelled before selecting the transcript. It checks identity after closing the panel and can
 * deliver the outcome synchronously before removing its navigation listeners.
 */
export async function readTranscriptPanel(
  page: PanelPage, videoId: string, signal: AbortSignal, remainingMs = () => Infinity,
  deliver?: (outcome: PanelOutcome) => void,
): Promise<PanelOutcome> {
  const doc = page.document;
  const view = doc.defaultView;
  const openAttempt = Symbol();
  let navigated = false;
  let identityConfirmed = false;
  let legacyMenu: { watch: Element; control: Element; popup: Element } | null = null;
  let opening: { watch: Element; control: Element; panel: Element } | null = null;
  let ownedPanel: Element | null = null;
  let partial = false;
  // Keep the marker's identity until its row boundary has been passed, even while the marker is detached.
  let pendingContinuation: { marker: HTMLElement; rowBoundary: number } | null = null;
  let observedRows: (PanelCue | undefined)[] | null = null;
  let observedRowCount = 0;
  let observedTextUnits = 0;
  let wake: (() => void) | null = null;
  const onNavigate = () => {
    navigated = true;
    wake?.();
  };
  const matchesLocation = () => !navigated && urlVideoId(page.href()) === videoId;
  const checkIdentity = () => {
    const watch = renderedWatch(doc);
    if (!matchesLocation() || watch === 'conflicting') throw new Stop('identity_mismatch');
    const renderedId = watch?.getAttribute('video-id');
    if ((identityConfirmed || renderedId) && renderedId !== videoId) throw new Stop('identity_mismatch');
    identityConfirmed ||= renderedId === videoId;
    return watch;
  };
  const checkInterrupted = (inspectingCues = false) => {
    if (signal.aborted && signal.reason !== 'timeout') throw new Stop('cancelled');
    if (signal.aborted || remainingMs() <= 0) {
      checkIdentity();
      throw new Stop(partial || inspectingCues ? 'incomplete' : 'timeout');
    }
  };
  const matchingWatch = () => {
    const watch = renderedWatch(doc);
    return watch && watch !== 'conflicting' && watch.getAttribute('video-id') === videoId
      && matchesLocation() ? watch : null;
  };
  const hasPanelProvenance = (panel: Element) => panel.getAttribute('data-synthetic-video-id') === videoId;
  const hasMenuProvenance = (watch: Element) => !legacyMenu
    || (legacyMenu.watch === watch && linkedLegacyMenu(watch, legacyMenu.control) === legacyMenu.popup);
  const hasPanelLink = (watch: Element) => opening && opening.watch === watch
    && ownsSurfaceElement(legacyMenu?.popup ?? watch, opening.control) && linkedPanel(watch, opening.control) === opening.panel;
  const claimPanel = (panel: Element) => {
    if (ownedPanel || pendingPanelOpens.get(doc) !== openAttempt) return;
    ownedPanel = panel;
    pendingPanelOpens.delete(doc);
  };
  const checkpoint = (afterClose = false) => {
    checkInterrupted();
    const visibleWatch = checkIdentity();
    const watch = identityConfirmed ? visibleWatch : null;
    const pendingOpen = pendingPanelOpens.get(doc);
    const otherOpen = pendingOpen && pendingOpen !== openAttempt;
    const menuLinked = watch !== null && hasMenuProvenance(watch);
    const panelLinked = watch !== null && menuLinked && hasPanelLink(watch);
    const openPanel = opening && panelLinked && isPanelOpen(opening.panel, checkInterrupted) ? opening.panel : null;
    const panelMatches = openPanel !== null && hasPanelProvenance(openPanel);
    // Establish ownership before a notice can stop the read, so an already opened panel can be closed.
    if (openPanel && panelMatches) claimPanel(openPanel);
    const panelNoticeScope = panelLinked && (panelMatches || (afterClose && !openPanel)) ? ownedPanel : null;
    const barrier = detectBarrier(doc, checkInterrupted, visibleWatch, [menuLinked ? legacyMenu?.popup : null, panelNoticeScope]);
    if (barrier) throw new Stop(barrier);
    if (otherOpen || (watch && !menuLinked) || (opening && !panelLinked)
      || (openPanel && !panelMatches) || (!openPanel && ownedPanel && !afterClose)) throw new Stop('ambiguous');
    return watch;
  };
  const checkOwnedPanel = () => {
    const watch = checkpoint();
    if (!ownedPanel) throw new Stop('ambiguous');
    return watch;
  };
  const sameCue = (first: PanelCue, second: PanelCue) => first.startMs === second.startMs && first.text === second.text;
  const readPanel = (panel: Element): PanelView => {
    const state = inspectPanel(panel, checkInterrupted, pendingContinuation?.marker);
    checkInterrupted(state.state === 'ready' || state.state === 'filtered' || state.state === 'continuation'
      || (state.state === 'loading' && state.partial));
    if (state.state === 'filtered') throw new Stop('incomplete');
    const markers = 'markers' in state ? state.markers : [];
    // The panel exposes one shared cue list, so growth cannot be attributed to overlapping continuations.
    if (markers.length > 1) throw new Stop('incomplete');
    let rows: (PanelCue | null)[] | undefined;
    if ('rows' in state) rows = state.rows;
    else if (state.state === 'ready') rows = state.transcript.cues;
    else if (state.state === 'empty' || (state.state === 'message' && state.status === 'no_captions')) rows = [];
    if (!rows) return state;
    // Keep positions from pending rows and ready snapshots even if the source temporarily disappears.
    observedRowCount = Math.max(observedRowCount, rows.length);
    if (!observedRows && !markers.length && state.state !== 'loading') return state;
    // General loading can temporarily hide or detach previously readable rows. Keep their evidence until it settles.
    const allowMissingRows = state.state === 'loading' && (state.deferredSource || (!markers.length && !pendingContinuation));
    observedRows ??= [];
    for (let index = 0; index < Math.max(rows.length, observedRows.length); index++) {
      checkInterrupted(true);
      const observed = observedRows[index];
      const current = rows[index];
      if (observed && (current ? !sameCue(current, observed) : !allowMissingRows)) throw new Stop('incomplete');
      if (current && !observed) {
        observedTextUnits += current.text.length;
        if (observedTextUnits > maxPanelTextUnits) throw new Stop('malformed');
        observedRows[index] = current;
      }
    }
    const readablePrefixLength = 'readablePrefixLength' in state ? state.readablePrefixLength : rows.length;
    const [marker] = markers;
    if (marker && marker !== pendingContinuation?.marker) {
      if (pendingContinuation && readablePrefixLength <= pendingContinuation.rowBoundary) throw new Stop('incomplete');
      pendingContinuation = { marker, rowBoundary: observedRowCount };
    }
    // A removed marker can precede its cues. Filling an existing row does not establish progress.
    if (!marker && pendingContinuation && readablePrefixLength > pendingContinuation.rowBoundary) {
      pendingContinuation = null;
    }
    // A row whose cue was unreadable still has to be accounted for after loading clears.
    if (!marker && (pendingContinuation || rows.length < observedRowCount)) {
      return { state: 'loading', partial: true, markers, rows, readablePrefixLength };
    }
    return state;
  };
  const validateSnapshot = (panel: Element, transcript: PanelTranscript) => {
    const current = readPanel(panel);
    if (current.state === 'message') throw new Stop(current.status === 'no_captions' ? 'incomplete' : current.status);
    if (current.state === 'malformed') throw new Stop('malformed');
    if (current.state !== 'ready') throw new Stop('incomplete');
    // Player-derived hints are independent of the displayed snapshot.
    const { cues, language, captionType, syntheticTrackId } = current.transcript;
    if (syntheticTrackId !== transcript.syntheticTrackId || language !== transcript.language || captionType !== transcript.captionType
      || cues.length !== transcript.cues.length || !cues.every((cue, index) => {
        checkInterrupted(true);
        return sameCue(cue, transcript.cues[index]);
      })) throw new Stop('ambiguous');
  };
  const waitFor = <T>(probe: () => T | undefined, optional?: { timeoutMs: number; fallback: T }) => new Promise<T>((resolve, reject) => {
    let done = false;
    const onWake = () => run(probe);
    const onInput = (event: Event) => {
      const target = event.target as Node | null;
      if (ownedPanel && target?.nodeType === Node.ELEMENT_NODE && target.ownerDocument === doc
        && ownsSurfaceElement(ownedPanel, target as Element)) queueMicrotask(onWake);
    };
    const observer = new MutationObserver(onWake);
    const timer = optional && setTimeout(() => run(() => probe() ?? optional.fallback), optional.timeoutMs);
    function settle(action: () => void) {
      if (done) return;
      done = true;
      wake = null;
      if (timer !== undefined) clearTimeout(timer);
      observer.disconnect();
      doc.removeEventListener('input', onInput, true);
      signal.removeEventListener('abort', onWake);
      action();
    }
    function run(read: () => T | undefined) {
      if (done) return;
      try {
        checkInterrupted();
        const value = read();
        checkInterrupted();
        if (value !== undefined) settle(() => resolve(value));
      } catch (error) {
        settle(() => reject(error));
      }
    }
    signal.addEventListener('abort', onWake, { once: true });
    doc.addEventListener('input', onInput, true);
    observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });
    wake = onWake;
    onWake();
  });

  let outcome: PanelOutcome;
  doc.addEventListener('yt-navigate-start', onNavigate);
  view?.addEventListener('popstate', onNavigate);
  try {
    const clicked = new Set<Element>();
    const nextEntry = () => {
      const watch = checkpoint();
      if (!watch) return undefined;
      if (hasOpenPanel(watch, checkInterrupted)) throw new Stop('ambiguous');
      const entry = findPanelEntry(watch, checkInterrupted, legacyMenu?.popup);
      return entry && (entry.kind === 'stop' || !clicked.has(entry.element)) ? entry : undefined;
    };
    await waitFor(nextEntry);
    const watch = checkpoint();
    let entry = nextEntry();
    if (entry?.kind !== 'stop') {
      playPauseControl(watchPlayer(watch, checkInterrupted), checkInterrupted)?.click();
      entry = nextEntry();
    }
    while (entry?.kind !== 'button') {
      if (entry?.kind === 'stop') throw new Stop(entry.status);
      if (entry) {
        clicked.add(entry.element);
        if (entry.kind === 'menu') {
          const watch = checkpoint();
          if (!watch) throw new Stop('ambiguous');
          legacyMenu = { watch, control: entry.element, popup: entry.popup };
        }
        entry.element.click();
      }
      await waitFor(nextEntry);
      // Other mutation observers can replace the entry before the wait resumes.
      entry = nextEntry();
    }
    const control = entry.element;
    const openingWatch = checkpoint();
    if (!openingWatch) throw new Stop('ambiguous');
    const panel = linkedPanel(openingWatch, control);
    if (!panel || isPanelOpen(panel, checkInterrupted)) throw new Stop('ambiguous');
    opening = { watch: openingWatch, control, panel };
    if (!hasPanelLink(openingWatch)) throw new Stop('ambiguous');
    pendingPanelOpens.set(doc, openAttempt);
    control.click();

    const continued = new WeakSet<HTMLElement>();
    const panelOutcome = (): PanelTranscript | null | undefined => {
      checkpoint();
      if (!ownedPanel) return undefined;
      const view = readPanel(panel);
      switch (view.state) {
        case 'message':
          if (view.status === 'no_captions') return null;
          throw new Stop(view.status);
        case 'malformed': throw new Stop('malformed');
        case 'loading':
          partial ||= view.partial;
          return undefined;
        case 'continuation':
          partial = true;
          // Bringing the continuation into view is the panel's ordinary way to load further cues.
          if (view.element && !continued.has(view.element)) {
            continued.add(view.element);
            // Growth during general loading cannot satisfy a continuation we are about to activate.
            pendingContinuation = { marker: view.element, rowBoundary: observedRowCount };
            view.element.scrollIntoView({ block: 'end' });
          }
          return undefined;
        case 'ready': return view.transcript;
        default: return undefined;
      }
    };
    let transcript = await waitFor(panelOutcome);
    while (transcript === null) {
      checkOwnedPanel();
      const current = readPanel(panel);
      if (current.state === 'message') throw new Stop(current.status);
      transcript = await waitFor(panelOutcome);
    }
    partial = false;
    // Player selection alone is independent of the displayed transcript.
    const playerWatch = checkOwnedPanel();
    const player = watchPlayer(playerWatch, checkInterrupted);
    const settings = player && playerElements<HTMLElement>(player, '.ytp-settings-button', checkInterrupted).next().value;
    if (player && settings && transcript.language === null && transcript.captionType === 'unknown'
      && settings.getAttribute('aria-expanded') === 'false' && isRenderedControl(settings)) {
      const playerDeadline = performance.now() + playerInspectionLimitMs;
      const playerTimeLeft = () => Math.min(playerDeadline - performance.now(), remainingMs() - finalValidationReserveMs);
      const waitForEvidence: WaitForEvidence = (probe, { timeoutMs, fallback }) =>
        waitFor(() => {
          if (playerTimeLeft() <= 0) return fallback;
          const evidence = probe();
          return playerTimeLeft() > 0 ? evidence : fallback;
        }, {
          timeoutMs: Math.max(0, Math.min(timeoutMs, playerTimeLeft())), fallback,
        });
      const current = () => {
        const watch = checkOwnedPanel();
        // Track panel progress during diagnostics without rereading a settled cue list on player updates.
        if (partial || hasPanelProgressMarkers(panel, checkInterrupted) || hasPanelSearch(panel, checkInterrupted)) {
          const state = readPanel(panel);
          partial = pendingContinuation !== null || (state.state === 'loading' && state.partial);
        }
        const activePlayer = watchPlayer(watch, checkInterrupted);
        if (activePlayer !== player && (activePlayer || !watch || !ownsSurfaceElement(watch, player))) throw new Stop('identity_mismatch');
        if (!activePlayer) return [];
        const items = playerMenuItems(player, checkInterrupted);
        checkInterrupted();
        return items;
      };
      const currentRadios = () => current().filter(item => item.getAttribute('role') === 'menuitemradio');
      const submenuControls = () => current().flatMap(item => {
        const label = captionMenuLabel(item, checkInterrupted);
        const match = /^(?:subtitles\/cc|sous-titres)(?:\s*\((\d+)\))?$/u.exec(label);
        return match ? [{ item, count: match[1] }] : [];
      });
      const optionalMenu = { timeoutMs: 2000, fallback: [] as HTMLElement[] };
      const sameItems = (items: HTMLElement[], rendered: HTMLElement[]) =>
        items.length === rendered.length && items.every((item, index) => item === rendered[index]);
      let openedSettings = false;
      const choices = async () => {
        current();
        if (playerTimeLeft() <= 0) return [];
        if (settings.getAttribute('aria-expanded') === 'false') {
          if (!ownsPlayerElement(player, settings) || !isRenderedControl(settings)) return [];
          openedSettings = true;
          settings.click();
        }
        const cc = await waitForEvidence(() => {
          const controls = submenuControls().map(({ item }) => item);
          return controls.length ? controls : undefined;
        }, optionalMenu);
        const controls = submenuControls();
        if (playerTimeLeft() <= 0 || cc.length !== 1 || controls.length !== 1 || cc[0] !== controls[0].item) return [];
        const [{ item, count }] = controls;
        if (!isRenderedControl(item)) return [];
        item.click();
        const items = await waitForEvidence(() => {
          const radios = currentRadios();
          return radios.length > 1 && (!count || radios.length === Number(count) + 1) ? radios : undefined;
        }, optionalMenu);
        const visible = currentRadios();
        return playerTimeLeft() > 0 && sameItems(items, visible) ? items : [];
      };
      const samePage = () => {
        const watch = matchingWatch();
        return watch !== null && watch === playerWatch && ownsSurfaceElement(watch, player)
          && (watchPlayer(watch) ?? player) === player;
      };
      try {
        const items = await choices();
        const visible = currentRadios();
        const options = playerTimeLeft() > 0 && sameItems(items, visible) ? captionOptions(items, checkInterrupted) : [];
        if (options.length) transcript.trackOptions = options;
        await compareBoundaries(panel, player, settings, items, transcript,
          choices, currentRadios, samePage, waitForEvidence, playerTimeLeft, checkInterrupted);
        current();
      } finally {
        const expanded = settings.getAttribute('aria-expanded');
        const menu = playerElements(player, '.ytp-settings-menu').next().value;
        if (openedSettings && samePage() && ownsPlayerElement(player, settings) && isRenderedControl(settings) && (expanded === 'true'
          || (expanded !== 'false' && menu && isRendered(menu)))) settings.click();
      }
    }
    checkOwnedPanel();
    validateSnapshot(panel, transcript);
    checkOwnedPanel();
    outcome = { status: 'read', transcript };
  } catch (error) {
    outcome = { status: error instanceof Stop ? error.status : 'ambiguous' };
  }

  try {
    try {
      const watch = matchingWatch();
      const panel = opening?.panel;
      if (panel && watch && hasMenuProvenance(watch) && hasPanelLink(watch) && isPanelOpen(panel) && hasPanelProvenance(panel)) {
        // The open may have completed just as interruption prevented the next checkpoint.
        claimPanel(panel);
        if (ownedPanel === panel) closeControl(panel)?.click();
      } else if (!opening && (outcome.status === 'cancelled' || outcome.status === 'timeout')
        && watch && legacyMenu && hasMenuProvenance(watch)) {
        closeLegacyMenuControl(legacyMenu.popup)?.click();
      }
      if (outcome.status === 'read' || (outcome.status === 'no_captions' && ownedPanel)) {
        // Include microtasks queued by the close control before validating the response.
        await Promise.resolve();
        checkpoint(true);
        if (ownedPanel && isPanelOpen(ownedPanel, checkInterrupted)) {
          if (outcome.status === 'read') validateSnapshot(ownedPanel, outcome.transcript);
          else {
            const current = readPanel(ownedPanel);
            if (current.state === 'message') {
              if (current.status !== 'no_captions') throw new Stop(current.status);
            } else if (current.state === 'malformed') throw new Stop('malformed');
            else throw new Stop(current.state === 'ready' || current.state === 'empty' ? 'ambiguous' : 'incomplete');
          }
        }
        checkInterrupted();
      }
    } catch (error) {
      if (outcome.status !== 'cancelled' && outcome.status !== 'timeout') {
        outcome = { status: error instanceof Stop ? error.status : 'ambiguous' };
      }
    }
    // The response must use the same checkpoint, with no promise turn in between.
    deliver?.(outcome);
    return outcome;
  } finally {
    doc.removeEventListener('yt-navigate-start', onNavigate);
    view?.removeEventListener('popstate', onNavigate);
  }
}

type SendResponse = (response: PanelResponse) => void;

/**
 * Builds the reader's message listener. It answers only well-formed requests from this extension's own pages, runs
 * one session at a time and lets a newer generation supersede the current one. Requests that are not newer than the
 * last accepted generation, and cancellations that do not name the active request, are ignored.
 */
export function createPanelMessageHandler(runtimeId: string, page: PanelPage, monotonic = () => performance.now()) {
  let active: { requestId: string; generation: number; videoId: string; controller: AbortController; start: () => void } | null = null;
  let reading = false;
  let lastGeneration = 0;

  return (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: SendResponse): true | undefined => {
    if (!isExtensionSender(sender, runtimeId)) return undefined;
    const request = parsePanelRequest(message);
    if (!request) return undefined;
    if (request.type === 'transcript-panel.cancel') {
      if (active?.requestId === request.requestId && active.generation === request.generation && active.videoId === request.videoId) {
        active.controller.abort('cancelled' satisfies PanelStopReason);
      }
      return undefined;
    }
    if (request.generation <= lastGeneration) return undefined;
    lastGeneration = request.generation;

    const controller = new AbortController();
    // The budget includes any wait for cleanup and can expire before the timer callback runs.
    const deadline = monotonic() + request.budgetMs;
    const remainingMs = () => deadline - monotonic();
    const timer = setTimeout(() => controller.abort('timeout' satisfies PanelStopReason), request.budgetMs);
    const respond = (outcome: PanelOutcome) => {
      clearTimeout(timer);
      if (active === session) active = null;
      sendResponse({
        type: 'transcript-panel.result', requestId: request.requestId, generation: request.generation, videoId: request.videoId,
        outcome,
      });
    };
    const stopWaiting = () => respond({ status: controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled' });
    const session = {
      requestId: request.requestId, generation: request.generation, videoId: request.videoId, controller,
      start() {
        controller.signal.removeEventListener('abort', stopWaiting);
        reading = true;
        void readTranscriptPanel(page, request.videoId, controller.signal, remainingMs, respond).finally(() => {
          // A replacement may inspect the document only after the previous reader has finished cleanup.
          reading = false;
          active?.start();
        });
      },
    };
    controller.signal.addEventListener('abort', stopWaiting, { once: true });
    const previous = active;
    active = session;
    previous?.controller.abort('superseded' satisfies PanelStopReason);
    if (!reading) active?.start();
    return true;
  };
}
