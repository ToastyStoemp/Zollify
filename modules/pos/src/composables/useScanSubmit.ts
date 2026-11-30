import { onScopeDispose, ref, watch, type Ref } from 'vue';
import type { Product } from '@zollify/shared';
import { isStaffBadge } from '@zollify/shared';
import { itemCount } from '../cart';
import { findSearchMatch } from '../search';
import { sdk } from '../runtime';
import type { Toast } from './useToast';

// A short beep via WebAudio rather than an audio file - no asset to ship,
// and it needs no user gesture beyond the one already opening the search/scan
// flow. Best-effort: some browsers block audio outside a user gesture, and
// this must never block or fail the actual add.
function beep(): void {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    osc.onended = () => void ctx.close();
  } catch {
    // best-effort feedback only
  }
}

/** How long a product another module makes available may take to reach this till by sync. */
export const ARRIVAL_WAIT_MS = 10_000;

export interface ScanSubmitDeps {
  /** The search box: what was typed or scanned. Cleared once it is dealt with. */
  search: Ref<string>;
  products: Readonly<Ref<Product[]>>;
  toast: Toast;
  add: (productId: string, variantId: string | null) => void;
  canLock: Readonly<Ref<boolean>>;
  seller: Readonly<Ref<string>>;
}

/** One unknown-code lookup, over once it is done or once the seller moves on. */
interface Lookup {
  live: () => boolean;
  /** Runs when it is over, however it ends. */
  onEnd: (cleanup: () => void) => void;
  end: () => void;
}

/** Enter in the search box, or a scanned code: a staff badge, one product to add, or a code another module knows. */
export function useScanSubmit({ search, products, toast, add, canLock, seller }: ScanSubmitDeps) {
  const justAddedId = ref<string | null>(null);
  let justAddedTimer: ReturnType<typeof setTimeout> | undefined;
  let lookup: Lookup | null = null;

  function submitSearch(): void {
    // A new scan or search: whatever the last unknown code was waiting for no longer matters.
    lookup?.end();
    // A staff badge, from a handheld scanner or the camera: hand the till over.
    if (isStaffBadge(search.value) && canLock.value) {
      const code = search.value.trim();
      search.value = '';
      void sdk()
        .lock.badge(code)
        .then(() => toast(`Selling as ${seller.value}.`, 'ok'))
        .catch((err: unknown) => toast(err instanceof Error ? err.message : 'That badge was not accepted.', 'bad'));
      return;
    }
    const match = findSearchMatch(products.value, search.value);
    if (!match) {
      const code = search.value.trim();
      // A code-like miss may be an item another module can make available
      // (an artist's label scanned at a store); words are just a failed search.
      if (!code || /\s/.test(code)) return toast('No product found for that search.', 'bad');
      void lookupUnknown(code);
      return;
    }
    if ('ambiguous' in match) return toast(`${match.count} matches - keep typing to narrow it down.`, 'bad');
    added(match.productId, match.variantId, `Added ${match.label}`);
  }

  function added(productId: string, variantId: string | null, message: string): void {
    add(productId, variantId);
    toast(message);
    search.value = '';
    navigator.vibrate?.(80);
    beep();
    justAddedId.value = productId;
    clearTimeout(justAddedTimer);
    justAddedTimer = setTimeout(() => (justAddedId.value = null), 1500);
  }

  /**
   * Starts a lookup that ends when the seller moves on: anything typed or
   * scanned into the box (cleared when the lookup began), the cart cleared or
   * the sale finished (the cart empties), a new scan (submitSearch) or
   * leaving the till (onScopeDispose below).
   */
  function beginLookup(): Lookup {
    let live = true;
    const cleanups: (() => void)[] = [];
    const end = (): void => {
      if (!live) return;
      live = false;
      if (lookup === current) lookup = null;
      cleanups.splice(0).forEach((cleanup) => cleanup());
    };
    const current: Lookup = { live: () => live, onEnd: (cleanup) => cleanups.push(cleanup), end };
    cleanups.push(
      watch(search, (now) => now.trim() !== '' && end()),
      watch(itemCount, (now, before) => now === 0 && before > 0 && end()),
    );
    lookup = current;
    return current;
  }

  const onTill = (productId: string): boolean => products.value.some((p) => p.id === productId);

  /** True once the product is on this till; false when the wait runs out or the lookup ends first. */
  function arrival(productId: string, current: Lookup): Promise<boolean> {
    if (onTill(productId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const stopWatching = watch(products, () => onTill(productId) && finish(true));
      const timer = setTimeout(() => finish(false), ARRIVAL_WAIT_MS);
      function finish(arrived: boolean): void {
        stopWatching();
        clearTimeout(timer);
        resolve(arrived);
      }
      current.onEnd(() => finish(false));
    });
  }

  /**
   * Asks the modules about a code the catalogue does not know. What one makes
   * available reaches this device with the next sync (the server rings it), so
   * wait a few seconds for it before adding - while the seller is still on it.
   */
  async function lookupUnknown(code: string): Promise<void> {
    // Cleared at once, so the next scan does not land on the end of this code while the modules are asked.
    if (search.value.trim() === code) search.value = '';
    const current = beginLookup();
    // Bounded by the platform (till-lookup.ts): a module on a stalled connection answers "no answer in time".
    const found = await sdk().till.lookup(code);
    if (!current.live()) return;
    if (!found || 'handled' in found) {
      current.end();
      if (!found) {
        // Typed by hand, it comes back to be corrected - unless something else has been typed or scanned since.
        if (!search.value) search.value = code;
        return toast('No product found for that code.', 'bad');
      }
      // A module took the code itself - a loyalty card attached to the sale, say.
      toast(found.message ?? 'Done.');
      beep();
      return;
    }
    const arrived = await arrival(found.productId, current);
    if (!current.live()) return;
    // Over before acting on it: clearing the box below is not the seller moving on.
    current.end();
    if (!arrived) return toast(`${found.message ?? 'Found it.'} It is not on this till yet - try again in a moment.`, 'bad');
    added(found.productId, found.variantId, found.message ?? 'Added');
  }

  onScopeDispose(() => {
    lookup?.end();
    clearTimeout(justAddedTimer);
  });

  return { justAddedId, submitSearch };
}
