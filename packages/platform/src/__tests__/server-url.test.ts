import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * The server address: https unless the person accepts an unencrypted
 * connection to a server on their own network; never plain http to a
 * public host.
 */

installLocalStorage();

async function load() {
  vi.resetModules();
  return import('../server-url');
}

beforeEach(() => {
  storage.clear();
  uninstallCapacitor();
});

describe('normaliseServerUrl', () => {
  it('adds https:// to a bare address and drops the trailing slash', async () => {
    const { normaliseServerUrl } = await load();
    expect(normaliseServerUrl(' zollify.example.com/ ')).toEqual({ ok: true, url: 'https://zollify.example.com', encrypted: true });
    expect(normaliseServerUrl('https://zollify.example.com:8443/sub/')).toEqual({ ok: true, url: 'https://zollify.example.com:8443/sub', encrypted: true });
  });

  it('refuses plain http to a public host, and says what to type instead', async () => {
    const { normaliseServerUrl } = await load();
    const r = normaliseServerUrl('http://zollify.example.com');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('https://zollify.example.com');
    expect(normaliseServerUrl('http://8.8.8.8:8787').ok).toBe(false);
  });

  it('marks http on the local network as unencrypted, for the caller to ask about', async () => {
    const { normaliseServerUrl } = await load();
    for (const addr of ['http://192.168.1.20:8787', 'http://10.0.2.2:8787', 'http://172.20.0.5', 'http://localhost:8787', 'http://kasse.local', 'http://[fd00::1]:8787']) {
      expect(normaliseServerUrl(addr), addr).toMatchObject({ ok: true, encrypted: false });
    }
    expect(normaliseServerUrl('http://172.32.0.1').ok).toBe(false); // outside 172.16/12
  });

  it('refuses other schemes and addresses with credentials or a query', async () => {
    const { normaliseServerUrl } = await load();
    expect(normaliseServerUrl('ftp://zollify.example.com').ok).toBe(false);
    expect(normaliseServerUrl('https://user:pw@zollify.example.com').ok).toBe(false);
    expect(normaliseServerUrl('https://zollify.example.com/?x=1').ok).toBe(false);
    expect(normaliseServerUrl('').ok).toBe(false);
  });
});

describe('the stored address', () => {
  it('moves a public http address to https before anything talks to it', async () => {
    installCapacitor({});
    storage.set('zollify.serverUrl', 'http://zollify.example.com');
    (await load()).upgradeStoredServerUrl();
    expect(storage.get('zollify.serverUrl')).toBe('https://zollify.example.com');
  });

  it('leaves a local http address alone, and warns only on an APK that refuses cleartext', async () => {
    storage.set('zollify.serverUrl', 'http://192.168.1.20:8787');
    // An APK from before 6.0: no cleartext field, so cleartext is allowed.
    installCapacitor({ Updater: { getCurrentVersion: async () => ({ versionCode: 1, versionName: 'x', flavor: 'full' }) } });
    let m = await load();
    m.upgradeStoredServerUrl();
    expect(storage.get('zollify.serverUrl')).toBe('http://192.168.1.20:8787');
    expect(await m.storedServerUrlWarning()).toBeNull();
    // A 6.0 release build.
    installCapacitor({ Updater: { getCurrentVersion: async () => ({ cleartext: false }) } });
    m = await load();
    expect(await m.storedServerUrlWarning()).toContain('192.168.1.20');
  });

  it('does nothing on the web', async () => {
    storage.set('zollify.serverUrl', 'http://zollify.example.com');
    (await load()).upgradeStoredServerUrl();
    expect(storage.get('zollify.serverUrl')).toBe('http://zollify.example.com');
  });
});
