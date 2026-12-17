import { openCorpusStore } from '../storage/corpus-store';
import { directoryWriter, exportCollection, singleDocument } from '../export/collection';

declare global {
  interface Window {
    showDirectoryPicker(options: { mode: 'readwrite' }): Promise<FileSystemDirectoryHandle>;
  }
}

export async function download(jobId: string, includeAlternates: boolean, videoId?: string) {
  const parent = videoId ? null : await window.showDirectoryPicker({ mode: 'readwrite' });
  const store = await openCorpusStore({ indexedDB });
  try {
    if (parent) {
      const name = 'tube-corpus-' + crypto.randomUUID();
      const write = await directoryWriter(parent, name);
      const report = await exportCollection(store, jobId, includeAlternates, write);
      return (report.partial ? 'Partial coverage' : 'Complete coverage') + ' · ' + report.exportedDocuments
        + ' documents · ' + report.invalid.length + ' invalid. Check coverage.json in ' + name;
    }
    const { path, bytes } = await singleDocument(store, jobId, videoId!);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], { type: 'text/markdown' }));
    link.download = path.split('/').pop()!;
    try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30_000); }
    return 'Download requested for ' + link.download;
  } finally {
    store.close();
  }
}
