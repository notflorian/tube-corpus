export function readSyntheticPanel(fragment: DocumentFragment) {
  const panel = fragment.querySelector<HTMLElement>('[data-video-id]');
  if (!panel) return null;

  return {
    videoId: panel.dataset.videoId ?? '',
    language: panel.lang,
    cues: Array.from(panel.querySelectorAll('p'), (cue) => ({
      text: cue.textContent ?? '',
      startMs: readOffset(cue.dataset.startMs),
      endMs: cue.dataset.endMs === undefined ? null : readOffset(cue.dataset.endMs),
    })),
  };
}

function readOffset(value: string | undefined): number {
  return value && /^\d+$/.test(value) ? Number(value) : NaN;
}
