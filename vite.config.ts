import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rolldownOptions: {
      input: {
        dashboard: 'dashboard.html',
        captions: 'captions.html',
        background: 'src/background/service-worker.ts',
        content: 'src/content/watch-page.ts',
      },
      output: {
        entryFileNames: '[name].js',
      },
    },
  },
});
