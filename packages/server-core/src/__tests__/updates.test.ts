import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerUpdateRoutes } from '../routes/updates';

/**
 * The self-update manifest publishes each flavour's SHA-256, so the app can
 * check the APK before the installer sees it - and still answers an old app
 * with the two fields it reads.
 */

let app: FastifyInstance;
let dir: string;
const apk = Buffer.from('not really an apk, but bytes all the same');

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zollify-updates-'));
  writeFileSync(join(dir, 'version.json'), JSON.stringify({ versionCode: 42, versionName: '6.0.0-abc' }));
  writeFileSync(join(dir, 'zollify-full.apk'), apk);
  app = Fastify();
  registerUpdateRoutes(app, dir);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('/api/updates/latest', () => {
  it('publishes the SHA-256 of every flavour that is built, next to the version', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/updates/latest' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      versionCode: 42,
      versionName: '6.0.0-abc',
      sha256: { full: createHash('sha256').update(apk).digest('hex') },
    });
  });

  it('passes on which content build the APKs carry and the lowest Android each installs on', async () => {
    writeFileSync(join(dir, 'version.json'), JSON.stringify({ versionCode: 43, versionName: '6.1.0-def1234', webVersion: '6.1.0-def1234', minSdk: { compat: 24, full: 26, carbon: 28 } }));
    const res = await app.inject({ method: 'GET', url: '/api/updates/latest' });
    expect(res.json()).toMatchObject({ versionCode: 43, versionName: '6.1.0-def1234', webVersion: '6.1.0-def1234', minSdk: { compat: 24, full: 26 } });
    writeFileSync(join(dir, 'version.json'), JSON.stringify({ versionCode: 42, versionName: '6.0.0-abc' }));
  });

  it('notices a new APK on disk', async () => {
    const next = Buffer.from('the next build, a different length');
    writeFileSync(join(dir, 'zollify-full.apk'), next);
    const res = await app.inject({ method: 'GET', url: '/api/updates/latest' });
    expect(res.json().sha256.full).toBe(createHash('sha256').update(next).digest('hex'));
  });
});
