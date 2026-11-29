import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOKUP_NO_ANSWER, TILL_LOOKUP_BUDGET_MS, askLookups, type LookupHandler } from '../till-lookup';

/**
 * The till's search asks the modules about a code it does not know. On a
 * stalled connection a module's request hangs instead of failing; the
 * backstop gives the till its answer within one shared budget whatever the
 * modules wait on, and a late answer reaches nobody.
 */

const never: LookupHandler = () => new Promise(() => undefined);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function timed<T>(work: Promise<T>): Promise<{ ms: number; value: T }> {
  const start = Date.now();
  let done = false;
  let value!: T;
  void work.then((v) => ((done = true), (value = v)));
  while (!done) await vi.advanceTimersByTimeAsync(50);
  return { ms: Date.now() - start, value };
}

describe('asking the modules about an unknown code', () => {
  it('answers within the budget when a module never answers, with a line that is not "no such product"', async () => {
    const { ms, value } = await timed(askLookups([never], 'ABC123'));
    expect(ms).toBeLessThanOrEqual(TILL_LOOKUP_BUDGET_MS + 50);
    expect(value).toEqual(LOOKUP_NO_ANSWER);
  });

  it('shares one budget between modules: two hanging modules do not take twice as long', async () => {
    const { ms } = await timed(askLookups([never, never], 'ABC123'));
    expect(ms).toBeLessThanOrEqual(TILL_LOOKUP_BUDGET_MS + 50);
  });

  it('ignores an answer that comes after the budget', async () => {
    let late = false;
    const slow: LookupHandler = () => new Promise((resolve) => setTimeout(() => ((late = true), resolve({ handled: true, message: 'late' })), TILL_LOOKUP_BUDGET_MS + 5000));
    const { value } = await timed(askLookups([slow], 'ABC123'));
    expect(value).toEqual(LOOKUP_NO_ANSWER);
    await vi.advanceTimersByTimeAsync(6000);
    expect(late).toBe(true);
    // The till already moved on: the answer it got is still the "no answer" one.
    expect(value).toEqual(LOOKUP_NO_ANSWER);
  });

  it('lets a second scan through while the first still hangs', async () => {
    const first = askLookups([never], 'FIRST');
    const quick: LookupHandler = async (code) => (code === 'SECOND' ? { handled: true, message: 'second' } : new Promise(() => undefined));
    const { ms, value } = await timed(askLookups([quick], 'SECOND'));
    expect(ms).toBeLessThan(100);
    expect(value).toEqual({ handled: true, message: 'second' });
    await timed(first);
  });

  it('asks the next module when one throws, and returns null when nobody knows the code', async () => {
    const broken: LookupHandler = () => {
      throw new Error('boom');
    };
    const none: LookupHandler = async () => null;
    expect((await timed(askLookups([broken, none], 'X'))).value).toBeNull();
    const knows: LookupHandler = async () => ({ productId: 'p1', variantId: null });
    expect((await timed(askLookups([broken, knows], 'X'))).value).toEqual({ productId: 'p1', variantId: null });
  });
});
