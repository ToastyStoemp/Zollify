import { vi } from 'vitest';
import type { NativeSecureStore } from '../../secure-store';

/**
 * A device for tests: localStorage as the WebView has it (with length/key, so
 * the secure store can find what to migrate), and a fake SecureStore plugin
 * whose every call can be made to fail, hang or lie - the Keystore quirks the
 * app has to survive without signing anyone out.
 */

export const storage = new Map<string, string>();

export function installLocalStorage(): void {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    },
  };
}

export interface FakeStore extends NativeSecureStore {
  /** What the plugin's private file holds, decrypted. */
  data: Map<string, string>;
  fail: { getAll?: Error | 'hang'; set?: Error; get?: Error; remove?: Error; clear?: Error; readBack?: string };
  unreadable: number;
}

export function fakeSecureStore(initial: Record<string, string> = {}): FakeStore {
  const data = new Map(Object.entries(initial));
  const store: FakeStore = {
    data,
    fail: {},
    unreadable: 0,
    getAll: vi.fn(async () => {
      if (store.fail.getAll === 'hang') return new Promise<never>(() => {});
      if (store.fail.getAll) throw store.fail.getAll;
      return { values: Object.fromEntries(data), unreadable: store.unreadable };
    }),
    get: vi.fn(async ({ key }: { key: string }) => {
      if (store.fail.get) throw store.fail.get;
      if (store.fail.readBack !== undefined) return { value: store.fail.readBack };
      return { value: data.get(key) ?? null };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      if (store.fail.set) throw store.fail.set;
      data.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      if (store.fail.remove) throw store.fail.remove;
      data.delete(key);
    }),
    clear: vi.fn(async () => {
      if (store.fail.clear) throw store.fail.clear;
      data.clear();
    }),
  };
  return store;
}

/** Runs as the Android app, with these native plugins (none: an APK from before 6.0 on the web layer of today). */
export function installCapacitor(plugins: Record<string, unknown>): void {
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => true,
    isPluginAvailable: (name: string) => name in plugins,
    Plugins: plugins,
  };
}

export function uninstallCapacitor(): void {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
}
