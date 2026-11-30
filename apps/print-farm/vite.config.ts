import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// Loaded from file:// by Electron, so every asset path is relative.
export default defineConfig({
  base: './',
  plugins: [vue()],
  // three.js (the 3D preview) is a chunk of its own, loaded from disk when a preview first opens.
  build: { outDir: 'dist', chunkSizeWarningLimit: 900 },
});
