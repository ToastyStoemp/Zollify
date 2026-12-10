// @vitest-environment pos-client
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import type { PaymentProvider, PaymentProviderId } from '../payments/provider';

/**
 * Settings → Payments shows every terminal's status. It used to ask every
 * provider, one after the other, every 5 s - on a slow connection the next
 * round started on top of the last, and it went on with the app in the
 * background. Now: the active one only, one round at a time, paused when hidden.
 */

const h = vi.hoisted(() => ({ asked: [] as string[], answers: [] as (() => void)[] }));
const provider = (id: string): PaymentProvider =>
  ({
    id: id as PaymentProviderId,
    label: id,
    isAvailable: async () => true,
    getStatus: () => {
      h.asked.push(id);
      return new Promise((resolve) => h.answers.push(() => resolve({ connected: true })));
    },
    startPayment: async () => ({ approved: false, provider: id }),
    cancel: async () => undefined,
  }) as PaymentProvider;
const providers = ['manual', 'mypos-go2', 'sumup', 'nexi-smartpos'].map(provider);
vi.mock('../payments/registry', () => ({ allProviders: () => providers, defaultProviderId: () => 'mypos-go2', getProvider: () => providers[1], onActiveProviderChanged: () => undefined }));

const { setSdk } = await import('../runtime');
const { mount } = await import('./helpers/render');
const PaymentSettings = (await import('../views/PaymentSettings.vue')).default;

const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const fake = new Proxy(
  {
    account: () => null,
    testMode: null,
    config: { get: async (key: string) => (key === 'activeProvider' ? 'mypos-go2' : undefined), set: async () => undefined },
    data: new Proxy({ events: { active: () => null, list: () => [] } } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }),
    devices: { list: async () => [] },
  } as Record<string, unknown>,
  { get: (t, k: string) => (k in t ? t[k] : empty()) },
) as unknown as Sdk;

let visibility = 'visible';
const listeners = new Set<() => void>();
beforeEach(() => {
  vi.useFakeTimers();
  h.asked = [];
  h.answers = [];
  setSdk(fake);
  visibility = 'visible';
  vi.stubGlobal('location', { hash: '' });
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
/** Answers every status check still waiting, as they come in. */
async function answerAll(): Promise<void> {
  for (let i = 0; i < 20 && h.answers.length; i++) {
    h.answers.shift()!();
    await vi.advanceTimersByTimeAsync(0);
  }
}

describe('payment settings status', () => {
  it('asks every provider once on opening, then only the active one every 5 s', async () => {
    const page = mount(PaymentSettings);
    await vi.advanceTimersByTimeAsync(0);
    await answerAll();
    expect(h.asked).toEqual(['manual', 'mypos-go2', 'sumup', 'nexi-smartpos']);
    h.asked = [];
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      await answerAll();
    }
    expect(h.asked).toEqual(['mypos-go2', 'mypos-go2', 'mypos-go2']);
    page.unmount();
  });

  it('never starts a round while the last is still waiting for an answer', async () => {
    const page = mount(PaymentSettings);
    await vi.advanceTimersByTimeAsync(0);
    await answerAll();
    h.asked = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.asked).toHaveLength(1);
    page.unmount();
  });

  it('asks nothing while the app is in the background, and asks again when it is back', async () => {
    const page = mount(PaymentSettings);
    await vi.advanceTimersByTimeAsync(0);
    await answerAll();
    h.asked = [];
    visibility = 'hidden';
    listeners.forEach((fn) => fn());
    await vi.advanceTimersByTimeAsync(60_000);
    await answerAll();
    expect(h.asked).toEqual([]);
    visibility = 'visible';
    listeners.forEach((fn) => fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.asked).toEqual(['mypos-go2']);
    page.unmount();
  });

  it('stops when the page is closed', async () => {
    const page = mount(PaymentSettings);
    await vi.advanceTimersByTimeAsync(0);
    await answerAll();
    page.unmount();
    h.asked = [];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.asked).toEqual([]);
  });
});
