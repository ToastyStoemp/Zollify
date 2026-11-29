import { afterEach, describe, expect, it, vi } from 'vitest';

/** Takes a built-in away for one test, as on a WebView that never had it, and loads the fills afresh. */
async function withoutBuiltIn<T>(target: object, name: string, check: () => T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(target, name)!;
  delete (target as Record<string, unknown>)[name];
  try {
    vi.resetModules();
    await import('../compat');
    return check();
  } finally {
    Object.defineProperty(target, name, original);
  }
}

afterEach(() => vi.resetModules());

describe('compat fills for WebView 89', () => {
  it('fills Array.prototype.at, counting negatives from the end', async () => {
    const result = await withoutBuiltIn(Array.prototype, 'at', () => {
      const list = ['a', 'b', 'c'];
      return [list.at(0), list.at(-1), list.at(1.9), list.at(3), list.at(-4), Object.keys(list)];
    });
    expect(result).toEqual(['a', 'c', 'b', undefined, undefined, ['0', '1', '2']]);
  });

  it('fills String.prototype.at', async () => {
    const result = await withoutBuiltIn(String.prototype, 'at', () => ['abc'.at(0), 'abc'.at(-1), 'abc'.at(5)]);
    expect(result).toEqual(['a', 'c', undefined]);
  });

  it('fills Object.hasOwn with own properties only', async () => {
    const result = await withoutBuiltIn(Object, 'hasOwn', () => [Object.hasOwn({ a: 1 }, 'a'), Object.hasOwn({ a: 1 }, 'toString'), Object.hasOwn(Object.create(null), 'a')]);
    expect(result).toEqual([true, false, false]);
  });

  it('leaves a browser that has them alone', async () => {
    const real = Array.prototype.at;
    vi.resetModules();
    await import('../compat');
    expect(Array.prototype.at).toBe(real);
  });
});
