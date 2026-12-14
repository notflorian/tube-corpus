import { defineConfig } from 'vite';

// Content scripts run as classic scripts and cannot import shared chunks, so the watch-page script is bundled alone.
export default defineConfig({
  publicDir: false,
  build: {
    emptyOutDir: false,
    lib: {
      entry: 'src/content/watch-page.ts',
      name: 'tubeCorpusContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
  },
});
