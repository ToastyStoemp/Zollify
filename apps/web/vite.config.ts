import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { buildStamp } from '../../scripts/build-version.mjs';

/**
 * Host entries published at stable, unhashed paths so `index.html` can carry a
 * static import map. They re-export the shell's own copies, so Rollup shares
 * one chunk between the shell and any runtime module - which is what keeps a
 * single Vue instance across the boundary.
 */
const HOST_ENTRIES = ['vue', 'vue-router', 'dexie', 'sdk', 'ui', 'shared'] as const;

/**
 * Heavy libraries a module loads on demand with `await import('jspdf')`, also
 * published at stable paths for the import map. Nothing in the shell imports
 * these entries statically, so they are fetched and parsed on first use, never
 * at startup. The list matches HOST_LAZY_EXTERNALS in scripts/module-vite.mjs.
 */
const LAZY_HOST_ENTRIES = ['jspdf', 'jspdf-autotable', 'xlsx'] as const;

const hostInputs = Object.fromEntries(
  [...HOST_ENTRIES, ...LAZY_HOST_ENTRIES].map((name) => [`host-${name}`, resolve(__dirname, `src/host/${name}.ts`)]),
);

/**
 * Build stamp shown in the sidebar and attached to diagnostic uploads,
 * MAJOR.MINOR.PATCH-<commit> - worked out in scripts/build-version.mjs, which
 * publish-shell.mjs uses too, so the app and the server agree on it.
 */
export default defineConfig({
  define: { __ZOLLIFY_VERSION__: JSON.stringify(buildStamp()) },
  plugins: [vue()],
  server: {
    // Pre-transform every lazy screen at startup, so the first visit to a page
    // pays only the network hop rather than a cold transform of its import graph.
    warmup: { clientFiles: ['./src/views/*.vue', './src/components/*.vue', '../../modules/*/src/views/*.vue'] },
    port: 5180,
    proxy: {
      // Same-origin in production; proxied in dev so the session cookie and
      // CORS rules behave identically in both.
      '/api': { target: 'http://localhost:8787', changeOrigin: false, ws: true },
      // Public module halves (events page, feed, widget) live on the gateway too.
      '/p': { target: 'http://localhost:8787', changeOrigin: false },
    },
  },
  build: {
    // The oldest WebView the app runs on, so esbuild rewrites any newer syntax
    // (class static blocks, say) instead of shipping a parse error to it. The
    // number is the import-map floor - see MIN_CHROME in public/webview-check.js,
    // which tells a device below it why nothing loads; src/compat.ts fills in
    // the newer calls. Costs about 2 kB of startup JS: below Chrome 91 esbuild
    // spells out optional chaining, around a V8 bug in it.
    target: 'chrome89',
    sourcemap: true,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        ...hostInputs,
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name.startsWith('host-')
            ? `host/${chunk.name.replace('host-', '')}.js`
            : 'assets/[name]-[hash].js',
      },
      // Host entries are referenced only by the import map, never by an import
      // in the graph, so their exports must survive tree-shaking.
      preserveEntrySignatures: 'allow-extension',
      onwarn(warning, warn) {
        // zod's own comments mention `@__PURE__` where Rollup cannot read it as an annotation;
        // Rollup drops those comments and nothing else changes. Other warnings still show.
        if (warning.code === 'INVALID_ANNOTATION' && /[\\/]node_modules[\\/]zod[\\/]/.test(warning.id ?? '')) return;
        warn(warning);
      },
    },
  },
});
