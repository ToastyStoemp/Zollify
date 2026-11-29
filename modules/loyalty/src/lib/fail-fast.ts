/**
 * Asking the server from the till without ever holding the till up.
 *
 * In a hall the usual trouble is a stalled connection: connected, nothing
 * gets through, and a request hangs for the shell's full 30 s (plus up to
 * 20 s renewing the token first) instead of failing. A scan cannot wait for
 * that. So a till-time question gets a short budget of its own, raced here
 * rather than asked of the shell - an older installed shell has no per-call
 * limit to give - and after one unanswered question the server counts as
 * "not answering" for a while, so the next scans do not each wait again.
 *
 * The consignment module carries the same file (modules cannot share code
 * outside the installed shell's packages) - keep the two alike.
 */

/** The server did not answer in time, or is known not to be answering. */
export class NoAnswerError extends Error {
  readonly noAnswer = true;
  constructor() {
    super('No answer from the server.');
  }
}

/** A refusal from the server carries a status; anything else never reached it or never came back. */
export const serverAnswered = (err: unknown): boolean => typeof (err as { status?: unknown } | null)?.status === 'number';

/**
 * Runs `run` for at most `ms`. Past that it fails with NoAnswerError whatever
 * `run` still waits on (a token renewal ignores the signal), and the signal
 * tells the request to let go.
 */
export async function withinBudget<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new NoAnswerError());
    }, ms);
  });
  const work = run(ctl.signal);
  // Once the budget has answered, how the abandoned request ends is nobody's business.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Remembers that the server is not answering, so only the first question pays for finding out. */
export interface ServerGate {
  /** True while the last unanswered question is recent: do not ask, say so at once. */
  down(): boolean;
  failed(): void;
  answered(): void;
}

export function createServerGate(backoffMs: number, now: () => number = () => Date.now()): ServerGate {
  let downUntil = 0;
  return {
    down: () => now() < downUntil,
    failed: () => void (downUntil = now() + backoffMs),
    answered: () => void (downUntil = 0),
  };
}

/**
 * One till-time question: refused at once while the gate is down, otherwise
 * asked within the budget. A refusal (404, 403) is an answer - the server is
 * there - and is thrown on as it came.
 */
export async function askServer<T>(gate: ServerGate, budgetMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (gate.down()) throw new NoAnswerError();
  try {
    const answer = await withinBudget(budgetMs, run);
    gate.answered();
    return answer;
  } catch (err) {
    if (serverAnswered(err)) {
      gate.answered();
      throw err;
    }
    gate.failed();
    throw new NoAnswerError();
  }
}
