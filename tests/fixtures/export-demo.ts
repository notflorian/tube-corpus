import { IDBFactory } from 'fake-indexeddb';
import { openCorpusStore } from '../../src/storage/corpus-store';
import { example } from './markdown';

const { source, selected } = example();
const { videoId, channel } = source;
const jobId = 'export-demo';
const store = await openCorpusStore({ indexedDB: new IDBFactory(), now: () => Date.parse(selected.extractedAt) });
try {
  await store.putChannel(channel);
  await store.createJob({ jobId, channelId: channel.channelId, status: 'running',
    options: { preferredLanguages: ['fr'], refreshCompleted: true } });
  await store.recordDiscoveryPage(jobId, {
    videos: [source], expectedRevision: 0, expectedCursor: null, cursor: null, complete: true,
  });
  for (const track of [selected, { ...selected, extractedAt: '2026-12-11T09:00:00Z',
    extractor: { name: 'tube-corpus', version: '1.0.1' } }]) {
    if (track !== selected) await store.requeueItem(jobId, videoId);
    await store.saveTranscriptResult(await store.claimItem(jobId, videoId, 'demo', 60_000), track);
    const { path, bytes } = await store.exportMarkdown(videoId, track.trackKey);
    console.log(path, '\n' + new TextDecoder().decode(bytes));
  }
} finally {
  store.close();
}
