import type { Environment } from 'vitest/runtime';

/**
 * Node, but with .vue files compiled the way the browser gets them (client
 * render functions, not SSR string renderers), so a component can be mounted
 * with the plain-object renderer in ./render.ts. Use it per file with
 * `// @vitest-environment pos-client` (aliased in vite.config.ts).
 *
 * Vue's v-model checks `instanceof Document / ShadowRoot`; empty stand-ins
 * let that check answer "no" instead of throwing.
 */
export default {
  name: 'pos-client',
  viteEnvironment: 'client',
  setup() {
    const g = globalThis as Record<string, unknown>;
    const added = ['Document', 'ShadowRoot'].filter((name) => !(name in g));
    for (const name of added) g[name] = class {};
    return { teardown: () => added.forEach((name) => delete g[name]) };
  },
} satisfies Environment;
