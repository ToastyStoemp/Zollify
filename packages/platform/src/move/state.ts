import type { ImportFigures } from '@zollify/shared';
import type { AuthUser, MoveServer } from './session';

/**
 * Where a phone-only shop's move to a sync account has got (move/index.ts),
 * remembered on the phone so it resumes after the app was killed. No secret
 * in it: the refresh token is in the secure store (session.ts), the access
 * token in memory only. `zollify.local.` keys are wiped with the shop.
 */
export const MOVE_STATE_KEY = 'zollify.local.move';

export interface MoveState {
  server: MoveServer;
  /** Who signed in for the move, as the server answered: ids, email, role, the account's name and profile. */
  user: AuthUser;
  /** The phone-only account being moved. */
  localAccountId: string;
  importId: string | null;
  /** The automatic backup taken first. */
  backup: { at: number; how: 'folder' | 'saved'; name?: string } | null;
  /** When the first copy of the shop was built, and its figures (what verify compares against). */
  snapshotAt: number | null;
  snapshotFigures: ImportFigures | null;
  /** The phone's outbox position when finishing began: later changes are pushed as usual after the switch. */
  outboxMark: number | null;
  /** The server lifted its lock: only the switch on the phone is left. */
  committed: { at: number; epoch: number } | null;
  startedAt: number;
}

export function readMoveState(): MoveState | null {
  try {
    const raw = JSON.parse(localStorage.getItem(MOVE_STATE_KEY) ?? 'null') as MoveState | null;
    return raw && typeof raw === 'object' && raw.user?.accountId && raw.localAccountId ? raw : null;
  } catch {
    return null;
  }
}

export function writeMoveState(state: MoveState | null): void {
  try {
    if (state) localStorage.setItem(MOVE_STATE_KEY, JSON.stringify(state));
    else localStorage.removeItem(MOVE_STATE_KEY);
  } catch {
    /* no storage: the move cannot resume after a restart, and says so where it starts */
  }
}

/**
 * A cancelled move whose server has not yet confirmed it gave back what it
 * got (move/cleanup.ts). The phone keeps asking it - with the move's refresh
 * token, still in the secure store - until it has, or the person gives up on
 * that server.
 */
export const MOVE_CLEANUP_KEY = 'zollify.local.move.cleanup';

export interface MoveCleanup {
  server: MoveServer;
  user: AuthUser;
  /** Null: cancelled before the phone heard back that the move had begun - the server is asked. */
  importId: string | null;
  /** The shop, or part of it, went up: erasing a name on the phone waits for the clean-up. */
  heldCopy: boolean;
  /** When the move was cancelled. */
  since: number;
  attempts: number;
  lastTriedAt: number | null;
  /** Not before this: the back-off between tries. */
  nextAt: number;
  /**
   * Why the phone stopped trying by itself: the kept sign-in no longer works
   * ('signin': the password again), or the server refused (`refused`, with
   * its words). Null while it keeps trying.
   */
  problem: null | 'signin' | 'refused';
  message?: string;
}

export function readCleanup(): MoveCleanup | null {
  try {
    const raw = JSON.parse(localStorage.getItem(MOVE_CLEANUP_KEY) ?? 'null') as MoveCleanup | null;
    return raw && typeof raw === 'object' && (typeof raw.importId === 'string' || raw.importId === null) && raw.server?.api && raw.user?.accountId ? raw : null;
  } catch {
    return null;
  }
}

export function writeCleanup(cleanup: MoveCleanup | null): void {
  try {
    if (cleanup) localStorage.setItem(MOVE_CLEANUP_KEY, JSON.stringify(cleanup));
    else localStorage.removeItem(MOVE_CLEANUP_KEY);
  } catch {
    /* no storage */
  }
}

/**
 * True while a server holds a copy of the shop's sales that the phone cannot
 * change: a move under way that sent data, or a cancelled one whose server
 * has not confirmed the clean-up. Erasing a name must wait (local-tools.ts).
 */
export function moveHoldsServerCopy(): boolean {
  const state = readMoveState();
  if (state?.importId && state.snapshotAt !== null && !state.committed) return true;
  return readCleanup()?.heldCopy === true;
}

/** A cancelled move still owes its server a clean-up: the app starts trying again (boot.ts). Cheap: no module of the move loads for it. */
export function moveCleanupOwed(): boolean {
  return readCleanup() !== null;
}
