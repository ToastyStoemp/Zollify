import type { Environment } from 'vitest/runtime';

/**
 * Node, but with .vue files compiled the way the browser gets them (client
 * render functions, not SSR string renderers), so a component can be mounted
 * with the plain-object renderer in ./render.ts. Use it per file with
 * `// @vitest-environment pos-client` (aliased in vite.config.ts).
 */
export default {
  name: 'pos-client',
  viteEnvironment: 'client',
  setup: () => ({ teardown: () => undefined }),
} satisfies Environment;
