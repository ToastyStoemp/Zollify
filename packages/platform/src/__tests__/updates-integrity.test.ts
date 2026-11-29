import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * An APK or content bundle is code that runs with all of this app's rights:
 * it is fetched over https, from this device's own server, and only with a
 * published checksum that is handed to the plugin to check.
 */

installLocalStorage();
const SHA = 'a'.repeat(64);

beforeEach(() => {
  storage.clear();
  uninstallCapacitor();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('self-update (APK)', () => {
  it('refuses http, another host, and a missing or malformed checksum', async () => {
    const { updateRefusal } = await import('../updates');
    const server = 'https://zollify.example';
    expect(updateRefusal({ downloadUrl: `${server}/api/updates/download/full`, sha256: SHA }, server)).toBeNull();
    expect(updateRefusal({ downloadUrl: 'http://zollify.example/api/updates/download/full', sha256: SHA }, 'http://zollify.example')).toMatch(/https/);
    expect(updateRefusal({ downloadUrl: 'https://evil.example/api/updates/download/full', sha256: SHA }, server)).toMatch(/own server/);
    expect(updateRefusal({ downloadUrl: `${server}/api/updates/download/full`, sha256: '' }, server)).toMatch(/checksum/);
    expect(updateRefusal({ downloadUrl: `${server}/api/updates/download/full`, sha256: 'abc' }, server)).toMatch(/checksum/);
  });

  it('passes the published checksum to the plugin, and again to install', async () => {
    storage.set('zollify.serverUrl', 'https://zollify.example');
    const plugin = {
      getCurrentVersion: vi.fn(async () => ({ versionCode: 1, versionName: '5.5.0', flavor: 'full' })),
      download: vi.fn(async () => undefined),
      install: vi.fn(async () => undefined),
      addListener: vi.fn(async () => undefined),
    };
    installCapacitor({ Updater: plugin });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ versionCode: 2, versionName: '6.0.0', sha256: { full: SHA.toUpperCase() } }))));
    const u = await import('../updates');
    const check = (await u.checkForUpdate())!;
    expect(check.sha256).toBe(SHA);
    await u.downloadUpdate(check);
    expect(plugin.download).toHaveBeenCalledWith({ url: 'https://zollify.example/api/updates/download/full', sha256: SHA });
    expect(u.updateDownload.ready).toBe(true);
    await u.installDownloadedUpdate();
    expect(plugin.install).toHaveBeenCalledWith({ sha256: SHA });
  });

  it('a server that publishes no checksum gets no download at all', async () => {
    storage.set('zollify.serverUrl', 'https://zollify.example');
    const plugin = {
      getCurrentVersion: vi.fn(async () => ({ versionCode: 1, versionName: '5.5.0', flavor: 'compat' })),
      download: vi.fn(async () => undefined),
      install: vi.fn(async () => undefined),
      addListener: vi.fn(async () => undefined),
    };
    installCapacitor({ Updater: plugin });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ versionCode: 2, versionName: '6.0.0' }))));
    const u = await import('../updates');
    await u.downloadUpdate((await u.checkForUpdate())!);
    expect(plugin.download).not.toHaveBeenCalled();
    expect(u.updateDownload.error).toMatch(/checksum/);
  });
});

describe('content updates (live web bundle)', () => {
  it('fetches only a path on this server, over https, with a checksum', async () => {
    const { shellUpdateRefusal } = await import('../shell-updates');
    const server = 'https://zollify.example';
    expect(shellUpdateRefusal({ url: '/api/shell/6.0.0/bundle.zip', integrity: SHA }, server)).toBeNull();
    expect(shellUpdateRefusal({ url: '//evil.example/bundle.zip', integrity: SHA }, server)).not.toBeNull();
    expect(shellUpdateRefusal({ url: 'https://evil.example/bundle.zip', integrity: SHA }, server)).not.toBeNull();
    expect(shellUpdateRefusal({ url: '/api/shell/6.0.0/bundle.zip', integrity: '' }, server)).not.toBeNull();
    expect(shellUpdateRefusal({ url: '/api/shell/6.0.0/bundle.zip', integrity: SHA }, 'http://192.168.1.2:8787')).toMatch(/https/);
  });

  it('a refused bundle is never handed to the plugin', async () => {
    storage.set('zollify.serverUrl', 'https://zollify.example');
    const capgo = { download: vi.fn(), next: vi.fn(), current: vi.fn() };
    installCapacitor({ CapacitorUpdater: capgo });
    const { queueShellUpdate } = await import('../shell-updates');
    await expect(queueShellUpdate({ currentVersion: '1', latestVersion: '2', available: true, url: 'https://evil.example/b.zip', integrity: SHA })).rejects.toThrow(/refused/);
    expect(capgo.download).not.toHaveBeenCalled();
  });
});
