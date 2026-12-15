import './dashboard.css';
import './batch';
import { readSyntheticPanel } from '../content/synthetic-panel';
import { acquireSyntheticTranscript } from '../domain/acquisition';
import type { AcquisitionResult, SessionStatus } from '../domain/acquisition';

const session = document.querySelector<HTMLSelectElement>('#session')!;
const result = document.querySelector<HTMLElement>('#result')!;
const template = document.querySelector<HTMLTemplateElement>('#synthetic-panel')!;

const messages: Record<Exclude<AcquisitionResult['status'], 'success'>, string> = {
  unverified: 'Unverified session. Check the YouTube account or select the confirmed state to exercise the synthetic proof.',
  'sign-in-required': 'Sign-in required. Sign in to YouTube in this browser profile, then reassess the session.',
  restricted: 'Restricted access. Resolve the restriction through YouTube before reassessing.',
  'video-mismatch': 'Video identity mismatch.',
  'invalid-transcript': 'Invalid or empty transcript.',
};

session.value = 'unverified';
session.addEventListener('change', () => {
  result.textContent = '';
});

document.querySelector('#run-proof')!.addEventListener('click', () => {
  const outcome = acquireSyntheticTranscript(
    session.value as SessionStatus,
    'EXAMPLE0001',
    () => readSyntheticPanel(template.content),
  );
  if (outcome.status !== 'success') {
    result.textContent = messages[outcome.status];
    return;
  }

  const { videoId, language, cues } = outcome.transcript;
  result.textContent = [
    'Synthetic transcript check passed.',
    `Video ID: ${videoId}`,
    `Caption language: ${language}`,
    ...cues.map(({ startMs, endMs, text }) => `${startMs} ms → ${endMs === null ? 'unknown' : `${endMs} ms`}: ${text}`),
  ].join('\n');
});
