import type { TokenResponse } from '@zollify/shared';
import { isNative } from '../native';
import { normaliseServerUrl } from '../server-url';
import { flushSecrets, getSecret, secretsReady, setSecret } from '../secure-store';
import { isLocalId } from '../local-mode';
import { withTimeout, type LoginResult } from '../session';

/**
 * The sync account a phone-only shop is moving to, signed in on the side.
 *
 * The app's own session (session.ts) stays exactly as it is - local, with no
 * token and nowhere to send anything - until the very last step of the move.
 * This one is held apart: its access token in memory only, its refresh token
 * in the secure store (Keystore-encrypted in the app) under its own key, so a
 * move resumes after the app was killed without asking for the password
 * again. It only ever talks to the one server chosen for the move, over
 * HTTPS (a local http server only after the person said yes to it, as on the
 * sign-in screen), and only to what the move needs.
 *
 * On the web the refresh token is the server's httpOnly cookie, as for any
 * sign-in there, and the server is the site the app came from.
 */

/** Device-local and wiped with the phone-only shop (local-tools.ts wipes `zollify.local.`). */
export const MOVE_REFRESH_KEY = 'zollify.local.move.refresh';

export type AuthUser = TokenResponse['user'];

export interface MoveServer {
  /** The server's address as typed and checked; '' on the web, where it is this site. */
  url: string;
  /** Where its API answers. */
  api: string;
}

/** The server a move goes to. On the web it is always this site; in the app it is typed, and checked like the sign-in screen's. */
export function moveServer(input: string, opts: { insecureOk?: boolean } = {}): MoveServer | { error: string; insecure?: string } {
  if (!isNative()) return { url: '', api: '/api' };
  const address = normaliseServerUrl(input);
  if (!address.ok) return { error: address.error };
  if (!address.encrypted && !opts.insecureOk) {
    return { error: 'This address is not encrypted. Only a server in your own network may be used like that, and only if you accept it.', insecure: address.url };
  }
  return { url: address.url, api: `${address.url}/api` };
}

export class MoveHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = 'MoveHttpError';
  }
}

const REQUEST_MS = 30_000;

/** JSON in and out; a request without a body (a DELETE) says no content type, which a server would read as an empty JSON body and refuse. */
function headers(extra: Record<string, string> = {}, body = true): Record<string, string> {
  return { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(isNative() ? { 'x-zollify-client': 'native' } : {}), ...extra };
}

async function readBody(res: Response): Promise<unknown> {
  const type = res.headers.get('content-type') ?? '';
  return type.includes('application/json') ? res.json().catch(() => null) : res.text().catch(() => null);
}

const errorOf = (body: unknown, fallback: string): string => {
  const b = body as { error?: unknown; message?: unknown } | null;
  return typeof b?.message === 'string' ? b.message : typeof b?.error === 'string' ? b.error : fallback;
};

/** A plain request to the move's server, without a session. */
async function plain(server: MoveServer, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ res: Response; body: unknown }> {
  const { timeoutMs = REQUEST_MS, ...rest } = init;
  return withTimeout(timeoutMs, rest.signal, async (signal) => {
    const res = await fetch(`${server.api}${path}`, { credentials: 'same-origin', ...rest, signal, headers: headers(rest.headers as Record<string, string> | undefined, rest.body != null) });
    return { res, body: await readBody(res) };
  });
}

/** The session of the move. */
export class MoveSession {
  private accessToken: string | null = null;
  private expiresAt = 0;
  private refreshing: Promise<boolean> | null = null;

  constructor(
    readonly server: MoveServer,
    public user: AuthUser,
    /** Where its refresh token is kept: the move's, or a cancelled move's clean-up (cleanup.ts). */
    readonly refreshKey: string = MOVE_REFRESH_KEY,
  ) {}

  /** What the app's own session takes on at the switch (session.ts finishMoveToServer). */
  async loginResult(): Promise<LoginResult> {
    if (!this.fresh()) await this.refresh();
    if (!this.accessToken) throw new MoveHttpError(401, 'The sign-in to the sync account ran out. Sign in again to finish the move.');
    await secretsReady();
    const refreshToken = getSecret(this.refreshKey) ?? undefined;
    return { accessToken: this.accessToken, user: this.user, ...(refreshToken ? { refreshToken } : {}) } as LoginResult;
  }

  adopt(result: LoginResult): void {
    if (isLocalId(result.user.accountId) || isLocalId(result.user.id)) throw new Error('The server answered with an id this app keeps for phone-only shops. Refused.');
    this.accessToken = result.accessToken;
    this.expiresAt = expiryOf(result.accessToken);
    this.user = result.user;
    // In the app the refresh token comes in the body; on the web it is the server's cookie.
    if (result.refreshToken) setSecret(this.refreshKey, result.refreshToken);
  }

  private fresh(): boolean {
    return !!this.accessToken && Date.now() < this.expiresAt - 30_000;
  }

  /** Renews the access token with the kept refresh token (or the cookie). False when the server refuses it. */
  async refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        await secretsReady();
        const token = getSecret(this.refreshKey);
        if (isNative() && !token) return false;
        const { res, body } = await plain(this.server, '/auth/refresh', { method: 'POST', body: JSON.stringify(token ? { refreshToken: token } : {}) });
        if (!res.ok) {
          if (res.status === 400 || res.status === 401 || res.status === 403) {
            this.accessToken = null;
            setSecret(this.refreshKey, null);
            await flushSecrets();
          }
          return false;
        }
        this.adopt(body as LoginResult);
        // A rotated token must be on the phone before it is relied on.
        await flushSecrets();
        return true;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** An authenticated request to the move's server: JSON in, JSON out, a plain error when refused. */
  async call<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    if (!this.fresh()) await this.refresh();
    const send = () => plain(this.server, path, { ...init, headers: { ...(this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}) } });
    let { res, body } = await send();
    if (res.status === 401 && (await this.refresh())) ({ res, body } = await send());
    if (!res.ok) throw new MoveHttpError(res.status, errorOf(body, res.status === 401 ? 'The sign-in to the sync account ran out. Sign in again.' : `The server refused (${res.status}).`), body);
    return body as T;
  }

  /** Resumes a move after the app was restarted: from the kept refresh token. Null when it no longer works. */
  static async resume(server: MoveServer, user: AuthUser, refreshKey: string = MOVE_REFRESH_KEY): Promise<MoveSession | null> {
    const session = new MoveSession(server, user, refreshKey);
    return (await session.refresh()) ? session : null;
  }
}

function expiryOf(token: string): number {
  try {
    const payload = token.split('.')[1] ?? '';
    const exp = (JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number }).exp;
    return typeof exp === 'number' ? exp * 1000 : Date.now() + 60_000;
  } catch {
    return Date.now() + 60_000;
  }
}

export type SignInAnswer = { ok: true; session: MoveSession } | { ok: false; needs2fa?: boolean; error: string };

const unreachable = 'Could not reach the server. Check the address and your connection, and try again.';

/** Signs in to an existing account for the move. Never touches the app's own session. */
export async function signInForMove(
  server: MoveServer,
  input: { email: string; password: string; code?: string; deviceId: string; deviceName?: string },
  refreshKey: string = MOVE_REFRESH_KEY,
): Promise<SignInAnswer> {
  let answer: { res: Response; body: unknown };
  try {
    answer = await plain(server, '/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: input.email, password: input.password, deviceId: input.deviceId, deviceName: input.deviceName || undefined, flavor: isNative() ? 'full' : 'web', code: input.code?.trim() || undefined }),
    });
  } catch {
    return { ok: false, error: unreachable };
  }
  const { res, body } = answer;
  const b = body as { error?: string; needs2fa?: boolean } | null;
  if (res.status === 401 && b?.needs2fa) return { ok: false, needs2fa: true, error: input.code ? (b.error ?? 'That code was not accepted.') : 'This account also asks for its authenticator code.' };
  if (!res.ok) return { ok: false, error: res.status === 401 ? 'That email and password combination was not recognised.' : errorOf(body, unreachable) };
  const session = new MoveSession(server, (body as LoginResult).user, refreshKey);
  session.adopt(body as LoginResult);
  await flushSecrets();
  return { ok: true, session };
}

/**
 * Creates the account to move into and signs in to it. Account creation is
 * gated by the server's proof-of-work challenge; `solve` is the app's solver.
 */
export async function registerForMove(
  server: MoveServer,
  input: { email: string; password: string; accountName: string; inviteCode?: string },
  solve: (nonce: string, difficulty: number) => string,
): Promise<SignInAnswer> {
  let answer: { res: Response; body: unknown };
  try {
    const challenge = (await plain(server, '/captcha/challenge')).body as { token?: string; nonce?: string; difficulty?: number } | null;
    const captcha = challenge?.token && challenge.nonce ? { captchaToken: challenge.token, captchaSolution: solve(challenge.nonce, challenge.difficulty ?? 0) } : {};
    answer = await plain(server, '/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: input.email, password: input.password, accountName: input.accountName.trim() || undefined, inviteCode: input.inviteCode?.trim() || undefined, ...captcha }),
    });
  } catch {
    return { ok: false, error: unreachable };
  }
  const { res, body } = answer;
  if (!res.ok) return { ok: false, error: errorOf(body, 'Could not create the account.') };
  const session = new MoveSession(server, (body as LoginResult).user);
  session.adopt(body as LoginResult);
  await flushSecrets();
  return { ok: true, session };
}
