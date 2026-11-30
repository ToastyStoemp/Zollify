import { computed, ref, shallowRef } from 'vue';
import { getStoredRefreshToken, isNative, storeRefreshToken } from './native';
import { flushSecrets, secretsReady, secureStoreDegraded } from './secure-store';
import type { AccountSnapshot, HttpError, Role } from '@zollify/sdk';
import { emptyProfile, type ProfileUpdate, type TokenResponse } from '@zollify/shared';
import {
  LOCAL_ID_PREFIX,
  LOCAL_OWNER_ID,
  LocalModeError,
  enterLocalModeForReload,
  isLocalId,
  leaveLocalModeForReload,
  inAndroidApp,
  isLocalMode,
  readLocalRecord,
  writeLocalRecord,
  type LocalAccountRecord,
} from './local-mode';

/**
 * Session and token handling.
 *
 * The access token is held in memory only and never written to localStorage.
 * The refresh token never reaches JavaScript at all - the server sets it as an
 * httpOnly, Secure, SameSite cookie. That combination means an XSS bug can at
 * worst borrow the current tab's short-lived access token; it cannot exfiltrate
 * a 90-day refresh token. With runtime-loaded modules executing in this origin,
 * that distinction is the difference between a bad day and a breach.
 */

/**
 * The server's auth response. The refresh token is absent on web - the gateway
 * strips it and sets an httpOnly cookie instead - so only `accessToken` and
 * `user` are relied on here.
 */
export type LoginResult = Omit<TokenResponse, 'refreshToken'> & { refreshToken?: string };

/**
 * Maps the server's AuthUser onto the snapshot modules see through the SDK.
 * An id that starts like a local account's is refused: it would be taken for
 * a phone-only shop (local-mode.ts), and phone-only data for the server's.
 */
function toSnapshot(user: TokenResponse['user']): AccountSnapshot {
  if (isLocalId(user.accountId) || isLocalId(user.id)) throw new Error(`The server answered with an id starting with "${LOCAL_ID_PREFIX}", which this app keeps for accounts on this phone only. Refused.`);
  return {
    accountId: user.accountId,
    accountName: user.accountName,
    userId: user.id,
    email: user.email,
    role: user.role as Role,
    allowedEventIds: user.allowedEventIds ?? null,
    profile: user.profile ?? emptyProfile(),
    lead: user.lead === true,
  };
}

/**
 * Adopts a fresh user record from the server - after the profile is edited,
 * for instance - without touching the tokens.
 */
export function applyUser(user: TokenResponse['user']): void {
  const next = toSnapshot(user);
  const person = people.get(next.userId);
  if (person) people.set(next.userId, { ...person, snapshot: next });
  // The profile and name are the account's: everyone on the device sees the change.
  if (account.value && account.value.userId !== next.userId) {
    setAccount({ ...account.value, accountName: next.accountName, profile: next.profile });
  } else setAccount(next);
  if (account.value?.userId === next.userId) remember(account.value);
}

/**
 * Reads the expiry out of the access token itself.
 *
 * The server does not report a lifetime separately, and hard-coding one here
 * would silently drift the moment ACCESS_TTL changes. The `exp` claim is not
 * trusted for authorisation - only to decide when to refresh - so decoding
 * without verifying is fine.
 */
function expiryFromJwt(token: string): number {
  try {
    const [, payload] = token.split('.');
    if (!payload) return 0;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const exp = (JSON.parse(json) as { exp?: number }).exp;
    return typeof exp === 'number' ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

// The device session: whoever signed this device in. It owns the refresh
// cookie, the realtime socket and the right to unlock others on this device.
const accessToken = shallowRef<string | null>(null);
const expiresAt = ref(0);
const account = shallowRef<AccountSnapshot | null>(null);
const accountListeners = new Set<(a: AccountSnapshot | null) => void>();

/**
 * People unlocked on a shared till (see till-lock.ts), by user id. Each holds
 * a short-lived token of their own, renewed with the device's grant for them;
 * none of them has a refresh token.
 */
export interface PersonSession {
  snapshot: AccountSnapshot;
  /** Null when unlocked offline: the person is known, but requests go as the device. */
  token: string | null;
  expiresAt: number;
  grant: string;
}
const people = new Map<string, PersonSession>();
/** Who is using the device: one of `people`, or null for the device session's own user. */
const activeUserId = shallowRef<string | null>(null);

/** Refresh this long before actual expiry, so an in-flight request never races it. */
const REFRESH_SKEW_MS = 30_000;

const active = (): PersonSession | null => (activeUserId.value ? (people.get(activeUserId.value) ?? null) : null);

/** The person using the app: an unlocked colleague on a shared till, otherwise the device session's user. */
export const currentAccount = computed(() => {
  void activeUserId.value;
  return account.value ? (active()?.snapshot ?? account.value) : null;
});
export const isAuthenticated = computed(() => account.value !== null);
/** Signed in from what this device remembers, the server not reached yet: data is local, syncing waits. */
export const signedInOffline = computed(() => account.value !== null && accessToken.value === null);

// ── Starting without the server ─────────────────────────────────────────────
//
// A booth restarts the app at a venue with no signal. The data is on the
// device (per account, see core/db.ts) and the refresh token is too, but the
// server is needed to turn it into a session - so the app used to open on the
// login screen and nothing could be sold until the signal came back.
//
// Now the device remembers who signed it in: the account snapshot only (ids,
// role, profile), never a token. Starting without the server resumes as that
// person; the first request that reaches the server renews the session or,
// if the server refuses it (removed, signed out elsewhere), ends it then. A
// refusal or a sign-out forgets the snapshot at once.
const REMEMBER_KEY = 'zollify.device-account';
/** Longest a remembered sign-in is used without the server - the web refresh token's default life. */
const REMEMBER_MS = 30 * 24 * 3600 * 1000;

function remember(snapshot: AccountSnapshot | null): void {
  try {
    if (snapshot) localStorage.setItem(REMEMBER_KEY, JSON.stringify({ snapshot, at: Date.now() }));
    else localStorage.removeItem(REMEMBER_KEY);
  } catch {
    /* no storage: the app simply needs the server to start, as before */
  }
}

/**
 * Starts as the person who last signed this device in, when the server could
 * not be reached. False when nobody is remembered, or it was too long ago.
 */
export function resumeOffline(now = Date.now()): boolean {
  // A phone-only shop resumes as itself (resumeLocalAccount), never as a server account remembered from before.
  if (account.value || isLocalMode()) return false;
  try {
    const raw = localStorage.getItem(REMEMBER_KEY);
    if (!raw) return false;
    const { snapshot, at } = JSON.parse(raw) as { snapshot?: AccountSnapshot; at?: number };
    if (!snapshot?.accountId || !snapshot.userId || typeof at !== 'number' || now - at > REMEMBER_MS) return false;
    setAccount(snapshot);
    return true;
  } catch {
    return false;
  }
}

/** The live bearer token, for the one place (the realtime socket) that cannot use authFetch. */
export function getAccessToken(): string | null {
  return accessToken.value;
}

export function getAccount(): AccountSnapshot | null {
  return account.value ? (active()?.snapshot ?? account.value) : null;
}

/** Whoever signed the device in, whoever is using it now. */
export function getDeviceAccount(): AccountSnapshot | null {
  return account.value;
}

// ── People on a shared till ─────────────────────────────────────────────────

/** Makes an unlocked person the one using the app; null hands it back to the device session's user. */
export function setActivePerson(session: PersonSession | null): void {
  if (session) people.set(session.snapshot.userId, session);
  activeUserId.value = session?.snapshot.userId ?? null;
  notifyAccount();
}

/** A person's session, still held for syncing what they did, even when someone else is using the till. */
export function personSession(userId: string): PersonSession | null {
  return people.get(userId) ?? null;
}

/** The unlocked colleague using the device, or null when it is the device session's own user. */
export function activePersonId(): string | null {
  return activeUserId.value;
}

export function dropPerson(userId: string): void {
  people.delete(userId);
  if (activeUserId.value === userId) {
    activeUserId.value = null;
    notifyAccount();
  }
}

/** Builds a person's session from the server's unlock answer. */
export function personFrom(result: { accessToken: string; user: TokenResponse['user'] }, grant: string): PersonSession {
  return { snapshot: toSnapshot(result.user), token: result.accessToken, expiresAt: expiryFromJwt(result.accessToken) || Date.now() + 60_000, grant };
}

/** Called when a person's token cannot be renewed (they were removed, or their unlock ran out). */
let onPersonLost: (userId: string, wasActive: boolean) => void = () => {};
export function onPersonSessionLost(handler: (userId: string, wasActive: boolean) => void): void {
  onPersonLost = handler;
}

export function onAccountChange(handler: (a: AccountSnapshot | null) => void): () => void {
  accountListeners.add(handler);
  return () => accountListeners.delete(handler);
}

function setAccount(next: AccountSnapshot | null): void {
  account.value = next;
  notifyAccount();
}

function notifyAccount(): void {
  const next = getAccount();
  for (const listener of [...accountListeners]) {
    try {
      listener(next);
    } catch (err) {
      console.error('[zollify] account listener threw', err);
    }
  }
}

export function applyLogin(result: LoginResult): void {
  // A phone-only shop becomes a server account only through the confirmed move, never a stray sign-in.
  if (isLocalMode()) throw new LocalModeError('Signing in');
  // Checked before anything is kept: a refused answer leaves no token behind.
  const snapshot = toSnapshot(result.user);
  accessToken.value = result.accessToken;
  if (result.refreshToken) storeRefreshToken(result.refreshToken);
  // Fall back to a conservative minute if the token carries no usable exp, so a
  // malformed claim means "refresh soon" rather than "never refresh".
  expiresAt.value = expiryFromJwt(result.accessToken) || Date.now() + 60_000;
  setAccount(snapshot);
  remember(account.value);
}

// ── On this phone only ──────────────────────────────────────────────────────
//
// See local-mode.ts. The local account is the snapshot alone: no token, no
// expiry, nothing to refresh. One person, the owner.

/**
 * Creates the phone-only account and puts the app in local mode. The caller
 * reloads the app straight after (`leaveOnPurpose(); location.reload()`), so
 * it starts cleanly in its new mode - nothing of a server session carries over.
 */
export function startLocalAccount(name: string, profile: Partial<AccountSnapshot['profile']> = {}): LocalAccountRecord {
  if (!inAndroidApp()) throw new Error('A shop on this phone only runs in the Zollify Android app.');
  if (account.value) throw new Error('Sign out first: a phone-only shop starts on a device nobody is signed in on.');
  const accountName = name.trim().slice(0, 80) || 'My shop';
  const record: LocalAccountRecord = {
    mode: 'local',
    createdAt: Date.now(),
    snapshot: {
      accountId: `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`,
      accountName,
      userId: LOCAL_OWNER_ID,
      email: '',
      role: 'owner',
      allowedEventIds: null,
      profile: { ...emptyProfile(), ...profile },
      lead: true,
      localOnly: true,
    },
  };
  writeLocalRecord(record);
  if (!readLocalRecord()) throw new Error('This device could not keep the shop (its storage is blocked or full), so it cannot run on this phone only.');
  enterLocalModeForReload();
  return record;
}

/** Starts as the phone-only account this device holds. False when it is not in local mode. */
export function resumeLocalAccount(): boolean {
  if (account.value || !isLocalMode()) return false;
  const record = readLocalRecord();
  if (!record) return false;
  setAccount(record.snapshot);
  return true;
}

/**
 * The last step of moving a phone-only shop to a sync account (move/index.ts):
 * the phone-only record goes and the move's server session becomes this
 * device's - its refresh token stored as any sign-in's, the account
 * remembered so the app starts as it even before the server answers. The
 * caller has already pointed the shop's databases at the server account
 * (core/db.ts dbAccountId) and reloads straight after, so the app starts
 * cleanly as the server account: nothing here tells the running screens.
 */
export function finishMoveToServer(result: LoginResult): void {
  if (!isLocalMode()) throw new Error('Only a phone-only shop moves to a sync account.');
  // Checked before anything changes: a refused answer leaves the shop as it was.
  const snapshot = toSnapshot(result.user);
  writeLocalRecord(null);
  leaveLocalModeForReload();
  accessToken.value = result.accessToken;
  expiresAt.value = expiryFromJwt(result.accessToken) || Date.now() + 60_000;
  // In the app the token came in the body; on the web the server's cookie holds it.
  if (result.refreshToken) storeRefreshToken(result.refreshToken);
  remember(snapshot);
}

/** Local mode: the account's name or profile changed on this phone. */
function applyLocalSnapshot(next: AccountSnapshot): void {
  const record = readLocalRecord();
  if (!record || record.snapshot.accountId !== next.accountId) throw new Error('The phone-only account is not on this device any more.');
  writeLocalRecord({ ...record, snapshot: { ...next, localOnly: true } });
  setAccount({ ...next, localOnly: true });
}

export function clearSession(): void {
  if (account.value) endedAccountId = account.value.accountId;
  accessToken.value = null;
  expiresAt.value = 0;
  people.clear();
  activeUserId.value = null;
  setAccount(null);
  remember(null);
}

/**
 * Changes the signed-in person's password. The server signs every other
 * device out and keeps this one: it is told which session is this device's
 * (the cookie on the web, the stored token in the Android app) and answers
 * with an access token that is still good. Returns how many sessions ended.
 */
export async function changePassword(currentPassword: string, newPassword: string, code?: string): Promise<number> {
  // In the app the stored token comes from the secure store, which loads asynchronously.
  if (isNative()) await secretsReady();
  const refreshToken = isNative() ? getStoredRefreshToken() : null;
  const res = (await deviceFetch('/auth/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword, ...(code ? { code } : {}), ...(refreshToken ? { refreshToken } : {}) }),
  })) as { accessToken: string; sessionsEnded: number };
  accessToken.value = res.accessToken;
  expiresAt.value = expiryFromJwt(res.accessToken) || Date.now() + 60_000;
  return res.sessionsEnded;
}

/**
 * Ends the session on this device. The server revokes the refresh token and
 * clears its cookie; the local state is dropped regardless, so signing out
 * always works even with no connection - the token then dies of expiry.
 */
export async function signOut(): Promise<void> {
  await secretsReady();
  if (isLocalMode()) {
    // Nothing to tell a server; "Erase this phone" is what ends a phone-only shop.
    clearSession();
    return;
  }
  try {
    await fetch(`${apiBase}/auth/logout`, { method: 'POST', credentials: 'same-origin', ...nativeAuthInit() });
  } catch {
    // Offline: the cookie stays until it expires, which is the honest outcome.
  }
  storeRefreshToken(null);
  clearSession();
  await flushSecrets();
}

// ── The server ending the session ───────────────────────────────────────────
//
// Two different things look alike from here. "Refused": the refresh token is
// no good any more (expired, signed out elsewhere) - the session ends, the
// data stays, and signing in again carries on where it was. "Removed": an
// admin removed this device from the account, or the user is gone - the
// device's credentials and till grants are dead and go at once, and what
// happens to the data is up to device-wipe.ts (never the unsynced sales).

export type SessionEnd = 'refused' | 'removed';

/** The account whose session ended last, for whoever cleans up after it. */
let endedAccountId: string | null = null;
const endListeners = new Set<(reason: SessionEnd, accountId: string | null) => void>();

export function onSessionEnded(handler: (reason: SessionEnd, accountId: string | null) => void): () => void {
  endListeners.add(handler);
  return () => endListeners.delete(handler);
}

function sessionEnded(reason: SessionEnd, accountId: string | null): void {
  for (const listener of [...endListeners]) {
    try {
      listener(reason, accountId);
    } catch (err) {
      console.error('[zollify] session-end listener threw', err);
    }
  }
}

/** True when the server's answer says the device or the user was removed, not just that a token ran out. */
export function isRemovalAnswer(status: number, body: unknown): boolean {
  if (status !== 401 && status !== 403) return false;
  const said = typeof body === 'object' && body !== null ? (body as { removed?: unknown; error?: unknown; message?: unknown }) : {};
  if (said.removed === 'device' || said.removed === 'user') return true;
  const text = typeof said.error === 'string' ? said.error : typeof said.message === 'string' ? said.message : '';
  // The wording checkClaims() (server-core auth.ts) has always sent, so an older server is understood too.
  return /device was removed from the account|user no longer exists/i.test(text);
}

// ── API base ────────────────────────────────────────────────────────────────

let apiBase = '/api';

/**
 * In the Android shell the refresh token travels in the body instead of a
 * cookie: the header tells the server so, and the stored token rides along.
 */
export function nativeHeaders(): Record<string, string> {
  return isNative() ? { 'x-zollify-client': 'native' } : {};
}
function nativeAuthInit(): RequestInit {
  if (!isNative()) return {};
  const refreshToken = getStoredRefreshToken();
  return {
    headers: { ...nativeHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify(refreshToken ? { refreshToken } : {}),
  };
}

export function configureApiBase(base: string): void {
  apiBase = base.replace(/\/+$/, '');
}

/** The server's API address; '' on this phone only, where there is none. */
export function getApiBase(): string {
  return isLocalMode() ? '' : apiBase;
}

// ── Refresh ─────────────────────────────────────────────────────────────────

let refreshInFlight: Promise<boolean> | null = null;

/**
 * Exchanges the httpOnly refresh cookie for a new access token. Concurrent
 * callers share one request - otherwise a page that fires six requests on load
 * would rotate the refresh token six times and invalidate its own session.
 */
export async function refreshAccessToken(): Promise<boolean> {
  // On this phone only there is no session to renew, and nobody to ask.
  if (isLocalMode()) return false;
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      // The stored token comes from the secure store, which loads asynchronously.
      await secretsReady();
      // The store could not be read this run (a Keystore hiccup): a missing
      // token means "unknown", not "none". Asking without one would be refused
      // and sign the till out over something a restart fixes - stay as we are.
      if (isNative() && !getStoredRefreshToken() && secureStoreDegraded()) return false;
      const native = nativeAuthInit();
      // Every request waits on this one: it must not wait forever on a stalled connection.
      const answer = await withTimeout(REFRESH_TIMEOUT_MS, null, async (signal) => {
        const res = await fetch(`${apiBase}/auth/refresh`, {
          method: 'POST',
          credentials: 'same-origin',
          ...native,
          signal,
          headers: { accept: 'application/json', ...(native.headers as Record<string, string> | undefined) },
        });
        return { res, body: res.ok ? ((await res.json()) as LoginResult) : ((await res.json().catch(() => null)) as unknown) };
      });
      const { res } = answer;
      if (!res.ok) {
        // Only a refusal ends the session. A 5xx is the gateway restarting or
        // a proxy with nothing behind it - signing the booth out for that would
        // drop the till mid-shift over a hiccup that fixes itself.
        if (res.status === 401 || res.status === 403 || res.status === 400) {
          clearSession();
          // The token is dead either way; keeping it only re-sends it next start.
          storeRefreshToken(null);
          sessionEnded(isRemovalAnswer(res.status, answer.body) ? 'removed' : 'refused', endedAccountId);
        }
        return false;
      }
      const body = answer.body as LoginResult;
      applyLogin(body);
      // A rotated refresh token must be on the device before it is relied on:
      // the old one stops working seconds from now (server reuse grace).
      await flushSecrets();
      return true;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

function tokenIsFresh(): boolean {
  return accessToken.value !== null && Date.now() < expiresAt.value - REFRESH_SKEW_MS;
}

// ── Authenticated fetch ─────────────────────────────────────────────────────

/**
 * How long a request may take - answer and body - before it counts as failed.
 *
 * On mobile data a connection can stall without ever erroring: a cell
 * handover, a carrier dropping a connection it thinks is idle. The request
 * then waited forever, and since sync shares one run and every request
 * shares one token refresh, a single stalled request stopped all syncing
 * until the app was restarted - fine on Wi-Fi, "often fails" on data.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_TIMEOUT_MS = 20_000;

/** Options for a request to the server: `timeoutMs` overrides the default limit (0: none). */
export type ServerRequest = RequestInit & { timeoutMs?: number };

/** Thrown when the server did not answer in time; `timeout` tells it apart from a refusal. */
export interface TimeoutError extends Error {
  timeout: true;
}

function timeoutError(ms: number): TimeoutError {
  const err = new Error(`The server did not answer within ${Math.round(ms / 1000)} s - the connection may be weak.`) as TimeoutError;
  err.timeout = true;
  return err;
}

/**
 * Runs `run` with a signal that aborts after `ms`, or when the caller's own
 * signal does. Past the limit the call fails with a TimeoutError whatever
 * `run` is still waiting on - the abort tells fetch to let go, and the race
 * makes sure nothing waits on it anyway.
 */
export async function withTimeout<T>(ms: number, outer: AbortSignal | null | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const onAbort = (): void => ctl.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) ctl.abort(outer.reason);
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    if (ms > 0) {
      timer = setTimeout(() => {
        ctl.abort();
        reject(timeoutError(ms));
      }, ms);
    }
  });
  const work = run(ctl.signal);
  // Once the limit has answered, a late failure of the abandoned request is nobody's business.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

function httpError(status: number, body: unknown, message: string): HttpError {
  const err = new Error(message) as HttpError;
  err.status = status;
  err.body = body;
  return err;
}

async function parseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return res.json();
  return res.text();
}

/** Every way to the server starts here: on this phone only it fails at once, before any network call. */
function failIfLocal(): void {
  if (isLocalMode() || isLocalId(account.value?.accountId)) throw new LocalModeError();
}

/**
 * Same-origin authenticated request. `credentials: 'same-origin'` keeps the
 * refresh cookie from ever being attached to a cross-origin request, and the
 * caller cannot override it.
 */
export async function authFetch(path: string, init: ServerRequest = {}): Promise<unknown> {
  return authFetchAs(activeUserId.value, path, init);
}

/**
 * As the device session's own user, whoever is using the app - for what only
 * the device may do: unlocking people, renewing their tokens.
 */
export function deviceFetch(path: string, init: ServerRequest = {}): Promise<unknown> {
  return authFetchAs(null, path, init);
}

/**
 * Renews an unlocked person's token with the device's grant for them. False
 * when it cannot be: their unlock ran out, or they were taken off the device.
 */
async function renewPerson(userId: string): Promise<boolean> {
  const p = people.get(userId);
  if (!p) return false;
  if (!p.token) return true; // unlocked offline: nothing to renew
  try {
    const { deviceId } = await import('./core/device');
    const res = (await deviceFetch('/auth/unlock/renew', { method: 'POST', body: JSON.stringify({ deviceId: await deviceId(), userId, grant: p.grant }) })) as {
      accessToken: string;
      user: TokenResponse['user'];
    };
    people.set(userId, personFrom(res, p.grant));
    if (activeUserId.value === userId) notifyAccount();
    return true;
  } catch (err) {
    const status = (err as HttpError).status;
    // 403: their unlock ran out; 404: they were taken off the device.
    if (status === 403 || status === 404) {
      const wasActive = activeUserId.value === userId;
      people.delete(userId);
      onPersonLost(userId, wasActive);
    }
    return false;
  }
}

/** A request as one person on the device - null for the device session's user. */
export async function authFetchAs(userId: string | null, path: string, options: ServerRequest = {}): Promise<unknown> {
  // Before anything else: on this phone only, nothing may leave the device.
  failIfLocal();
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...init } = options;
  const person = (): PersonSession | null => (userId ? (people.get(userId) ?? null) : null);
  if (userId && !person()) throw httpError(401, null, 'Locked - enter the PIN again.');
  // Unlocked offline: requests go as the device, which never outranks them (see till-lock.ts).
  if (userId && !person()!.token) return authFetchAs(null, path, options);
  if (userId) {
    if (Date.now() >= person()!.expiresAt - REFRESH_SKEW_MS) await renewPerson(userId);
  } else if (!tokenIsFresh() && account.value !== null) await refreshAccessToken();

  const send = async (signal: AbortSignal): Promise<Response> => {
    const headers = new Headers(init.headers ?? {});
    headers.set('accept', 'application/json');
    for (const [k, v] of Object.entries(nativeHeaders())) headers.set(k, v);
    const token = userId ? person()?.token : accessToken.value;
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    return fetch(`${apiBase}${path}`, { ...init, headers, credentials: 'same-origin', signal });
  };

  if (userId && !person()) throw httpError(401, null, 'Locked - enter the PIN again.');
  // The limit covers the answer and its body; a retry after a refresh gets a limit of its own.
  const exchange = (): Promise<{ res: Response; body: unknown }> =>
    withTimeout(timeoutMs, init.signal, async (signal) => {
      const res = await send(signal);
      return { res, body: res.status === 401 ? null : await parseBody(res) };
    });
  let { res, body } = await exchange();

  // One retry after a refresh: covers a token that expired between the freshness
  // check and the request actually landing.
  if (res.status === 401 && (userId ? await renewPerson(userId) : await refreshAccessToken())) {
    ({ res, body } = await exchange());
  }
  if (res.status === 401 && body === null) body = await parseBody(res).catch(() => null);
  // Device-session requests only: a colleague's token on a shared till being
  // refused is about them, not about this device (see till-lock.ts).
  if (!userId && isRemovalAnswer(res.status, body)) {
    const who = account.value?.accountId ?? endedAccountId;
    if (account.value) clearSession();
    storeRefreshToken(null);
    sessionEnded('removed', who);
  }

  if (!res.ok) {
    const said = typeof body === 'object' && body !== null ? (body as { message?: unknown; error?: unknown }) : {};
    const message =
      typeof said.message === 'string' ? said.message : typeof said.error === 'string' ? said.error : `Request failed with ${res.status}`;
    throw httpError(res.status, body, message);
  }
  return body;
}

/**
 * An authenticated request whose answer is a file, handed back unread so it
 * can be saved as it arrives. No time limit: a download takes as long as it
 * takes. A refusal is thrown like `authFetch` throws it, with the server's
 * words and its body.
 */
export async function authDownload(path: string): Promise<Response> {
  failIfLocal();
  const userId = activeUserId.value;
  const personToken = (): string | null | undefined => (userId ? people.get(userId)?.token : null);
  if (userId && personToken()) {
    if (Date.now() >= people.get(userId)!.expiresAt - REFRESH_SKEW_MS) await renewPerson(userId);
  } else if (!tokenIsFresh() && account.value !== null) await refreshAccessToken();

  const send = (): Promise<Response> => {
    const headers = new Headers(nativeHeaders());
    const token = personToken() ?? accessToken.value;
    if (token) headers.set('authorization', `Bearer ${token}`);
    return fetch(`${apiBase}${path}`, { headers, credentials: 'same-origin' });
  };
  let res = await send();
  if (res.status === 401 && (userId && personToken() ? await renewPerson(userId) : await refreshAccessToken())) res = await send();
  if (res.ok) return res;
  const body = await parseBody(res).catch(() => null);
  const said = typeof body === 'object' && body !== null ? (body as { message?: unknown; error?: unknown }) : {};
  throw httpError(res.status, body, typeof said.message === 'string' ? said.message : typeof said.error === 'string' ? said.error : `Request failed with ${res.status}`);
}

/**
 * Makes this account a test account (sandbox) or a real one again. Admins
 * only; refused while it is linked with an account on the other side.
 */
export async function setSandbox(on: boolean): Promise<void> {
  const res = (await authFetch('/account/sandbox', { method: 'POST', body: JSON.stringify({ on }) })) as { user: TokenResponse['user'] };
  applyUser(res.user);
}

/** Saves account-wide profile changes and adopts the server's view of the account. */
export async function updateProfile(update: ProfileUpdate): Promise<void> {
  if (isLocalMode()) {
    const current = account.value;
    if (!current) throw new Error('Not signed in.');
    // The same rules the server applies (server-core routes/account.ts), here on the phone.
    const { localProfileUpdate } = await import('./local-account');
    applyLocalSnapshot(await localProfileUpdate(current, update));
    return;
  }
  const res = (await authFetch('/account/profile', {
    method: 'PUT',
    body: JSON.stringify(update),
  })) as { user: TokenResponse['user'] };
  applyUser(res.user);
}
