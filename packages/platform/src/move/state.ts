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

/** True once data went to a server for a move that is not finished: erasing a name must wait (local-tools.ts). */
export function moveHoldsServerCopy(): boolean {
  const state = readMoveState();
  return !!state?.importId && state.snapshotAt !== null && !state.committed;
}
