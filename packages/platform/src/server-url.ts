import { getServerUrl, isNative, setServerUrl } from './native';
import { logDiagnostic } from './core/diagnostics';

/**
 * The server address typed on the Android sign-in screen.
 *
 * Everything the app says to its server - passwords, the refresh token, every
 * sale and customer - goes over this connection, so it is HTTPS. Plain http is
 * accepted only for an address on the local network (a self-hosted server
 * in the back office, a developer's laptop), and only once the person has
 * said, in so many words, that they accept a connection that is not
 * encrypted. A public address over http is refused: anyone on the venue's
 * Wi-Fi could read it.
 *
 * From 6.0 the release APK itself refuses cleartext (network_security_config
 * .xml), so on it even a local http address cannot work - the sign-in screen
 * says so rather than failing as "could not reach the server".
 */

export type ServerAddress =
  | { ok: true; url: string; encrypted: boolean }
  | { ok: false; error: string };

/** localhost, loopback, the emulator's host, RFC 1918 and link-local ranges, .local names, IPv6 local ranges. */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h);
}

/**
 * Turns what was typed into a server address: https:// when no scheme was
 * given, no trailing slash. http:// only for a local address, and then
 * marked `encrypted: false` so the caller asks before using it.
 */
export function normaliseServerUrl(input: string): ServerAddress {
  let text = input.trim().replace(/\/+$/, '');
  if (!text) return { ok: false, error: 'Enter the server address, like https://zollify.example.com' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'Enter the server address, like https://zollify.example.com' };
  }
  if (url.username || url.password || url.search || url.hash) return { ok: false, error: 'Enter just the server address, like https://zollify.example.com' };
  const clean = `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');
  if (url.protocol === 'https:') return { ok: true, url: clean, encrypted: true };
  if (url.protocol !== 'http:') return { ok: false, error: 'The server address starts with https://' };
  if (!isLocalHost(url.hostname)) {
    return { ok: false, error: `${url.host} is on the internet, so the connection has to be encrypted - use https://${url.host}${url.pathname.replace(/\/+$/, '')}` };
  }
  return { ok: true, url: clean, encrypted: false };
}

interface UpdaterInfo {
  getCurrentVersion(): Promise<{ cleartext?: boolean }>;
}

/**
 * Whether this APK lets the WebView use plain http at all. An APK from
 * before 6.0 did (it reports nothing, hence the default); a 6.0 release
 * build does not; a debug build does, for development.
 */
export async function cleartextPermitted(): Promise<boolean> {
  if (!isNative()) return true;
  const cap = (globalThis as { Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (typeof cap?.isPluginAvailable === 'function' && !cap.isPluginAvailable('Updater')) return true;
  const updater = cap?.Plugins?.Updater as UpdaterInfo | undefined;
  try {
    const info = await updater?.getCurrentVersion();
    return info?.cleartext !== false;
  } catch {
    return true;
  }
}

function storedHttpHost(): string | null {
  if (!isNative()) return null;
  const stored = getServerUrl();
  if (!stored.startsWith('http://')) return null;
  try {
    return new URL(stored).hostname;
  } catch {
    return null;
  }
}

/**
 * Brings the stored address up to the rule above, before anything talks to
 * it: an http address of a public server becomes https. Every server the app
 * is meant for serves https (ZOLLIFY_REQUIRE_HTTPS is on by default), and the
 * 6.0 APK could not reach it over http anyway. A local address is left alone.
 */
export function upgradeStoredServerUrl(): void {
  const host = storedHttpHost();
  if (host === null || isLocalHost(host)) return;
  setServerUrl(`https://${getServerUrl().slice('http://'.length)}`);
  logDiagnostic(`server address upgraded to https (${host})`);
}

/** A sentence for the seller when the stored address is local http and this APK refuses cleartext; null otherwise. */
export async function storedServerUrlWarning(): Promise<string | null> {
  const host = storedHttpHost();
  if (host === null || !isLocalHost(host) || (await cleartextPermitted())) return null;
  logDiagnostic(`server address is unencrypted http on ${host}; this APK allows https only`);
  return `This app connects to its server only over an encrypted connection (https), and ${host} is set up without one - nothing reaches the server until it is. Sales stay on this device meanwhile.`;
}
