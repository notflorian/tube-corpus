import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rolldownOptions: {
      input: {
        dashboard: 'dashboard.html',
        captions: 'captions.html',
        panel: 'panel.html',
        background: 'src/background/service-worker.ts',
      },
      output: {
        entryFileNames: '[name].js',
      },
    },
  },
});
