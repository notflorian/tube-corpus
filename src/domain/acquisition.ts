export type SessionStatus =
  | 'unverified'
  | 'user-confirmed'
  | 'sign-in-required'
  | 'restricted';

interface Cue {
  text: string;
  startMs: number;
  endMs: number | null;
}

interface PanelSnapshot {
  videoId: string;
  language: string;
  cues: Cue[];
}

export type AcquisitionResult =
  | { status: Exclude<SessionStatus, 'user-confirmed'> | 'video-mismatch' | 'invalid-transcript' }
  | { status: 'success'; transcript: PanelSnapshot & { source: 'synthetic-panel' } };

const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

// Intl.Locale only checks syntax, so words such as "English" or unassigned codes such as "zz"
// would pass. Requiring a display name for the primary subtag keeps only known languages.
function hasKnownLanguage(language: string): boolean {
  try {
    const primaryLanguage = new Intl.Locale(language).language;
    return primaryLanguage !== 'und' && languageNames.of(primaryLanguage) !== undefined;
  } catch {
    return false;
  }
}

export function acquireSyntheticTranscript(
  session: SessionStatus,
  expectedVideoId: string,
  readPanel: () => PanelSnapshot | null,
): AcquisitionResult {
  if (session !== 'user-confirmed') return { status: session };

  const panel = readPanel();
  if (!panel || !videoIdPattern.test(panel.videoId)) return { status: 'invalid-transcript' };
  if (panel.videoId !== expectedVideoId) return { status: 'video-mismatch' };
  if (!hasKnownLanguage(panel.language) || panel.cues.length === 0) {
    return { status: 'invalid-transcript' };
  }

  let previousStart = 0;
  for (const { text, startMs, endMs } of panel.cues) {
    if (
      !text.trim()
      || !Number.isSafeInteger(startMs)
      || startMs < previousStart
      || (endMs !== null && (!Number.isSafeInteger(endMs) || endMs < startMs))
    ) {
      return { status: 'invalid-transcript' };
    }
    previousStart = startMs;
  }

  return { status: 'success', transcript: { ...panel, source: 'synthetic-panel' } };
}
