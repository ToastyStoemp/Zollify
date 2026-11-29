import type { SignOutGuard } from '@zollify/sdk';

/**
 * What modules still have to hand to the server before this device signs
 * out and its data goes (device-wipe.ts) - names for workshop places sold
 * offline, say. Each module gets one guard. Before signing out the shell asks
 * every guard at once, within a short budget: a guard tries to hand its work
 * over, and says in plain words what would be lost if it could not. The
 * shell then lets the person wait instead.
 *
 * Only for a sign-out someone chose. A removed device is wiped without
 * asking: there is nobody to wait for and no server that would take it.
 */

const guards = new Map<string, SignOutGuard>();

/** The default budget for all guards together: long enough to hand a few names over, short enough not to hold anyone. */
export const SIGN_OUT_GUARD_BUDGET_MS = 3000;

export function registerSignOutGuard(moduleId: string, guard: SignOutGuard): () => void {
  guards.set(moduleId, guard);
  return () => {
    if (guards.get(moduleId) === guard) guards.delete(moduleId);
  };
}

/**
 * Asks every guard, in parallel, and gives what they say would be lost. A
 * guard that throws says nothing; one still busy past the budget (plus a
 * little) is given up on and says nothing either - each guard bounds its own
 * work by the budget it is handed.
 */
export async function signOutWarnings(budgetMs = SIGN_OUT_GUARD_BUDGET_MS): Promise<string[]> {
  const ask = (guard: SignOutGuard): Promise<string | null> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), budgetMs + 500);
      Promise.resolve()
        .then(() => guard(budgetMs))
        .then(
          (w) => resolve(typeof w === 'string' && w.trim() ? w.trim() : null),
          () => resolve(null),
        )
        .finally(() => clearTimeout(timer));
    });
  const answers = await Promise.all([...guards.values()].map(ask));
  return answers.filter((w): w is string => !!w);
}

/** Tests only. */
export function resetSignOutGuards(): void {
  guards.clear();
}
