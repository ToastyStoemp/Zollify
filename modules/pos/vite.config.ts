import { resolve } from 'node:path';
import { defineConfig } from 'vite';
// @ts-expect-error - plain-JS shared config, intentionally not typed
import { moduleViteConfig } from '../../scripts/module-vite.mjs';

const config = moduleViteConfig(__dirname);

// Tests only: `// @vitest-environment pos-client` mounts components with the
// client build of .vue files (see src/__tests__/helpers/client-env.ts).
if (process.env.VITEST) {
  config.resolve = { ...config.resolve, alias: { ...config.resolve?.alias, 'vitest-environment-pos-client': resolve(__dirname, 'src/__tests__/helpers/client-env.ts') } };
}

export default defineConfig(config);
