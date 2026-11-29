import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import { clearSdk, localOnly, setSdk } from '../runtime';
import { SERVER_ONLY_PROVIDERS, serverOnlyHere } from '../payments/server-only';
import { availableProviders } from '../payments/registry';
import { loadReceiptConfig } from '../receipt';
import { pushReceiptToggles } from '../lib/branding';

/**
 * The till of a shop on this phone only (no sync server): the terminals the
 * server drives are not offered, the online receipt's QR code is off however
 * it was set, and the receipt's own switches stay on the phone.
 */

function fakeSdk(localOnlyShop: boolean, http = vi.fn()) {
  const store = new Map<string, unknown>([['receipt.printQr', true]]);
  return {
    sdk: {
      config: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => void store.set(k, v), remove: async (k: string) => void store.delete(k) },
      http: { get: http, put: http, post: http, delete: http },
      account: () => ({ role: 'owner', localOnly: localOnlyShop, profile: { links: { website: 'https://example.com' } } }),
      realtime: { connected: () => false, deviceId: async () => 'd1', devices: http, sendPayment: () => false, onPayment: () => () => {} },
    } as unknown as Sdk,
    store,
    http,
  };
}

afterEach(() => clearSdk());

describe('a till on this phone only', () => {
  it('does not offer the terminals the server drives', async () => {
    const { sdk, http } = fakeSdk(true);
    setSdk(sdk);
    expect(localOnly()).toBe(true);
    expect([...SERVER_ONLY_PROVIDERS].sort()).toEqual(['mypos-carbon-remote', 'nexi-smartpos', 'sumup-cloud']);
    for (const id of SERVER_ONLY_PROVIDERS) expect(serverOnlyHere(id)).toBe(true);
    for (const id of ['manual', 'mypos-glass', 'mypos-go2', 'mypos-carbon', 'sumup'] as const) expect(serverOnlyHere(id)).toBe(false);
    const ids = (await availableProviders()).map((p) => p.id);
    expect(ids).toContain('manual');
    for (const id of SERVER_ONLY_PROVIDERS) expect(ids).not.toContain(id);
    expect(http).not.toHaveBeenCalled();
  });

  it('never prints the online receipt QR code, whatever was set', async () => {
    setSdk(fakeSdk(true).sdk);
    expect((await loadReceiptConfig()).printQr).toBe(false);
    setSdk(fakeSdk(false).sdk);
    expect((await loadReceiptConfig()).printQr).toBe(true);
  });

  it("keeps the receipt's switches on the phone", async () => {
    const { sdk, store, http } = fakeSdk(true);
    setSdk(sdk);
    const saved = await pushReceiptToggles({ showOnPrint: true, showEvents: true });
    expect(saved).toMatchObject({ showOnPrint: true, showEvents: false, website: 'https://example.com' });
    expect((store.get('cache.receiptLinks') as { value: unknown }).value).toEqual(saved);
    expect(http).not.toHaveBeenCalled();
  });
});
