import type { TranscriptTrack, Video } from '../../src/domain/records';
import { track, video } from './records';

export const path = 'youtube/UC_EXAMPLE00000000000000/2026-09-15_EXAMPLE0001.md';

export function example() {
  const videoId = 'EXAMPLE0001';
  const channelId = 'UC_EXAMPLE00000000000000';
  const source: Video = video(videoId, {
    channel: { channelId, name: 'Finance Exemple', handle: null, url: `https://www.youtube.com/channel/${channelId}` },
    metadata: {
      title: "Comprendre l'assurance-vie", durationMs: 5000, language: 'fr',
      description: { status: 'available', text: "Une introduction au fonctionnement de l'assurance-vie." },
      publishedAt: { value: '2026-09-15', precision: 'date' }, chapters: null, authors: [], speakers: [],
    },
  });
  const selected: TranscriptTrack = {
    ...track(videoId), extractor: { name: 'tube-corpus', version: '1.0.0' },
    updatedAt: '2026-12-10T14:00:00Z', contentRevision: 1,
    cues: [
      { startMs: 0, endMs: 1001, text: "L'assurance-vie est le placement préféré" },
      { startMs: 1001, endMs: 3007, text: 'des Français. Et pourtant, beaucoup ne' },
      { startMs: 3007, endMs: null, text: 'comprennent pas comment elle marche.' },
    ],
  };
  return { source, selected };
}
