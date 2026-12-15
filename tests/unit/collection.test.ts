import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import type { Job, JobItem } from '../../src/domain/jobs';
import { exportCollection, singleDocument } from '../../src/export/collection';
import { renderMarkdown } from '../../src/export/markdown';
import { toStorageError } from '../../src/storage/errors';
import { channelId, track, video } from '../fixtures/records';

function fixture(size: number) {
  const updatedAt = '2026-12-10T14:00:00Z';
  const job: Job = {
    channelId, jobId: 'fixture', createdAt: updatedAt, updatedAt, status: 'finished', error: null,
    options: { provider: 'synthetic', preferredLanguages: ['fr'], refreshCompleted: false },
    discovery: { cursor: null, complete: true },
  };
  const items: JobItem[] = Array.from({ length: size }, (_, index) => ({
    jobId: job.jobId, videoId: 'EXAMPLE' + String(index).padStart(4, '0'), status: 'completed',
    trackKey: 'default', updatedAt, attempts: 1, generation: 1, retryAt: null, lease: null, error: null,
  }));
  const store = {
    async snapshot() { return { job, items, retryAt: null }; },
    async listTrackKeys() { return ['default', 'other', 'Other', 'incomplete']; },
    async exportMarkdown(id: string, trackKey: string, additionalTrack = false) {
      const persisted = {
        ...track(id, { trackKey, complete: trackKey !== 'incomplete' }), contentRevision: 1, updatedAt,
      };
      return renderMarkdown(video(id), persisted, { additionalTrack }).catch(error => { throw toStorageError(error); });
    },
  };
  return { job, items, store };
}

it('writes a complete 1,000-video equal-title directory with exactly the expected filenames', async () => {
  const { items, store } = fixture(1000);
  const root = await mkdtemp(join(tmpdir(), 'collection-'));
  try {
    await exportCollection(store, 'fixture', false, async (path, bytes) => {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
    });
    const report = JSON.parse(await readFile(join(root, 'coverage.json'), 'utf8'));
    expect(report).toMatchObject({ partial: false, discovered: 1000, exportedVideos: 1000, exportedDocuments: 1000 });
    const names = items.map(i => '2026-09-15_' + i.videoId + '.md');
    expect((await readdir(join(root, 'youtube', channelId))).sort()).toEqual(names);
    expect(report.documents.map((d: { path: string }) => d.path)).toEqual(names.map(n => 'youtube/' + channelId + '/' + n));
    const first = await singleDocument(store, 'fixture', items[0].videoId);
    expect(await readFile(join(root, first.path))).toEqual(Buffer.from(first.bytes));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it('keeps alternate identities distinct and lists incomplete, failed and unfinished work separately', async () => {
  const { job, items, store } = fixture(5);
  job.discovery = { limited: true, complete: false, cursor: null };
  job.options.limit = 10;
  job.status = 'paused';
  items[1].status = 'failed';
  items[1].error = { code: 'timeout', detail: 'never include diagnostics' };
  items[2].status = 'pending';
  items[3].status = 'restricted';
  items[4].trackKey = 'incomplete';
  const files = new Map<string, Uint8Array>();
  await exportCollection(store, job.jobId, true, async (path, bytes) => { files.set(path, bytes); });
  const report = JSON.parse(new TextDecoder().decode(files.get('coverage.json')));
  expect(report).toMatchObject({
    partial: true, discoveryComplete: false, filters: { limit: 10 }, discovered: 5, settled: 4,
    counts: { completed: 1, needs_review: 1, failed: 1, pending: 1, restricted: 1 }, unresolved: 4,
    exportedVideos: 1, inventory: [{ status: 'completed' }, { reason: 'timeout' }, { status: 'pending' },
      { status: 'restricted' }, { status: 'needs_review', reason: 'invalid_input' }],
  });
  expect(JSON.stringify(report)).not.toContain('diagnostics');
  expect(report.invalid).toHaveLength(2);
  expect(report.exportedDocuments).toBe(6);
  for (const key of ['default', 'other', 'Other']) {
    const doc = await store.exportMarkdown(items[0].videoId, key, key !== 'default');
    expect(files.get(doc.path)).toEqual(doc.bytes);
    const alternate = await store.exportMarkdown(items[4].videoId, key, true);
    expect(files.get(alternate.path)).toEqual(alternate.bytes);
    expect(report.documents).toContainEqual(expect.objectContaining({
      videoId: items[4].videoId, path: alternate.path, alternate: true,
    }));
  }
  await expect(singleDocument(store, job.jobId, items[2].videoId)).rejects.toThrow();
});

it.each([
  ['running', true], ['paused', true], ['cancelled', true], ['finished', false],
] as const)('reports exhaustive coverage for a %s job with every default exported', async (status, partial) => {
  const { job, store } = fixture(1);
  job.status = status;
  expect(await exportCollection(store, job.jobId, false, async () => {})).toMatchObject({
    status, partial, discoveryComplete: true, exportedVideos: 1, unresolved: 0, invalid: [],
  });
});

it('reports a missing default and still exports requested valid alternates', async () => {
  const { job, items, store } = fixture(1);
  items[0].trackKey = null;
  expect(await exportCollection(store, job.jobId, true, async () => {})).toMatchObject({
    partial: true, counts: { completed: 0, needs_review: 1 }, exportedVideos: 0, exportedDocuments: 3,
    inventory: [{ status: 'needs_review', reason: 'missing_selection' }], unresolved: 1,
  });
});

it('never publishes a report after collisions or interrupted writes', async () => {
  const { items, store } = fixture(2);
  items[1].videoId = items[0].videoId.toLowerCase();
  const paths: string[] = [];
  await expect(exportCollection(store, 'fixture', false, async path => { paths.push(path); })).rejects.toThrow(/Conflicting/);
  expect(paths).toHaveLength(1);
  await expect(exportCollection(store, 'fixture', false, async path => {
    paths.push(path);
    throw new Error('Disk full');
  })).rejects.toThrow('Disk full');
  expect(paths).not.toContain('coverage.json');
});
