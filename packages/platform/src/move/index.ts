import {
  IMPORT_CHUNK_MAX_OPS,
  figureDifferences,
  type ImportChunkResponse,
  type ImportCommitResponse,
  type ImportFigures,
  type ImportStatus,
  type ImportVerifyResponse,
  type ProfileUpdate,
  type Transaction,
} from '@zollify/shared';
import { openCoreDb, DB_ALIAS_PREFIX, type CoreDb, type ImportOpRec, type OutboxOp } from '../core/db';
import { deviceId } from '../core/device';
import { createBackupZip } from '../core/backup';
import { PUSH_MAX_BYTES, pushTimeoutMs } from '../core/sync';
import { openModuleConfigDb, MODULE_CONFIG_TABLE } from '../module-db';
import { getServerUrl, saveFile, setServerUrl } from '../native';
import { flushSecrets, removeSecretsWithPrefix, secretsReady, setSecret } from '../secure-store';
import { LOCAL_ID_PREFIX, isLocalId, isLocalMode, readLocalRecord } from '../local-mode';
import { finishMoveToServer, getAccount } from '../session';
import { MOVE_REFRESH_KEY, MoveHttpError, MoveSession, registerForMove, signInForMove } from './session';
import { readCleanup, readMoveState, writeMoveState, type MoveState } from './state';
import { keepCleaningUp, oweCleanup, tryCleanup, type CleanupOutcome } from './cleanup';
import { addCurrentOps, moveNamespace, type SnapshotContext } from './snapshot';

export { moveServer, MoveHttpError, MoveSession, type MoveServer, type SignInAnswer } from './session';
export { readMoveState, readCleanup, moveHoldsServerCopy, type MoveState, type MoveCleanup } from './state';
export { moveCleanup, tryCleanup, keepCleaningUp, cleanupWithPassword, abandonCleanup, cleanupBackoff, type CleanupOutcome } from './cleanup';
export { uuidv5 } from './snapshot';

/**
 * "Move to a sync account": a phone-only shop (local-mode.ts) becomes an
 * account on a server, into an account that is still empty. Loaded only when
 * the person opens it in Settings.
 *
 *   1. Sign in, or create the account, on the side (session.ts): the app
 *      itself stays local, untouched.
 *   2. The server must say the account is empty and give the phone its lock.
 *   3. A backup first: into the backup folder when one is set, else saved by
 *      the person.
 *   4. The shop as ops (snapshot.ts), kept on the phone (importOps) and sent
 *      in chunks; each chunk marked sent once the server has it, so a dropped
 *      connection or a killed app resumes at the first chunk not sent, and a
 *      chunk sent twice is stored once. Selling goes on meanwhile.
 *   5. The server's counts and totals against the phone's.
 *   6. Finishing (the screen blocks selling): what changed meanwhile, counts
 *      again, the business profile, logo, footer and receipt switches, the
 *      modules that were on, the commit - and then the switch, in one step:
 *      the databases are pointed at the server account, the sync cursor
 *      starts at 0, the outbox is sorted out, the session taken on. Until
 *      that alias is written the phone is a phone-only shop as before.
 *   7. Cancelling changes nothing of the shop on the phone, and always clears
 *      the server: it gives back what it got. When it cannot be reached the
 *      phone keeps asking until it has (cleanup.ts).
 *
 * What happens to the modules' own data: every phone-only module keeps its
 * data on the phone (its own databases and settings, sdk.db and sdk.config),
 * and those databases move with the shop through the same alias as core's,
 * so nothing is copied and nothing is lost - cost batches, customs declarant
 * details, label printer and print-story settings, the till's receipt and
 * terminal settings, its late card warnings. What syncs of a module (storage
 * places, the packing checklist, print stories: synced settings) goes up with
 * the settings. Modules that need a server (quick expenses, workshop names)
 * cannot run on a phone-only shop, so there is nothing of theirs waiting.
 */

export class MoveError extends Error {
  constructor(
    message: string,
    readonly differences: string[] = [],
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'MoveError';
  }
}

export type MoveStep = 'backup' | 'snapshot' | 'upload' | 'verify' | 'catch-up' | 'details' | 'commit' | 'switch';
export interface MoveProgress {
  step: MoveStep;
  /** Ops on the server so far, and in all. */
  sent: number;
  total: number;
}
type OnProgress = (p: MoveProgress) => void;

function localShop() {
  const account = getAccount();
  if (!isLocalMode() || !account || !isLocalId(account.accountId)) throw new MoveError('Only a shop on this phone only moves to a sync account.');
  return account;
}

const db = (): CoreDb => openCoreDb(localShop().accountId);

// ── 1-2. The account to move into ───────────────────────────────────────────

export { signInForMove, registerForMove };

/** The move's server session again, after the app was restarted. Null: sign in again. */
export async function resumeMoveSession(state: MoveState): Promise<MoveSession | null> {
  return MoveSession.resume(state.server, state.user);
}

const ownerOnly = "Only the account's owner - or, in an account without one, its lead admin - can move a shop into it. Sign in as them.";

/**
 * Checks the signed-in person may move the shop into this account, and that
 * it is empty (or already this phone's move), and remembers the move. A
 * refusal says why in plain words and remembers nothing.
 */
export async function chooseAccount(session: MoveSession): Promise<ImportStatus> {
  const shop = localShop();
  if (readCleanup() && (await tryCleanup()) !== 'cleared') {
    throw new MoveError(`The move cancelled earlier is still being cleared from ${readCleanup()?.server.url || 'its server'}. Once that is done - or given up - a new move can start.`);
  }
  if (session.user.role !== 'owner' && session.user.lead !== true) throw new MoveError(ownerOnly);
  const status = await session.call<ImportStatus>('/sync/import/status');
  if (status.state === 'has-data') throw new MoveError('This account already has products, events or sales. A shop can only move into a new, empty account - create one, or sign in to an empty one.');
  if (status.state === 'importing' && status.deviceId !== (await deviceId())) throw new MoveError('Another phone is already moving its shop into this account. Finish or cancel the move there first.');
  const kept = readMoveState();
  // A different account than the one the move began with: the earlier one's copy is not ours to build on.
  if (kept && kept.user.accountId !== session.user.accountId) await forgetMove();
  const same = kept?.user.accountId === session.user.accountId ? kept : null;
  writeMoveState({
    server: session.server,
    user: session.user,
    localAccountId: shop.accountId,
    importId: same?.importId ?? (status.state === 'importing' ? status.importId : null),
    backup: same?.backup ?? null,
    snapshotAt: same?.snapshotAt ?? null,
    snapshotFigures: same?.snapshotFigures ?? null,
    outboxMark: same?.outboxMark ?? null,
    committed: same?.committed ?? null,
    startedAt: same?.startedAt ?? Date.now(),
  });
  return status;
}

function state(): MoveState {
  const s = readMoveState();
  if (!s || s.localAccountId !== localShop().accountId) throw new MoveError('No move is under way on this phone. Start it again from Settings.');
  return s;
}
const save = (patch: Partial<MoveState>): MoveState => {
  const next = { ...state(), ...patch };
  writeMoveState(next);
  return next;
};

// ── 3. A backup first ───────────────────────────────────────────────────────

/** Whether the backup can go into the backup folder by itself, or has to be saved by the person. */
export async function backupGoesToFolder(): Promise<boolean> {
  try {
    const { readState, folderSupported } = await import('../auto-backup/runner');
    return folderSupported() && !!(await readState()).folder;
  } catch {
    return false;
  }
}

/**
 * The backup before anything leaves the phone: the backup folder's own run
 * when a folder is set, else the same zip as "Export a backup", saved where
 * the person chooses. Throws when it did not happen; the move does not go on
 * without it.
 */
export async function backupBeforeMove(): Promise<NonNullable<MoveState['backup']>> {
  state();
  if (await backupGoesToFolder()) {
    const { requestBackup } = await import('../auto-backup/runner');
    const outcome = await requestBackup('manual');
    if (outcome.kind !== 'done') throw new MoveError(outcome.kind === 'failed' ? `The backup did not work: ${outcome.message}` : 'The backup was not made, so nothing was moved.');
    return save({ backup: { at: outcome.at, how: 'folder', name: outcome.name } }).backup!;
  }
  const { blob, filename } = await createBackupZip();
  await saveFile(filename, blob, 'application/zip');
  return save({ backup: { at: Date.now(), how: 'saved', name: filename } }).backup!;
}

// ── 4-5. The upload ─────────────────────────────────────────────────────────

async function context(s: MoveState): Promise<SnapshotContext> {
  return { db: db(), localAccountId: s.localAccountId, namespace: await moveNamespace(s.user.accountId), deviceId: await deviceId() };
}

async function counts(core: CoreDb): Promise<{ sent: number; total: number }> {
  const [total, sent] = await Promise.all([core.importOps.count(), core.importOps.where('sent').equals(1).count()]);
  return { sent, total };
}

/** Sends every op not sent yet, oldest first, in chunks bounded by count and size. */
async function sendPending(session: MoveSession, s: MoveState, step: MoveStep, onProgress: OnProgress, signal?: AbortSignal): Promise<void> {
  const core = db();
  const device = await deviceId();
  for (;;) {
    if (signal?.aborted) throw new MoveError('Paused. The upload goes on from here when you continue.');
    const pending = await core.importOps.where('sent').equals(0).sortBy('idx');
    if (!pending.length) break;
    const batch: ImportOpRec[] = [];
    let bytes = 0;
    for (const rec of pending) {
      const size = JSON.stringify(rec.op.payload).length + 200;
      if (batch.length && (bytes + size > PUSH_MAX_BYTES || batch.length >= IMPORT_CHUNK_MAX_OPS)) break;
      batch.push(rec);
      bytes += size;
    }
    const body = JSON.stringify({ importId: s.importId, deviceId: device, ops: batch.map((r) => r.op) });
    let answer: ImportChunkResponse;
    try {
      answer = await session.call<ImportChunkResponse>('/sync/import', { method: 'POST', body, timeoutMs: pushTimeoutMs(body.length), signal });
    } catch (err) {
      if (err instanceof MoveHttpError || signal?.aborted) throw err;
      // No answer at all: the connection dropped or timed out. What the server confirmed stays marked as sent.
      throw new MoveError('The connection dropped. Nothing is lost and your shop is unchanged on this phone: the upload goes on where it stopped when you continue.', [], { cause: err });
    }
    // Accepted, already there, or refused for good (an op only the server writes): none of them is sent again.
    await core.importOps.bulkUpdate(batch.map((r) => ({ key: r.opId, changes: { sent: 1 as const } })));
    if (answer.refused?.length) console.warn(`[zollify] the server refused ${answer.refused.length} op(s) of the move`);
    onProgress({ step, ...(await counts(core)) });
  }
}

async function ensureImport(session: MoveSession, s: MoveState): Promise<MoveState> {
  const status = await session.call<ImportStatus>('/sync/import/status');
  if (status.state === 'has-data') throw new MoveError('This account has other data in it now, so the move stops here. Your shop is unchanged on this phone.');
  const started = await session.call<{ importId: string }>('/sync/import/start', { method: 'POST', body: JSON.stringify({ deviceId: await deviceId() }) });
  return started.importId === s.importId ? s : save({ importId: started.importId });
}

async function serverFigures(session: MoveSession, s: MoveState): Promise<ImportFigures> {
  return (await session.call<ImportVerifyResponse>(`/sync/import/${encodeURIComponent(s.importId!)}/verify`)).figures;
}

function checkFigures(phone: ImportFigures, server: ImportFigures): void {
  const differences = figureDifferences(phone, server);
  if (differences.length) {
    throw new MoveError('The server does not hold the same as this phone, so the move stops here. Your shop stays on this phone, unchanged; try again to send what is missing.', differences);
  }
}

/**
 * Takes the backup's place in the order (it must be done), builds the first
 * copy of the shop once, sends what is not sent and checks the server holds
 * that copy. Selling may go on all the while: what changes is sent when
 * finishing. Resumes wherever it stopped.
 */
export async function uploadShop(session: MoveSession, onProgress: OnProgress = () => {}, signal?: AbortSignal): Promise<MoveState> {
  let s = state();
  if (s.committed) return s;
  if (!s.backup) throw new MoveError('Make the backup first.');
  s = await ensureImport(session, s);
  if (s.snapshotAt === null) {
    onProgress({ step: 'snapshot', sent: 0, total: 0 });
    // Two writes, in this order: the ops (all or nothing), then the record that they are there.
    const { figures } = await addCurrentOps(await context(s), 'snapshot');
    s = save({ snapshotAt: Date.now(), snapshotFigures: figures });
  }
  onProgress({ step: 'upload', ...(await counts(db())) });
  await sendPending(session, s, 'upload', onProgress, signal);
  // Once finishing has added later changes the server holds more than the first copy: that is checked when finishing.
  const finishingBegan = s.outboxMark !== null || (await db().importOps.filter((r) => r.part === 'delta').count()) > 0;
  if (!finishingBegan) {
    onProgress({ step: 'verify', ...(await counts(db())) });
    checkFigures(s.snapshotFigures!, await serverFigures(session, s));
  }
  return s;
}

// ── 6. Finishing and the switch ─────────────────────────────────────────────

async function outboxTop(core: CoreDb): Promise<number> {
  return ((await core.ops.orderBy('seq').last())?.seq as number | undefined) ?? 0;
}

/** The business profile, the receipt's logo, footer and switches, and the modules that were on. Best effort: none of it is a record. */
async function sendDetails(session: MoveSession, s: MoveState, localModules: string[]): Promise<string[]> {
  const missed: string[] = [];
  const record = readLocalRecord();
  const profile = record?.snapshot.profile ?? localShop().profile;
  const update: ProfileUpdate = {
    // Only the owner may rename an account; a new one was created with this name already.
    ...(s.user.role === 'owner' && record?.snapshot.accountName ? { name: record.snapshot.accountName } : {}),
    artist: profile.artist as ProfileUpdate['artist'],
    defaultCurrency: profile.defaultCurrency,
    ...(profile.vat ? { vat: profile.vat as ProfileUpdate['vat'] } : {}),
    staffSeesTotals: profile.staffSeesTotals ?? false,
    ...(profile.sells ? { sells: profile.sells } : {}),
    ...(profile.links ? { links: profile.links as unknown as ProfileUpdate['links'] } : {}),
    setupCompleted: profile.setupCompletedAt !== null,
  };
  try {
    const res = await session.call<{ user?: MoveSession['user'] }>('/account/profile', { method: 'PUT', body: JSON.stringify(update) });
    if (res.user) session.user = res.user;
  } catch {
    missed.push('the business profile');
  }
  // The modules that were on here, on there too - their data is already on the phone.
  for (const moduleId of localModules) {
    try {
      await session.call('/modules/toggle', { method: 'POST', body: JSON.stringify({ moduleId, enabled: true }) });
    } catch {
      missed.push(`the ${moduleId} module`);
    }
  }
  // The till keeps its logo and footer in its own settings (pos lib/branding.ts); the server's copy serves the other devices.
  try {
    const config = openModuleConfigDb(s.localAccountId, 'pos').table<{ key: string; value: unknown }>(MODULE_CONFIG_TABLE);
    const [logo, footer, links] = await Promise.all(['receipt.logoScreenB64', 'receipt.footerText', 'cache.receiptLinks'].map((k) => config.get(k).then((r) => r?.value)));
    const branding: Record<string, string> = {};
    if (typeof logo === 'string' && logo) branding.logo = logo;
    if (typeof footer === 'string' && footer.trim()) branding.footer = footer;
    if (Object.keys(branding).length) await session.call('/m/pos/branding', { method: 'PUT', body: JSON.stringify(branding) });
    const toggles = (links as { value?: { showOnPrint?: unknown } } | undefined)?.value;
    if (toggles && typeof toggles === 'object') await session.call('/m/pos/receipt-links', { method: 'PUT', body: JSON.stringify({ showOnPrint: toggles.showOnPrint === true, showEvents: false }) });
  } catch {
    // The till fills a blank logo and footer on the server by itself once it is online (backfillBranding).
    missed.push('the receipt logo and footer (the till sends them itself later)');
  }
  return missed;
}

/**
 * Finishing: while the screen blocks selling, sends what changed during the
 * upload, checks the counts against the phone as it is now, sends the
 * details, commits, and switches. Returns what could not be carried over
 * (never a record: the profile, a logo). The caller reloads the app.
 */
export async function finishMove(session: MoveSession, opts: { localModules?: string[]; onProgress?: OnProgress } = {}): Promise<{ missed: string[] }> {
  const onProgress = opts.onProgress ?? (() => {});
  let s = state();
  const core = db();
  let missed: string[] = [];
  if (!s.committed) {
    if (s.snapshotAt === null) throw new MoveError('Send the shop first.');
    // Changes after this point are kept in the outbox and pushed as usual once switched.
    if (s.outboxMark === null) s = save({ outboxMark: await outboxTop(core) });
    s = await ensureImport(session, s);
    onProgress({ step: 'catch-up', ...(await counts(core)) });
    const { figures } = await addCurrentOps(await context(s), 'delta');
    await sendPending(session, s, 'catch-up', onProgress);
    onProgress({ step: 'verify', ...(await counts(core)) });
    checkFigures(figures, await serverFigures(session, s));
    onProgress({ step: 'details', ...(await counts(core)) });
    missed = await sendDetails(session, s, opts.localModules ?? []);
    onProgress({ step: 'commit', ...(await counts(core)) });
    try {
      const done = await session.call<ImportCommitResponse>(`/sync/import/${encodeURIComponent(s.importId!)}/commit`, { method: 'POST', body: JSON.stringify({ figures }) });
      s = save({ committed: { at: Date.now(), epoch: done.epoch } });
    } catch (err) {
      // The server counted once more before lifting its lock, and found a difference.
      const listed = err instanceof MoveHttpError && err.status === 409 ? (err.body as { differences?: unknown } | null)?.differences : undefined;
      if (Array.isArray(listed)) throw new MoveError('The server does not hold the same as this phone, so the move stops here. Your shop stays on this phone, unchanged.', listed.map(String));
      throw err;
    }
  }
  onProgress({ step: 'switch', ...(await counts(core)) });
  await switchToServer(session, s);
  return { missed };
}

/**
 * The switch, after the commit. First the phone's data is made ready for the
 * server account (one database transaction): sales name the server's owner
 * instead of the phone's local person, outbox ops made before finishing stay
 * local for good (their data went up in the move), later ones are queued to
 * push, the sync cursor starts at 0 at the server's epoch, and the move's
 * ops go. Then the one switch: the alias that points the server account at
 * these databases, and the session. Until the alias is written the phone
 * is still the phone-only shop.
 */
async function switchToServer(session: MoveSession, s: MoveState): Promise<void> {
  const core = db();
  const user = session.user;
  const seller = { userId: user.id, email: user.email };
  const mark = s.outboxMark ?? 0;
  const result = await session.loginResult();
  const named = (tx: Transaction): boolean => !tx.soldBy?.userId || tx.soldBy.userId.startsWith(LOCAL_ID_PREFIX);
  await core.transaction('rw', [core.transactions, core.ops, core.settings, core.importOps], async () => {
    const sales = (await core.transactions.toArray()).filter(named);
    if (sales.length) await core.transactions.bulkPut(sales.map((tx) => ({ ...tx, soldBy: seller })));
    const outbox = await core.ops.toArray();
    const changed: OutboxOp[] = [];
    for (const op of outbox) {
      const later = (op.seq ?? 0) > mark;
      const want: OutboxOp['synced'] = later ? 0 : op.synced === 1 ? 1 : 2;
      let payload = op.payload;
      if (later && (op.type === 'tx.create' || op.type === 'tx.test.create') && named(op.payload as Transaction)) payload = { ...(op.payload as Transaction), soldBy: seller };
      if (want !== op.synced || payload !== op.payload) changed.push({ ...op, synced: want, payload, userId: later ? user.id : op.userId });
    }
    if (changed.length) await core.ops.bulkPut(changed);
    await core.settings.bulkPut([
      { key: 'core.syncCursor', value: 0 },
      { key: 'core.syncEpoch', value: s.committed?.epoch ?? 0 },
    ]);
    await core.importOps.clear();
  });

  // The switch itself.
  try {
    localStorage.setItem(`${DB_ALIAS_PREFIX}${user.accountId}`, s.localAccountId);
  } catch {
    throw new MoveError('This phone could not keep the switch (its storage is blocked or full). The shop stays on this phone; the server account is ready - try finishing again.');
  }
  if (s.server.url) setServerUrl(s.server.url);
  finishMoveToServer(result);
  // The phone-only shop's own keys go: its move state, its app lock and its settings.
  await secretsReady();
  setSecret(MOVE_REFRESH_KEY, null);
  removeSecretsWithPrefix(['zollify.local.']);
  await flushSecrets();
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('zollify.local.')) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* no storage */
  }
}

// ── 7. Cancelling ───────────────────────────────────────────────────────────

/** Forgets the move on this phone: its ops and state. The shop's own data is never touched. */
export async function forgetMove(): Promise<void> {
  const s = readMoveState();
  if (s) await openCoreDb(s.localAccountId).importOps.clear().catch(() => undefined);
  writeMoveState(null);
  await secretsReady();
  setSecret(MOVE_REFRESH_KEY, null);
  await flushSecrets();
}

/**
 * Stops the move; the phone's shop is as it was, and the server gives back
 * what it got, so the account is empty and open again. When the server
 * cannot be reached (or the sign-in ran out) the clean-up is owed and the
 * phone keeps trying (cleanup.ts); erasing a name waits until it is done.
 * `session`: the move's sign-in, when there is one in hand.
 */
export async function cancelMove(session: MoveSession | null): Promise<CleanupOutcome> {
  const s = readMoveState();
  if (s?.committed) throw new MoveError('The server already has the whole shop: only the switch on this phone is left. Finish the move.');
  if (!s) return 'cleared';
  // Signed in for the move, but nothing asked of the account yet apart from its status: nothing to clear.
  if (!s.importId && !s.backup) {
    await forgetMove();
    return 'cleared';
  }
  // Written down first: a phone killed from here on still owes the clean-up.
  await oweCleanup(s);
  await forgetMove();
  const outcome = await tryCleanup(session);
  if (outcome === 'owed') keepCleaningUp();
  return outcome;
}

/** The server this app talks to after the move, for the screen: its address, or this site. */
export const moveTarget = (s: MoveState): string => s.server.url || getServerUrl() || location.origin;
