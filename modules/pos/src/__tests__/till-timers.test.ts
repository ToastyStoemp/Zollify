// @vitest-environment pos-client
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SalesEvent } from '@zollify/shared';
import type { SaleEvent, Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { addMisc, cart, clear, setCartEvent } from '../cart';
import CartPanel from '../components/CartPanel.vue';
import { useLastSale } from '../composables/useLastSale';
import { all, mount, withSetup } from './helpers/render';

/** The till's short-lived timers (the cart's "Really clear?", the last-sale bar) go when the till does. */

const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const fake = new Proxy({ data: new Proxy({ events: { sellLock: () => null, list: () => [], get: () => undefined } } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }) } as Record<string, unknown>, {
  get: (t, k: string) => (k in t ? t[k] : empty()),
}) as unknown as Sdk;
const event = { id: 'con', name: 'Con', venue: {}, currency: 'EUR', status: 'active', updatedAt: 1 } as SalesEvent;

beforeEach(() => {
  vi.useFakeTimers();
  setSdk(fake);
  clear();
  setCartEvent(event, 'EUR');
  addMisc('Print', 20, 1);
});
afterEach(() => vi.useRealTimers());

describe('cart "Clear"', () => {
  const panel = () => mount(CartPanel, { sheet: false, actionButtons: [], customMethods: [], sellBlocked: false, givesAway: false });
  const clearButton = (root: ReturnType<typeof panel>['root']) => all(root).find((n) => n.tag === 'button' && JSON.stringify(n.props.class).includes('clear'))!;

  it('asks first, and a second tap empties the cart', () => {
    const m = panel();
    (clearButton(m.root).props.onClick as () => void)();
    expect(cart.lines).toHaveLength(1);
    (clearButton(m.root).props.onClick as () => void)();
    expect(cart.lines).toHaveLength(0);
    m.unmount();
  });

  it('leaves no timer running when the till is left while it asks', () => {
    const m = panel();
    (clearButton(m.root).props.onClick as () => void)();
    expect(vi.getTimerCount()).toBe(1);
    m.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('last-sale bar', () => {
  const sale = { saleId: 's1', total: 20, currency: 'EUR', lines: [{ qty: 1 }] } as unknown as SaleEvent;

  it('hides itself after 8 s', () => {
    const { result } = withSetup(() => useLastSale(() => undefined));
    result.showLastSale(sale);
    expect(result.lastSale.value).toMatchObject({ id: 's1', units: 1 });
    vi.advanceTimersByTime(8000);
    expect(result.lastSale.value).toBeNull();
  });

  it('carries what the payment said, so a sale shows one bar and not a notice as well', () => {
    const { result, unmount } = withSetup(() => useLastSale(() => undefined));
    result.showLastSale(sale, 'Card approved · visa');
    expect(result.lastSale.value).toMatchObject({ id: 's1', message: 'Card approved · visa' });
    unmount();
  });

  it('leaves no timer running when the till is left', () => {
    const { result, unmount } = withSetup(() => useLastSale(() => undefined));
    result.showLastSale(sale);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
