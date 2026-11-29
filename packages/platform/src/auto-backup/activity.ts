/**
 * Whether the till is in use - an automatic backup waits for a quiet moment
 * and gives way the moment someone sells. At an event anything that slows
 * the till down can be a missed sale.
 *
 * Read from what the shell sees anyway: the cart the till publishes for the
 * customer display (sdk-host display.publish, every change and every 15
 * seconds while the till is open), each sale announced, and taps and keys.
 * Kept tiny on purpose: this part loads at start; the backup itself only when
 * one runs.
 */

/** A cart the till published this recently with something in it: the till is mid-sale. */
const CART_FRESH_MS = 45_000;
/** Right after a sale the next customer is often already there. */
const AFTER_SALE_MS = 2 * 60_000;
/** Someone touched the screen: not now. */
const AFTER_INPUT_MS = 20_000;

let cartLines = 0;
let cartAt = 0;
let saleAt = 0;
let inputAt = 0;

export function noteTillCart(lines: number, paid: boolean, now = Date.now()): void {
  cartLines = lines;
  cartAt = now;
  if (paid) saleAt = now;
}

export function noteTillSale(now = Date.now()): void {
  saleAt = now;
}

export function noteUserInput(now = Date.now()): void {
  inputAt = now;
}

/** Why the till is busy now, or false when a backup may run. */
export function tillBusy(now = Date.now()): false | 'cart' | 'sale' | 'input' {
  if (cartLines > 0 && now - cartAt < CART_FRESH_MS) return 'cart';
  if (saleAt && now - saleAt < AFTER_SALE_MS) return 'sale';
  if (inputAt && now - inputAt < AFTER_INPUT_MS) return 'input';
  return false;
}

/** Tests only. */
export function resetTillActivity(): void {
  cartLines = 0;
  cartAt = 0;
  saleAt = 0;
  inputAt = 0;
}
