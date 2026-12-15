import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  build: {
    rolldownOptions: {
      input: {
        dashboard: 'dashboard.html',
        captions: 'captions.html',
        panel: 'panel.html',
        background: mode === 'jobs-demo' ? 'tests/fixtures/jobs-demo.ts' : 'src/background/service-worker.ts',
      },
      output: {
        entryFileNames: '[name].js',
      },
    },
  },
}));
