/**
 * Fills for the few things the app calls that the oldest WebView it runs on
 * (Chrome 89, see public/webview-check.js) does not have yet.
 *
 * Each one is installed only where it is missing, so a current browser keeps
 * its own. This file has to run before any other app code, so main.ts and every
 * host entry (src/host/*.ts) import it as their first line - every one of them,
 * because a runtime module reaches the shell through a host entry, not through
 * main.ts, and whichever is evaluated first must bring the fills with it.
 *
 * Deliberately short. Anything bigger than a few lines belongs in the code
 * that needs it, written so it runs on Chrome 89, not in a global fill.
 */

/** What a fill needs from the global scope - narrow, so the tests can hand in another realm's. */
export interface CompatScope {
  crypto?: { randomUUID?: unknown; getRandomValues?: (array: Uint8Array) => Uint8Array };
  Object: ObjectConstructor;
  Array: { prototype: object };
  String: { prototype: object };
  Int8Array: { prototype: object };
}

type RandomBytes = (bytes: Uint8Array) => Uint8Array;

const HEX = Array.from({ length: 256 }, (_, byte) => (byte + 0x100).toString(16).slice(1));

/** crypto.randomUUID - Chrome 92, and on any Chrome only on a secure origin. A version 4 UUID (RFC 4122) from 16 random bytes. */
export function randomUuid(randomBytes: RandomBytes): `${string}-${string}-${string}-${string}-${string}` {
  const b = randomBytes(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40; // version 4
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(b, (byte) => HEX[byte]!);
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

/** Array, String and typed array .at() - Chrome 92. One body serves all three: each is "the item at an index, counted from the end when negative". */
export function at<T>(this: ArrayLike<T>, index?: number): T | undefined {
  const length = this.length;
  // The standard's ToIntegerOrInfinity: anything that is not a number counts as 0, fractions are cut off.
  const whole = Math.trunc(Number(index)) || 0;
  const position = whole < 0 ? length + whole : whole;
  return position < 0 || position >= length ? undefined : this[position];
}

/** Object.hasOwn - Chrome 93. hasOwnProperty that still works on an object without a prototype. */
export function hasOwn(object: object, key: PropertyKey): boolean {
  if (object === null || object === undefined) throw new TypeError('Cannot convert undefined or null to object');
  return Object.prototype.hasOwnProperty.call(Object(object), key);
}

/** Adds a method the way the browser's own are: writable and configurable, and not showing up in for...in. */
function defineMissing(target: object, name: string, value: unknown): void {
  if (name in target) return;
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
}

function installRandomUuid(scope: CompatScope): void {
  const crypto = scope.crypto;
  // No getRandomValues means no source of randomness worth making ids from; leave it missing and let the call fail loudly.
  if (!crypto || typeof crypto.getRandomValues !== 'function') return;
  const randomBytes: RandomBytes = (bytes) => crypto.getRandomValues!(bytes);
  defineMissing(crypto, 'randomUUID', () => randomUuid(randomBytes));
}

function installAt(scope: CompatScope): void {
  defineMissing(scope.Array.prototype, 'at', at);
  defineMissing(scope.String.prototype, 'at', at);
  // Every typed array shares one prototype above its own; that is where the browser keeps .at().
  defineMissing(scope.Object.getPrototypeOf(scope.Int8Array.prototype) as object, 'at', at);
}

/** Installs every fill that `scope` is missing. Safe to call more than once. */
export function installCompat(scope: CompatScope): void {
  installRandomUuid(scope);
  installAt(scope);
  defineMissing(scope.Object, 'hasOwn', hasOwn);
}

installCompat(globalThis as unknown as CompatScope);
