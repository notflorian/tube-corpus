import { createHash } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it } from 'vitest';
import { exportCollection, singleDocument } from '../../src/export/collection';
import { validateMarkdown } from '../../src/export/markdown';
import { JobRunner } from '../../src/jobs/runner';
import { LocalCaptionProvider } from '../../src/providers/local-captions';
import { openCorpusStore } from '../../src/storage/corpus-store';
import { channel, channelId, video } from '../fixtures/records';
import { catalogVideoId as id } from '../fixtures/youtube-catalog';

it('exports only persisted imports after pagination, worker loss, rescan and incomplete refresh', async () => {
  const indexedDB = new IDBFactory();
  const now = () => Date.parse('2026-12-10T14:00:00Z');
  const options = { provider: 'local_import' as const, preferredLanguages: ['fr'], refreshCompleted: false };
  const acquired: string[] = [];
  let pages = [[id(1)], [id(1), id(2)]];
  let complete = true;

  async function open() {
    const store = await openCorpusStore({ indexedDB, now });
    const runner = new JobRunner({
      store, now,
      catalog: {
        async resolveChannel() { return { channel, uploadsPlaylistId: 'uploads' }; },
        async resolveVideo(input) { return video(input); },
        async listUploads(_, cursor) {
          const index = Number(cursor);
          return { videoIds: pages[index], nextCursor: pages[index + 1] ? String(index + 1) : null };
        },
        async getVideos(_, ids) {
          return ids.map(key => {
            const source = video(key);
            source.metadata!.durationMs = 3_610_000;
            if (key === id(4)) source.availability = 'live_or_upcoming';
            if (key === id(5)) source.availability = 'unavailable';
            return source;
          });
        },
      },
      providers: {
        local_import: {
          async acquire(source, policy, signal) {
            const { videoId } = source;
            acquired.push(videoId);
            const text = JSON.stringify({
              videoId, trackKey: 'local.fr', language: 'fr', originalLanguage: 'fr',
              captionType: 'manual', translated: false, complete,
              cues: [
                { startMs: 42, endMs: 999, text: ' Cafe\u0301\n  noir ' },
                { startMs: 3_600_987, endMs: null, text: '東京' },
              ],
            });
            return new LocalCaptionProvider({ format: 'json', text }, () => new Date(now())).acquire(source, policy, signal);
          },
        },
      },
    });
    return { store, runner };
  }

  let { store, runner } = await open();
  async function finish(job: string) {
    for (let step = 0; step < 12 && (await store.getJob(job))?.status !== 'finished'; step++) await runner.step();
    expect((await runner.progress(job)).status).toBe('finished');
  }
  try {
    await runner.start('first', channelId, options);
    await runner.step();
    expect(await exportCollection(store, 'first', false, async () => {})).toMatchObject({
      partial: true, discoveryComplete: false, discovered: 1, counts: { pending: 1 }, exportedDocuments: 0,
    });
    await runner.step();
    await runner.step();
    expect(acquired).toEqual([id(1)]);
    store.close();
    ({ store, runner } = await open());
    await finish('first');
    const original = await singleDocument(store, 'first', id(1));
    expect((await store.getTrack(id(1), 'local.fr'))?.cues[1].startMs).toBe(3_600_987);

    pages = [[id(1), id(2)], [id(3), id(4), id(5)]];
    await runner.start('next', channelId, options);
    await finish('next');
    expect(acquired).toEqual([id(1), id(2), id(3)]);
    const files = new Map<string, Uint8Array>();
    const report = await exportCollection(store, 'next', false, async (path, bytes) => {
      expect(files.has(path)).toBe(false);
      files.set(path, bytes);
    });
    expect(report).toMatchObject({
      partial: true, discoveryComplete: true, discovered: 5, settled: 5, unresolved: 2,
      counts: { completed: 3, deferred_live: 1, unavailable: 1 }, exportedDocuments: 3,
    });
    expect(Object.values(report.counts).reduce((a, b) => a + b)).toBe(5);
    expect(new Set(report.inventory.map(item => item.videoId))).toEqual(new Set(pages.flat()));
    expect(files.size).toBe(4);
    expect(JSON.parse(new TextDecoder().decode(files.get('coverage.json')))).toEqual(report);
    const lines = '(0:00) Café noir\\\n(1:00:00) 東京';
    const sha = (input: string) => 'sha256:' + createHash('sha256').update(input).digest('hex');
    for (const key of [id(1), id(2), id(3)]) {
      const doc = await singleDocument(store, 'next', key);
      expect(doc.path).toBe('youtube/' + channelId + '/2026-09-15_' + key + '.md');
      expect(files.get(doc.path)).toEqual(doc.bytes);
      await validateMarkdown(doc.bytes, doc.path);
      expect(new TextDecoder().decode(doc.bytes).split('## Transcript\n\n')[1]).toBe(lines + '\n');
      expect(doc.hashes.transcript).toBe(sha(lines));
      expect(doc.hashes.content).toBe(sha(JSON.stringify({
        metadata_hash: doc.hashes.metadata, transcript_hash: sha(lines),
      })));
    }
    complete = false;
    await runner.start('refresh', channelId, { ...options, refreshVideoIds: [id(1)] });
    await finish('refresh');
    expect(acquired).toEqual([id(1), id(2), id(3), id(1)]);
    expect((await runner.progress('refresh')).counts.needs_review).toBe(1);
    expect((await singleDocument(store, 'first', id(1))).bytes).toEqual(original.bytes);
  } finally {
    store.close();
  }
});
