import type { Channel, TranscriptTrackInput, Video } from '../../src/domain/records';

// Synthetic identifiers in the YouTube formats; they do not refer to real content.
export const channelId = 'UCSYNTHETIC0000000000001';
export const otherChannelId = 'UCSYNTHETIC0000000000002';

export const channel: Channel = {
  channelId,
  name: 'Synthetic Channel',
  handle: '@synthetic',
  url: `https://www.youtube.com/channel/${channelId}`,
};

export function video(videoId: string, overrides: Partial<Video> = {}): Video {
  return {
    videoId,
    channel,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    availability: 'available',
    metadata: {
      title: 'Same title for every fixture',
      description: { status: 'available', text: 'Line one.\n\nLine two with *markdown*.' },
      publishedAt: { value: '2026-09-15', precision: 'date' },
      durationMs: 5_250,
      language: 'fr',
      chapters: [{ startMs: 0, title: 'Introduction' }],
      authors: [],
      speakers: [],
    },
    ...overrides,
  };
}

export function track(videoId: string, overrides: Partial<TranscriptTrackInput> = {}): TranscriptTrackInput {
  return {
    videoId,
    trackKey: 'default',
    language: 'fr',
    originalLanguage: 'fr',
    captionType: 'automatic',
    translated: false,
    complete: true,
    source: 'synthetic',
    extractor: { name: 'tube-corpus', version: '0.1.0' },
    extractedAt: '2026-12-10T14:00:00Z',
    qualityFlags: [],
    sourceRevision: null,
    hashes: { content: null, transcript: null, metadata: null },
    cues: [
      { text: "Life insurance is the naïve saver's favorite", startMs: 0, endMs: 1_250 },
      { text: 'café choice.', startMs: 1_001, endMs: null },
      { text: 'café choice.', startMs: 1_999, endMs: 3_000 },
      { text: 'Déjà vu — 東京 — مرحبا', startMs: 3_007, endMs: null },
    ],
    ...overrides,
  };
}
