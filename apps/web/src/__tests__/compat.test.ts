import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { at, hasOwn, installCompat, randomUuid, type CompatScope } from '../compat';

/**
 * The fills stand in for natives a Chrome 89 WebView lacks. Node has the
 * natives, so each fill is held against the real thing on the same inputs, and
 * then installed into a fresh realm that has had them taken away.
 */
const randomBytes = (bytes: Uint8Array) => webcrypto.getRandomValues(bytes);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('randomUuid', () => {
  /** What makes an id a version 4 UUID, and good for naming sales: the shape, and never the same twice. */
  function expectGoodIds(make: () => string): void {
    const ids = Array.from({ length: 10_000 }, make);
    for (const id of ids) expect(id).toMatch(UUID_V4);
    expect(new Set(ids).size).toBe(ids.length);
  }

  it('passes the same checks as the native one', () => {
    expectGoodIds(() => webcrypto.randomUUID());
    expectGoodIds(() => randomUuid(randomBytes));
  });

  it('sets the version and variant bits and leaves every other bit to the random bytes', () => {
    expect(randomUuid((bytes) => bytes.fill(0x00))).toBe('00000000-0000-4000-8000-000000000000');
    expect(randomUuid((bytes) => bytes.fill(0xff))).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(randomUuid((bytes) => bytes.map((_, i) => i))).toBe('00010203-0405-4607-8809-0a0b0c0d0e0f');
  });

  it('uses all four variant digits', () => {
    const variants = new Set(Array.from({ length: 2000 }, () => randomUuid(randomBytes)[19]));
    expect([...variants].sort()).toEqual(['8', '9', 'a', 'b']);
  });
});

describe('at', () => {
  // Negative, out of range either way, fractional, and everything that is not a number.
  const indexes: unknown[] = [0, 1, 2, 3, -1, -3, -4, 99, -99, 1.9, -1.9, 0.5, -0.5, NaN, Infinity, -Infinity, undefined, null, '1', '-1', 'x', '', true, false, {}, [2]];
  const call = (target: ArrayLike<unknown>, index: unknown) => at.call(target, index as number);

  it.each([
    ['an array', ['a', 'b', 'c']],
    ['an empty array', []],
    ['a string', 'abc'],
    ['an empty string', ''],
    ['a typed array', new Uint8Array([7, 8, 9])],
    ['a float typed array', new Float64Array([1.5, 2.5])],
  ] as [string, ArrayLike<unknown> & { at(index: number): unknown }][])('matches the native one on %s', (_name, target) => {
    for (const index of indexes) expect(call(target, index), `index ${String(index)}`).toBe(target.at(index as number));
  });

  it('with no index at all gives the first item, as the native one does', () => {
    expect((at as () => unknown).call(['a', 'b'])).toBe('a');
    expect((at as () => unknown).call('xy')).toBe('x');
  });
});

describe('hasOwn', () => {
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { mine: 1 });
  const symbol = Symbol('key');
  const cases: [string, object, PropertyKey][] = [
    ['an own key', { mine: 1 }, 'mine'],
    ['an own key holding undefined', { mine: undefined }, 'mine'],
    ['an inherited key', { mine: 1 }, 'toString'],
    ['a missing key', {}, 'mine'],
    ['an object without a prototype, own key', bare, 'mine'],
    ['an object without a prototype, missing key', bare, 'hasOwnProperty'],
    ['an object that shadows hasOwnProperty', { hasOwnProperty: () => false, mine: 1 }, 'mine'],
    ['a symbol key', { [symbol]: 1 }, symbol],
    ['an array index', ['a'], 0],
    ['an array index out of range', ['a'], 1],
    ['a string', 'abc' as unknown as object, 'length'],
    ['a number key on a string', 'abc' as unknown as object, 1],
  ];

  it.each(cases)('matches the native one on %s', (_name, object, key) => {
    expect(hasOwn(object, key)).toBe(Object.hasOwn(object, key));
  });

  it('refuses null and undefined, as the native one does', () => {
    for (const nothing of [null, undefined] as unknown as object[]) {
      expect(() => Object.hasOwn(nothing, 'x')).toThrow(TypeError);
      expect(() => hasOwn(nothing, 'x')).toThrow(TypeError);
    }
  });
});

describe('installCompat', () => {
  const STRIP = `
    delete Array.prototype.at;
    delete String.prototype.at;
    delete Object.getPrototypeOf(Int8Array.prototype).at;
    delete Object.hasOwn;
  `;

  /** A fresh realm - its own Array, String and Object - as a Chrome 89 WebView has them: without these. */
  function oldRealm(crypto: unknown = { getRandomValues: randomBytes }) {
    const context = vm.createContext({ crypto });
    vm.runInContext(STRIP, context);
    const run = (code: string) => vm.runInContext(code, context) as unknown;
    return { run, scope: run('globalThis') as CompatScope };
  }

  it('starts from a realm where they really are missing', () => {
    const { run } = oldRealm();
    expect(run('[typeof [].at, typeof "".at, typeof new Uint8Array(1).at, typeof Object.hasOwn, typeof crypto.randomUUID].join()')).toBe('undefined,undefined,undefined,undefined,undefined');
  });

  it('gives that realm working .at(), Object.hasOwn and crypto.randomUUID', () => {
    const { run, scope } = oldRealm();
    installCompat(scope);
    expect(run('[1, 2, 3].at(-1)')).toBe(3);
    expect(run('"abc".at(-1)')).toBe('c');
    expect(run('new Uint8Array([7, 8, 9]).at(-2)')).toBe(8);
    expect(run('new Float32Array([1.5]).at(0)')).toBe(1.5);
    expect(run('Object.hasOwn(Object.assign(Object.create(null), { mine: 1 }), "mine")')).toBe(true);
    expect(run('Object.hasOwn({}, "toString")')).toBe(false);
    expect(run('crypto.randomUUID()')).toMatch(UUID_V4);
    expect(run('crypto.randomUUID() === crypto.randomUUID()')).toBe(false);
  });

  it('adds them the way natives are: not enumerable, writable, configurable', () => {
    const { run, scope } = oldRealm();
    installCompat(scope);
    expect(run('(() => { const seen = []; for (const key in [1]) seen.push(key); for (const key in "a") seen.push(key); return seen.join(); })()')).toBe('0,0');
    expect(run('Object.keys(Object).includes("hasOwn")')).toBe(false);
    expect(run('JSON.stringify(Object.getOwnPropertyDescriptor(Array.prototype, "at"), ["writable", "configurable", "enumerable"])')).toBe('{"writable":true,"configurable":true,"enumerable":false}');
  });

  it('leaves a browser that has them its own', () => {
    const context = vm.createContext({ crypto: { getRandomValues: randomBytes, randomUUID: () => 'native' } });
    const run = (code: string) => vm.runInContext(code, context) as unknown;
    const before = run('[Array.prototype.at, String.prototype.at, Object.hasOwn]') as unknown[];
    installCompat(run('globalThis') as CompatScope);
    expect(run('[Array.prototype.at, String.prototype.at, Object.hasOwn]')).toEqual(before);
    expect(run('crypto.randomUUID()')).toBe('native');
  });

  it('does not make up ids where there is no source of randomness', () => {
    const { run, scope } = oldRealm({});
    installCompat(scope);
    expect(run('typeof crypto.randomUUID')).toBe('undefined');
    expect(run('[1].at(0)')).toBe(1);
  });

  it('fills crypto.randomUUID on a plain-http page, where even a current browser has none', () => {
    // An insecure origin keeps getRandomValues and drops randomUUID - the same shape as an old WebView.
    const { run, scope } = oldRealm({ getRandomValues: randomBytes, subtle: undefined });
    installCompat(scope);
    expect(run('crypto.randomUUID()')).toMatch(UUID_V4);
  });
});
