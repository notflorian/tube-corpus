import { describe, expect, it } from 'vitest';
import { acquireSyntheticTranscript } from '../../src/domain/acquisition';

const videoId = 'EXAMPLE0001';
const panel = {
  videoId,
  language: 'fr-CA',
  cues: [
    { text: ' Déjà vu.\nDeuxième ligne. ', startMs: 1250, endMs: 1590 },
    { text: 'Fin.', startMs: 1800, endMs: null },
  ],
};

describe('synthetic transcript acquisition', () => {
  it.each(['unverified', 'sign-in-required', 'restricted'] as const)(
    'stops before reading the panel when the session is %s',
    (session) => {
      const readPanel = () => {
        throw new Error('The transcript panel must not be read');
      };
      expect(acquireSyntheticTranscript(session, videoId, readPanel)).toEqual({ status: session });
    },
  );

  it('accepts known identity, actual language and precise cues without rewriting text', () => {
    expect(acquireSyntheticTranscript('user-confirmed', videoId, () => panel)).toEqual({
      status: 'success',
      transcript: { ...panel, source: 'synthetic-panel' },
    });
  });

  it('rejects a panel from a different video', () => {
    const readPanel = () => ({ ...panel, videoId: 'EXAMPLE0002' });
    expect(acquireSyntheticTranscript('user-confirmed', videoId, readPanel)).toEqual({
      status: 'video-mismatch',
    });
  });

  it('rejects a panel whose cue array has no entries', () => {
    const cues = [...panel.cues];
    delete cues[0];
    delete cues[1];

    expect(acquireSyntheticTranscript('user-confirmed', videoId, () => ({ ...panel, cues })))
      .toEqual({ status: 'invalid-transcript' });
  });

  it.each([
    { ...panel, cues: [] },
    { ...panel, cues: [{ ...panel.cues[0], text: '   ' }] },
    { ...panel, cues: [{ ...panel.cues[0], startMs: -1 }] },
    { ...panel, cues: [{ ...panel.cues[0], startMs: 1.25 }] },
    { ...panel, cues: [{ ...panel.cues[0], startMs: Infinity }] },
    { ...panel, cues: [{ ...panel.cues[0], endMs: 1249 }] },
    { ...panel, cues: [...panel.cues].reverse() },
    { ...panel, language: '' },
    { ...panel, language: 'French (Canada)' },
    { ...panel, language: 'und' },
    { ...panel, language: 'English' },
    { ...panel, language: 'zz' },
    { ...panel, videoId: 'invalid' },
    null,
  ])('rejects invalid transcript data %#', (invalidPanel) => {
    expect(acquireSyntheticTranscript('user-confirmed', videoId, () => invalidPanel)).toEqual({
      status: 'invalid-transcript',
    });
  });
});
