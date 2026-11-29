import type { TillHandled, TillLookup } from '@zollify/sdk';

/**
 * Asking the modules about a code the catalogue does not know.
 *
 * A module may ask the server (whose item is this label? whose card is
 * this?), and on a stalled connection that request hangs rather than fails.
 * The modules that ship with the app bound their own questions; this is the
 * backstop for one that does not, so no scan ever holds the till's search
 * longer than this, whatever a module is waiting on.
 */

/** How long all modules together may take over one unknown code. */
export const TILL_LOOKUP_BUDGET_MS = 2500;

export type LookupAnswer = TillLookup | TillHandled | null;
export type LookupHandler = (code: string) => Promise<LookupAnswer>;

/** What the till shows when the modules ran out of time: not "no such product" - nobody knows yet. */
export const LOOKUP_NO_ANSWER: TillHandled = { handled: true, message: 'No answer for that code in time (connection?) - carry on, and scan it again in a moment.' };

const OUT_OF_TIME = Symbol('out of time');

/** One module's answer, or OUT_OF_TIME after `ms`. A module that throws has no answer; the next one is asked. */
function answerWithin(handler: LookupHandler, code: string, ms: number): Promise<LookupAnswer | typeof OUT_OF_TIME> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(OUT_OF_TIME), ms);
    // A handler may throw before it returns a promise: that is no answer either.
    void Promise.resolve()
      .then(() => handler(code))
      .catch(() => null)
      .then((answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
  });
}

/** The first module with an answer wins, in the order they registered; all of them share one budget. */
export async function askLookups(handlers: readonly LookupHandler[], code: string, budgetMs = TILL_LOOKUP_BUDGET_MS): Promise<LookupAnswer> {
  const deadline = Date.now() + budgetMs;
  for (const handler of handlers) {
    const left = deadline - Date.now();
    if (left <= 0) return LOOKUP_NO_ANSWER;
    const answer = await answerWithin(handler, code, left);
    if (answer === OUT_OF_TIME) return LOOKUP_NO_ANSWER;
    if (answer) return answer;
  }
  return null;
}
