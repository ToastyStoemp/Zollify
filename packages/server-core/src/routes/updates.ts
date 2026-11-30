import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * Self-update for the Android app: a version manifest and one APK per
 * flavour, read from a directory the deploy fills (`apps/server/apk`,
 * written by `npm run android:pack` or `scripts/fetch-apks.mjs`). Nothing
 * here is committed to git - APKs are build output, not source.
 *
 * Public on purpose, like /api/health: an APK carries no account data, and a
 * device that cannot sign in (an expired session on an old build, say) still
 * needs to be able to update itself out of that state.
 *
 * The carbon flavour is deliberately never served: a myPOS Carbon terminal
 * takes its apps through myPOS's own channel.
 */
const FLAVORS = new Set(['compat', 'full']);

/** Hashes by file, recomputed only when the APK on disk changes (a deploy), not on every check. */
const hashes = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

/**
 * SHA-256 of a flavour's APK, published with the version so the app checks
 * the file it downloaded before handing it to the installer (UpdaterPlugin.kt).
 * Null when that flavour is not built.
 */
export function apkSha256(path: string): string | null {
  if (!existsSync(path)) return null;
  const { mtimeMs, size } = statSync(path);
  const known = hashes.get(path);
  if (known && known.mtimeMs === mtimeMs && known.size === size) return known.sha256;
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  hashes.set(path, { mtimeMs, size, sha256 });
  return sha256;
}

export function registerUpdateRoutes(app: FastifyInstance, apkDir: string): void {
  app.get('/api/updates/latest', async (_req, reply) => {
    const versionPath = join(apkDir, 'version.json');
    if (!existsSync(versionPath)) return reply.code(404).send({ error: 'No update published' });
    // webVersion: the content build inside the APKs; minSdk: each flavour's lowest Android API level
    // (both from scripts/pack-apk.mjs, 6.1 on). An app uses them to take the APK instead of a content
    // bundle it already carries; an older version.json without them is passed on as it is.
    const version = JSON.parse(readFileSync(versionPath, 'utf-8')) as { versionCode: number; versionName: string; webVersion?: string; minSdk?: Record<string, number> };
    // An app from before 6.0 reads only the two fields above; from 6.0 it refuses an APK without its hash.
    const sha256: Record<string, string> = {};
    for (const flavor of FLAVORS) {
      const hash = apkSha256(join(apkDir, `zollify-${flavor}.apk`));
      if (hash) sha256[flavor] = hash;
    }
    return { ...version, sha256 };
  });

  app.get('/api/updates/download/:flavor', async (req, reply) => {
    const { flavor } = req.params as { flavor: string };
    if (!FLAVORS.has(flavor)) return reply.code(400).send({ error: 'Unknown flavor' });
    const apkPath = join(apkDir, `zollify-${flavor}.apk`);
    if (!existsSync(apkPath)) return reply.code(404).send({ error: 'Not built for this flavor' });
    reply.header('content-type', 'application/vnd.android.package-archive');
    reply.header('content-length', statSync(apkPath).size);
    reply.header('content-disposition', `attachment; filename="zollify-${flavor}.apk"`);
    return reply.send(createReadStream(apkPath));
  });
}
