import { installCoordinator } from '../../src/background/coordinator';
import { JobRunner } from '../../src/jobs/runner';
import { channel, track, video } from './records';

// Separate worker entry for the opt-in jobs-demo build. All state survives worker eviction.
installCoordinator(store => new JobRunner({
  store,
  catalog: {
    async resolveChannel() { return { channel, uploadsPlaylistId: 'demo' }; },
    async listUploads() {
      const published = (await store.getJob('first'))?.status === 'finished' ? 6 : 3;
      return { videoIds: Array.from({ length: published }, (_, i) => 'DEMOVID000' + (i + 1)), nextCursor: null };
    },
    async getVideos(_, ids) { return ids.map(id => video(id)); },
    async resolveVideo(id) { return video(id); },
  },
  providers: {
    synthetic: {
      async acquire({ videoId }) {
        if (videoId === 'DEMOVID0002' && (await store.getJobItem('first', videoId))?.attempts === 1) {
          return { status: 'auth_required' };
        }
        return {
          status: 'success', track: track(videoId), evidence: 'authorized_import',
          selection: {
            requestedLanguage: null, actualLanguage: 'fr', reason: 'original_language', match: 'exact', fallback: false,
          },
        };
      },
    },
  },
}));
