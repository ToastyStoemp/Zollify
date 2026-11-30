import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { SalesEvent } from '@zollify/shared';
import type { Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { addMisc, cart, clear, setCartEvent } from '../cart';
import { useCustomerDisplay } from '../composables/useCustomerDisplay';
import { withSetup } from './helpers/render';

/**
 * After a sale the customer display shows "paid" - and a cart update still
 * waiting to go out (a change made just before paying) must not replace it.
 * The real sale drops that update (cancelPending); a test sale does not, so
 * this pins down that it cannot show a stale cart either: checkout() has
 * emptied the cart by then, and an empty cart never overwrites "paid".
 */

const published: { lines: unknown[]; paid?: unknown }[] = [];
const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const fake = new Proxy({ display: { publish: (frame: { lines: unknown[]; paid?: unknown }) => published.push(frame) } } as Record<string, unknown>, {
  get: (t, k: string) => (k in t ? t[k] : empty()),
}) as unknown as Sdk;
const event = { id: 'con', name: 'Con', venue: {}, currency: 'EUR', status: 'active', updatedAt: 1 } as SalesEvent;

beforeEach(() => {
  vi.useFakeTimers();
  setSdk(fake);
  clear();
  setCartEvent(event, 'EUR');
  published.length = 0;
});
afterEach(() => vi.useRealTimers());

describe('customer display after a sale', () => {
  it.each([
    { kind: 'real sale', finish: (d: ReturnType<typeof useCustomerDisplay>) => (d.cancelPending(), d.showPaid({ total: 20 }, 6000)) },
    { kind: 'test sale', finish: (d: ReturnType<typeof useCustomerDisplay>) => d.showPaid({ total: 20 }, 6000) },
  ])('$kind: a cart change just before paying does not replace "paid"', async ({ finish }) => {
    const { result: display, unmount } = withSetup(() => useCustomerDisplay(ref(event)));
    addMisc('Print', 20, 1);
    await vi.advanceTimersByTimeAsync(50); // the update is waiting to go out
    clear(); // checkout() empties the cart once the sale is recorded
    finish(display);
    await vi.advanceTimersByTimeAsync(1000);
    expect(published.at(-1)).toMatchObject({ paid: { total: 20 }, lines: [] });
    expect(published.some((f) => f.lines.length > 0)).toBe(false);
    expect(cart.lines).toHaveLength(0);
    unmount();
  });
});
