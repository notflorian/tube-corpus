import { JobRunner } from '../jobs/runner';
import { LocalCaptionProvider } from '../providers/local-captions';
import { YoutubeCatalog } from '../providers/youtube-catalog';
import { installCoordinator } from './coordinator';

let catalog: YoutubeCatalog | undefined;
let files = new Map<string, string>();

// Private worker integration point. Neither keys nor file contents travel in extension messages.
// After an eviction the operator must supply these inputs again and explicitly resume.
Object.assign(globalThis, {
  configureJobs(apiKey: string, filesByVideoId: Record<string, string>) {
    catalog = new YoutubeCatalog({ apiKey });
    files = new Map(Object.entries(filesByVideoId));
  },
});

installCoordinator(store => new JobRunner({
  store,
  get catalog() { return catalog; },
  providers: {
    local_import: {
      async acquire(video, policy, signal) {
        const text = files.get(video.videoId);
        // Without any configured file the worker lost its inputs, so the operator must supply them again.
        // A partial map only lacks this video, so settle that video alone and let later videos proceed.
        if (text === undefined) return { status: files.size ? 'local_input_missing' : 'auth_required' };
        return new LocalCaptionProvider({ format: 'json', text }).acquire(video, policy, signal);
      },
    },
  },
}));
