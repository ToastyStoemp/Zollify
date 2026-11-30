import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSignOutGuard, resetSignOutGuards, signOutWarnings } from '../core/sign-out-guards';

/**
 * Before a sign-out takes the device's data away, modules hand over what only
 * this device holds, or say what would be lost. The sign-out never waits
 * longer than the budget, whatever a module does.
 */

beforeEach(() => {
  vi.useFakeTimers();
  resetSignOutGuards();
});
afterEach(() => vi.useRealTimers());

describe('asking modules before signing out', () => {
  it('collects what each module says would be lost, and nothing from a module with nothing to lose', async () => {
    registerSignOutGuard('a', async () => '2 workshop names have not reached the server yet.');
    registerSignOutGuard('b', async () => null);
    registerSignOutGuard('c', async () => '   ');
    expect(await signOutWarnings(3000)).toEqual(['2 workshop names have not reached the server yet.']);
  });

  it('hands each guard the budget, and does not wait past it for one that hangs or throws', async () => {
    const budgets: number[] = [];
    registerSignOutGuard('slow', (ms) => (budgets.push(ms), new Promise(() => undefined)));
    registerSignOutGuard('broken', async () => {
      throw new Error('boom');
    });
    registerSignOutGuard('fine', async () => 'Lost: 1 thing.');
    let done: string[] | null = null;
    void signOutWarnings(3000).then((w) => (done = w));
    await vi.advanceTimersByTimeAsync(3000);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toEqual(['Lost: 1 thing.']);
    expect(budgets).toEqual([3000]);
  });

  it('a module unloaded is not asked any more', async () => {
    const off = registerSignOutGuard('gone', async () => 'should not be asked');
    off();
    expect(await signOutWarnings()).toEqual([]);
  });
});
