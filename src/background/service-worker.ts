import { inputTimeoutMs } from '../domain/dashboard';
import { isVideoId } from '../domain/identity';
import { JobRunner } from '../jobs/runner';
import { LocalCaptionProvider } from '../providers/local-captions';
import { YoutubeCatalog } from '../providers/youtube-catalog';
import { installCoordinator } from './coordinator';

let catalog: YoutubeCatalog | undefined;
let files = new Map<string, File>();

// Only transfer a port through the service worker bootstrap. The key and File
// references stay off runtime messaging and never enter durable storage.
self.addEventListener('message', (event: MessageEvent) => {
  const client = event.source as unknown as { url?: string; type?: string } | null;
  const port = event.ports[0];
  if (client?.type !== 'window' || client.url !== chrome.runtime.getURL('dashboard.html')
    || event.data?.type !== 'local-inputs' || !port) return;
  const { deadline } = event.data;
  const remaining = deadline - Date.now();
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > inputTimeoutMs) return port.close();
  const timeout = setTimeout(() => port.close(), remaining);
  port.onmessage = ({ data }) => {
    port.onmessage = null;
    void navigator.locks.request('job-command', { ifAvailable: true }, async lock => {
      if (!lock || await hasRunningJob()) return port.postMessage('busy');
      if (Date.now() >= deadline) return port.postMessage('expired');
      const next = prepareInputs(data.key, data.files);
      if (Date.now() >= deadline) return port.postMessage('expired');
      catalog = next.catalog;
      files = next.files;
      port.postMessage(true);
    }).catch(() => port.postMessage(false)).finally(() => {
      clearTimeout(timeout);
      port.close();
    });
  };
  port.postMessage('ready');
});

function prepareInputs(key: string, selection: File[]) {
  const next = new Map<string, File>();
  for (const file of selection) {
    if (!(file instanceof File)) throw new Error();
    const id = file.name.replace(/\.json$/i, '');
    if (id === file.name || !isVideoId(id) || next.has(id)) throw new Error();
    next.set(id, file);
  }
  if (!next.size) throw new Error();
  return { catalog: new YoutubeCatalog({ apiKey: key }), files: next };
}

const { hasRunningJob } = installCoordinator(store => new JobRunner({
  store,
  get catalog() { return catalog; },
  providers: {
    local_import: {
      async acquire(video, policy, signal) {
        const file = files.get(video.videoId);
        if (file === undefined) return { status: files.size ? 'local_input_missing' : 'auth_required' };
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
        } catch {
          return { status: 'local_input_missing' };
        }
        return new LocalCaptionProvider({ format: 'json', text }).acquire(video, policy, signal);
      },
    },
  },
}), 'local_import', () => !!catalog && files.size > 0);
