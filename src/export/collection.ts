import { changedSelection, countItems, hasCompleteCoverage } from '../domain/jobs';
import { selectionRejection, type CorpusStore } from '../storage/corpus-store';

type Source = Pick<CorpusStore, 'snapshot' | 'listTrackKeys' | 'exportMarkdown'>;
type Write = (path: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>;

export async function singleDocument(store: Source, jobId: string, videoId: string) {
  const { job, items } = await store.snapshot(jobId);
  const selected = items.find(item => item.videoId === videoId && item.status === 'completed');
  if (!selected?.trackKey) throw new Error('No completed result');
  const doc = await store.exportMarkdown(videoId, selected.trackKey, false, { job, primary: selected });
  if (!doc.path.startsWith('youtube/' + job.channelId + '/')) throw new Error('Channel changed');
  return doc;
}

// Freeze inventory at the click. Render sequentially, retaining only report
// metadata and path identities between documents. Publish the report last.
export async function exportCollection(store: Source, jobId: string, includeAlternates: boolean, write: Write) {
  const { job, items } = await store.snapshot(jobId);
  const paths = new Set<string>();
  const documents = [];
  const invalid = [];
  const coverage = [...items];
  let exportedVideos = 0;
  for (const [index, item] of items.entries()) {
    const { videoId, status, trackKey } = item;
    if (status !== 'completed') continue;
    if (!trackKey) {
      coverage[index] = changedSelection(item, 'missing_selection');
      invalid.push({ videoId, reason: 'missing_selection' });
    }
    const keys = includeAlternates ? await store.listTrackKeys(videoId) : [];
    for (const key of trackKey ? [trackKey, ...keys.filter(k => k !== trackKey)] : keys) {
      const alternate = key !== trackKey;
      let doc;
      try {
        doc = await store.exportMarkdown(videoId, key, alternate, alternate ? { job } : { job, primary: item });
      } catch (cause) {
        const reason = selectionRejection(cause);
        if (!alternate) coverage[index] = changedSelection(item, reason);
        invalid.push({ videoId, alternate, reason });
        continue;
      }
      const { path, documentId, hashes, bytes } = doc;
      if (!path.startsWith('youtube/' + job.channelId + '/') || paths.has(path.toLowerCase())) {
        throw new Error('Conflicting path or channel');
      }
      paths.add(path.toLowerCase());
      await write(path, bytes);
      documents.push({ videoId, path, documentId, hashes, alternate });
      if (!alternate) exportedVideos++;
    }
  }
  const { counts, settled } = countItems(coverage);
  const inventory = coverage.map(({ videoId, status, error }) => ({ videoId, status, reason: error?.code ?? null }));
  const report = {
    channelId: job.channelId, status: job.status, reason: job.error?.code ?? null,
    discoveryComplete: job.discovery.complete, limited: !!job.discovery.limited,
    filters: { ...job.options, includeAlternates }, discovered: items.length, settled, counts,
    exportedVideos, exportedDocuments: documents.length, unresolved: items.length - exportedVideos,
    partial: !hasCompleteCoverage(job, exportedVideos, items.length) || invalid.length > 0,
    inventory, documents, invalid,
  };
  await write('coverage.json', new TextEncoder().encode(JSON.stringify(report, null, 2)));
  return report;
}

export async function directoryWriter(parent: FileSystemDirectoryHandle, name: string): Promise<Write> {
  // The caller supplies a unique run directory. Never merge with an earlier export.
  try {
    await parent.getDirectoryHandle(name);
    throw new Error('Directory exists');
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
  }
  const root = await parent.getDirectoryHandle(name, { create: true });
  return async (path, bytes) => {
    const parts = path.split('/');
    const filename = parts.pop()!;
    let directory = root;
    for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
    const file = await directory.getFileHandle(filename, { create: true });
    const stream = await file.createWritable();
    try {
      await stream.write(bytes);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => undefined);
      throw error;
    }
  };
}
