import { TranscriptPanelProvider } from '../providers/transcript-panel';
import { transcriptPanelGate } from '../providers/transcript-panel-gate';
import { SyntheticPanelCollector, SyntheticWatchPage, type SyntheticWatchOptions } from './synthetic-watch-page';

interface Scenario {
  label: string;
  options: SyntheticWatchOptions;
  /** Simulated in-app navigation to another video while the panel is read. */
  navigateAfterMs?: number;
}

const videoId = 'EXAMPLE0001';
const scenarios: Record<string, Scenario> = {
  'modern-en': { label: 'Modern layout, English interface', options: {
    videoId, syntheticTrackId: 'modern-intro', ui: 'en', captionLanguage: 'en', trackLabel: 'English (auto-generated)',
    playing: true, panelDelayMs: 400,
    chapters: [{ beforeIndex: 0, title: 'Introduction' }],
    cues: [{ at: '0:01', text: 'Welcome to the synthetic transcript.' }, { at: '0:04', text: 'Bonjour, café & thé !' },
      { at: '0:04', text: 'Bonjour, café & thé !' }, { at: '12:30', text: 'The last cue is long before the end.' }],
  } },
  'modern-fr-long': { label: 'Modern layout, French interface, long video', options: {
    videoId, syntheticTrackId: 'modern-long', ui: 'fr', captionLanguage: 'fr', trackLabel: 'Français', panelDelayMs: 400,
    cues: [{ at: '59:59', text: 'Juste avant une heure.' }, { at: '1:00:00', text: 'Une heure pile.' },
      { at: '1:02:03', text: 'Même seconde, premier.' }, { at: '1:02:03', text: 'Même seconde, second.' }],
  } },
  'legacy-fr': { label: 'Legacy layout, French interface', options: {
    videoId, syntheticTrackId: 'legacy-intro', ui: 'fr', layout: 'legacy', captionLanguage: 'fr', panelDelayMs: 400,
    cues: [{ at: '0:02', text: 'Ancienne mise en page.' }, { at: '0:05', text: 'Deuxième repère.' }],
  } },
  continuation: { label: 'Outstanding continuation that loads', options: {
    videoId, syntheticTrackId: 'continued', captionLanguage: 'en', panelDelayMs: 200,
    cues: [{ at: '0:01', text: 'First batch.' }], continuation: { cues: [{ at: '0:09', text: 'Loaded on demand.' }], delayMs: 600 },
  } },
  stalled: { label: 'Continuation that never loads', options: {
    videoId, syntheticTrackId: 'stalled', captionLanguage: 'en',
    cues: [{ at: '0:01', text: 'Only the first batch.' }], continuation: 'stalled',
  } },
  search: { label: 'Active transcript search', options: {
    videoId, syntheticTrackId: 'filtered', captionLanguage: 'en', cues: [{ at: '0:01', text: 'Filtered view.' }], search: 'filtered',
  } },
  'no-captions': { label: 'No transcript offered', options: { videoId, captions: false } },
  'sign-in': { label: 'Sign-in prompt', options: { videoId, barrier: 'Sign in to watch this video', cues: [{ at: '0:01', text: 'Hidden.' }] } },
  navigation: { label: 'In-app navigation during the read', navigateAfterMs: 200, options: {
    videoId, syntheticTrackId: 'before-navigation', captionLanguage: 'en', panelDelayMs: 600,
    cues: [{ at: '0:01', text: 'Belongs to the first video.' }],
  } },
};

const select = document.querySelector<HTMLSelectElement>('#scenario')!;
const run = document.querySelector<HTMLButtonElement>('#run')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const output = document.querySelector<HTMLElement>('#result')!;
const interactions = document.querySelector<HTMLElement>('#interactions')!;

document.querySelector('#gate')!.textContent = transcriptPanelGate.live === 'enabled'
  ? 'Live YouTube acquisition: enabled by the operator gate.'
  : 'Live YouTube acquisition: disabled (live validation incomplete). This page reads synthetic data only.';
select.append(...Object.entries(scenarios).map(([value, { label }]) => new Option(label, value)));

let controller: AbortController | null = null;
cancel.addEventListener('click', () => controller?.abort());
run.addEventListener('click', async () => {
  const scenario = scenarios[select.value];
  const page = new SyntheticWatchPage(scenario.options);
  const provider = new TranscriptPanelProvider(new SyntheticPanelCollector(page), { timeoutMs: 5_000 });
  controller = new AbortController();
  run.disabled = select.disabled = true;
  cancel.disabled = false;
  output.textContent = 'Reading the synthetic panel…';
  interactions.textContent = '';
  if (scenario.navigateAfterMs !== undefined) setTimeout(() => page.navigate('EXAMPLE0002'), scenario.navigateAfterMs);
  try {
    const result = await provider.acquire({ videoId }, {}, controller.signal);
    output.textContent = JSON.stringify(result, null, 2);
  } finally {
    // The reader restores the panel after it reports, so the log is read once those interactions have run.
    await new Promise(resolve => setTimeout(resolve, 0));
    interactions.textContent = page.interactions.join(', ') || 'none';
    controller = null;
    run.disabled = select.disabled = false;
    cancel.disabled = true;
  }
});
