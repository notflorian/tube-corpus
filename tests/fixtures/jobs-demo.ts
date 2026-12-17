import { installCoordinator } from '../../src/background/coordinator';
import { JobRunner } from '../../src/jobs/runner';
import { CatalogError } from '../../src/providers/catalog-error';
import { parseChannelInput, parseVideoInput } from '../../src/providers/youtube-input';
import { channel, track, video } from './records';

// Separate worker entry for the opt-in jobs-demo build.
installCoordinator(store => new JobRunner({
  store,
  catalog: {
    async resolveChannel(input) {
      const selector = parseChannelInput(input);
      if ('id' in selector ? selector.id !== channel.channelId : selector.forHandle !== channel.handle) {
        throw new CatalogError('channel_not_found');
      }
      return { channel, uploadsPlaylistId: 'demo' };
    },
    async listUploads() {
      const jobs = await store.listJobsByChannel(channel.channelId);
      const published = jobs.some(j => j.status === 'finished' && !j.discovery.limited) ? 6 : 3;
      return { videoIds: Array.from({ length: published }, (_, i) => 'DEMOVID000' + (i + 1)), nextCursor: null };
    },
    async getVideos(_, ids) { return ids.map(id => video(id)); },
    async resolveVideo(input) {
      const { videoId } = parseVideoInput(input);
      if (!/^DEMOVID000[1-6]$/.test(videoId)) throw new CatalogError('video_not_found');
      return video(videoId);
    },
  },
  providers: {
    synthetic: {
      async acquire({ videoId }, _, signal) {
        const item = (await store.listJobItemsByVideo(videoId)).find(i => i.status === 'running');
        if (videoId === 'DEMOVID0001' && item?.jobId.startsWith('batch-') && item.attempts === 1) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 8000);
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
        }
        if (videoId === 'DEMOVID0002' && item?.attempts === 1) return { status: 'auth_required' };
        if (videoId === 'DEMOVID0003' && item?.jobId.startsWith('batch-')
          && !(await store.getJob(item.jobId))?.discovery.limited) return { status: 'local_input_missing' };
        return {
          status: 'success', track: track(videoId), evidence: 'authorized_import',
          selection: {
            requestedLanguage: null, actualLanguage: 'fr', reason: 'original_language', match: 'exact', fallback: false,
          },
        };
      },
    },
  },
}), 'synthetic', () => true);
