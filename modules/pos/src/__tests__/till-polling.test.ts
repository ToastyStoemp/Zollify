// @vitest-environment pos-client
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, reactive } from 'vue';
import { routeLocationKey, routerKey } from 'vue-router';
import type { Sdk } from '@zollify/sdk';
import type { PaymentProvider } from '../payments/provider';

/**
 * The till's terminal status check runs every 5 s while the till is open:
 * one at a time, never once the till is gone - not even when the till is left
 * while it is still reading its settings - and not while the app is in the
 * background.
 */

const h = vi.hoisted(() => ({ checks: 0, answer: [] as (() => void)[] }));
const terminal: PaymentProvider = {
  id: 'mypos-go2',
  label: 'MyPOS GO2',
  isAvailable: async () => true,
  getStatus: () => {
    h.checks++;
    return new Promise((resolve) => h.answer.push(() => resolve({ connected: true })));
  },
  startPayment: async () => ({ approved: false, provider: 'mypos-go2' }),
  cancel: async () => undefined,
};
vi.mock('../payments/registry', () => ({ getProvider: () => terminal, defaultProviderId: () => 'mypos-go2', allProviders: () => [terminal], onActiveProviderChanged: () => () => undefined }));

const { setSdk } = await import('../runtime');
const { usePolling } = await import('../composables/usePolling');
const { useTerminal } = await import('../composables/useTerminal');
const { mount } = await import('./helpers/render');
const PosView = (await import('../views/PosView.vue')).default;

const routing = { [routeLocationKey]: reactive({ query: {} }), [routerKey]: { replace: async () => undefined, push: async () => undefined } };
const openTill = () => mount(PosView, {}, routing);
const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const pendingConfig: (() => void)[] = [];
const fake = new Proxy(
  {
    data: new Proxy({ events: { sellLock: () => null, list: () => [], get: () => undefined, active: () => null }, products: { forSale: () => [] }, discounts: { active: () => [] } } as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k] : empty()),
    }),
    account: () => null,
    onAccountChange: () => () => undefined,
    testMode: null,
    lock: { available: () => false },
    till: new Proxy({ onAddLine: () => () => undefined, onLineAccess: () => () => undefined, onTotal: () => () => undefined } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }),
    // A slow settings read: answered when the test says so.
    config: { get: (key: string) => new Promise((resolve) => pendingConfig.push(() => resolve(key === 'activeProvider' ? 'mypos-go2' : undefined))), set: async () => undefined },
  } as Record<string, unknown>,
  { get: (t, k: string) => (k in t ? t[k] : empty()) },
) as unknown as Sdk;

let visibility = 'visible';
const listeners = new Set<() => void>();
beforeEach(() => {
  vi.useFakeTimers();
  h.checks = 0;
  h.answer = [];
  pendingConfig.length = 0;
  setSdk(fake);
  visibility = 'visible';
  vi.stubGlobal('document', {
    get visibilityState() {
      return visibility;
    },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  listeners.clear();
});
const setVisibility = (v: string): void => {
  visibility = v;
  listeners.forEach((fn) => fn());
};

describe('polling', () => {
  it('never runs twice at once: the next run is counted from the end of the last', async () => {
    let runs = 0;
    let finish!: () => void;
    const scope = effectScope();
    const poll = scope.run(() => usePolling(() => (runs++, new Promise<void>((r) => (finish = r))), 5000))!;
    poll.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runs).toBe(1);
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(2);
    scope.stop();
  });

  it('pauses while the app is in the background and checks at once when it is back', async () => {
    let runs = 0;
    const scope = effectScope();
    const poll = scope.run(() => usePolling(async () => void runs++, 5000))!;
    poll.start();
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(0);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    scope.stop();
    expect(listeners.size).toBe(0);
  });

  it('cannot be started once its scope has ended', async () => {
    const scope = effectScope();
    const t = scope.run(() => useTerminal(() => undefined))!;
    scope.stop();
    t.startStatusPolling();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the till', () => {
  it('left while it reads its settings: no terminal checks start afterwards, and nothing is left running', async () => {
    const till = openTill();
    await vi.advanceTimersByTimeAsync(0);
    till.unmount();
    while (pendingConfig.length) {
      pendingConfig.shift()!();
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.checks).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('open: one terminal check at a time, every 5 s', async () => {
    const till = openTill();
    for (let i = 0; i < 20 && (pendingConfig.length || h.checks === 0); i++) {
      pendingConfig.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(h.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.checks).toBe(1); // the first has not answered
    h.answer.shift()!();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.checks).toBe(2);
    till.unmount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.checks).toBe(2);
  });
});
