import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMPORT_MAP_HASH } from '../app';

/**
 * The Content-Security-Policy allows one inline script by its hash: the web
 * app's import map. Adding a host entry changes the map, and a hash left as it
 * was makes the browser refuse the map in production only - the dev server
 * sends no such policy - so a runtime module's `import 'vue'` fails there.
 */
describe('the CSP hash of the import map', () => {
  it('matches the import map in apps/web/index.html', () => {
    const html = readFileSync(resolve(__dirname, '../../../../apps/web/index.html'), 'utf8');
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)?.[1];
    expect(map).toBeDefined();
    expect(IMPORT_MAP_HASH).toBe(`sha256-${createHash('sha256').update(map!).digest('base64')}`);
  });
});
