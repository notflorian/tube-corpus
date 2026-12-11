import { areValidCues, type Cue } from './cue';
import { isVideoId } from './identity';
import { isKnownLanguage } from './language';

export type SessionStatus =
  | 'unverified'
  | 'user-confirmed'
  | 'sign-in-required'
  | 'restricted';

interface PanelSnapshot {
  videoId: string;
  language: string;
  cues: Cue[];
}

export type AcquisitionResult =
  | { status: Exclude<SessionStatus, 'user-confirmed'> | 'video-mismatch' | 'invalid-transcript' }
  | { status: 'success'; transcript: PanelSnapshot & { source: 'synthetic-panel' } };

export function acquireSyntheticTranscript(
  session: SessionStatus,
  expectedVideoId: string,
  readPanel: () => PanelSnapshot | null,
): AcquisitionResult {
  if (session !== 'user-confirmed') return { status: session };

  const panel = readPanel();
  if (!panel || !isVideoId(panel.videoId)) return { status: 'invalid-transcript' };
  if (panel.videoId !== expectedVideoId) return { status: 'video-mismatch' };
  if (!isKnownLanguage(panel.language) || !areValidCues(panel.cues)) {
    return { status: 'invalid-transcript' };
  }

  return { status: 'success', transcript: { ...panel, source: 'synthetic-panel' } };
}
