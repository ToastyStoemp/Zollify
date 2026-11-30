/**
 * Copies the built debug APKs (one per flavour) into apps/server/apk/ with a
 * version.json read from the version stamped into android/app/build.gradle,
 * so the server can hand each device the flavour it runs. version.json also
 * names the content build the APKs carry (webVersion) and each flavour's
 * lowest Android API level (minSdk).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStamp } from './build-version.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'apps', 'server', 'apk');
const flavors = ['carbon', 'compat', 'full'];
// `--release` collects the signed release build (CI); the default is the local debug build.
const buildType = process.argv.includes('--release') ? 'release' : 'debug';

mkdirSync(outDir, { recursive: true });
let packed = 0;
for (const flavor of flavors) {
  const src = join(root, 'android', 'app', 'build', 'outputs', 'apk', flavor, buildType, `app-${flavor}-${buildType}.apk`);
  if (!existsSync(src)) {
    console.warn(`Skipping ${flavor} - ${src} not found (build it first).`);
    continue;
  }
  copyFileSync(src, join(outDir, `zollify-${flavor}.apk`));
  packed++;
}
if (!packed) {
  console.error('No APKs found - run `npm run android:apk` first.');
  process.exit(1);
}
const gradle = readFileSync(join(root, 'android', 'app', 'build.gradle'), 'utf-8');
const versionCode = Number(gradle.match(/versionCode (\d+)/)?.[1]);
const versionName = gradle.match(/versionName "([^"]*)"/)?.[1];
// The content build inside these APKs: `npm run android:sync` built apps/web
// right after the version was stamped, from this same commit, so it is the
// stamp build-version.mjs gives now (an APK built with changes not yet
// committed keeps its "-dirty" mark, so it is never taken for a clean build).
// Devices compare it with the content bundle on offer and skip that bundle
// when the APK already brings the same or newer (update-plan.ts).
const webVersion = buildStamp() + (/-dirty$/.test(versionName ?? '') ? '-dirty' : '');
// The lowest Android each flavour installs on, so a device that cannot run
// the new APK takes the content update instead of failing in the installer.
const minSdk = {};
for (const flavor of flavors) {
  const block = gradle.match(new RegExp(`\\b${flavor}\\s*\\{[^}]*?minSdkVersion\\s+(\\d+)`));
  if (block) minSdk[flavor] = Number(block[1]);
}
writeFileSync(join(outDir, 'version.json'), JSON.stringify({ versionCode, versionName, webVersion, minSdk }, null, 2) + '\n');
console.log(`Packed ${packed} APK(s) -> apps/server/apk/ (versionCode ${versionCode}, "${versionName}", content ${webVersion})`);
