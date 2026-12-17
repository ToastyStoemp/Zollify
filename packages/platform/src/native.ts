/**
 * The Android shell.
 *
 * Zollify is a web app first. Wrapped in Capacitor it runs from local assets
 * at http://localhost, which changes three things and nothing else:
 *   - the API lives on a server the user names once (the web app is same-origin);
 *   - the refresh token comes back in the body and is kept on the device,
 *     because a cross-origin cookie would never be sent;
 *   - "download" means the Android save/share sheet, via the FileShare plugin.
 */

import { getSecret, setSecret } from './secure-store';
import { isLocalMode } from './local-mode';

interface CapacitorGlobal {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    isPluginAvailable?: (name: string) => boolean;
    Plugins?: Record<string, unknown>;
  };
}

const cap = (): CapacitorGlobal['Capacitor'] | undefined => (globalThis as CapacitorGlobal).Capacitor;

export function isNative(): boolean {
  return cap()?.isNativePlatform?.() === true;
}

function nativePlugin(name: string): Record<string, (...a: unknown[]) => Promise<unknown>> | null {
  const c = cap();
  if (!c || c.isNativePlatform?.() !== true) return null;
  if (typeof c.isPluginAvailable === 'function' && !c.isPluginAvailable(name)) return null;
  return (c.Plugins?.[name] as Record<string, (...a: unknown[]) => Promise<unknown>> | undefined) ?? null;
}

// ── Server address ──────────────────────────────────────────────────────────

const SERVER_KEY = 'zollify.serverUrl';

/** The server this device talks to; '' until the user has entered one, and always on this phone only. */
export function getServerUrl(): string {
  if (isLocalMode()) return '';
  try {
    return localStorage.getItem(SERVER_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setServerUrl(url: string): void {
  const clean = url.trim().replace(/\/+$/, '');
  try {
    if (clean) localStorage.setItem(SERVER_KEY, clean);
    else localStorage.removeItem(SERVER_KEY);
  } catch {
    /* no storage */
  }
}

// ── Refresh token on the device ─────────────────────────────────────────────
// Kept by secure-store.ts: Keystore-encrypted in an app from 6.0, localStorage
// on the web (where it is never set - the web uses an httpOnly cookie) and in
// an older APK. Reads are synchronous from the store's in-memory copy; callers
// that need the stored token await secretsReady() first (see session.ts).

const REFRESH_KEY = 'zollify.refreshToken';

export function getStoredRefreshToken(): string | null {
  return getSecret(REFRESH_KEY);
}

export function storeRefreshToken(token: string | null): void {
  setSecret(REFRESH_KEY, token || null);
}

// ── Files ───────────────────────────────────────────────────────────────────

const MAX_NAME = 100;

/**
 * A plain file name for the device: no folders, only letters, digits, space
 * and . _ - ( ), no leading dot, at most 100 characters with the extension
 * kept. The FileShare plugin applies the same rule (FileSharePlugin.kt
 * safeFileName) and checks the path again, since any module can call it; this
 * copy keeps the name the person sees the same as the one written.
 */
export function safeFileName(name: string): string {
  const base = name.split('/').pop()!.split('\\').pop()!;
  let clean = base.replace(/[^\p{L}\p{N}._() -]/gu, '_').replace(/^[. ]+/, '').replace(/[ .]+$/, '');
  while (clean.includes('..')) clean = clean.replace(/\.\./g, '.');
  if (!clean) clean = 'file';
  if (clean.length > MAX_NAME) {
    const dot = clean.lastIndexOf('.');
    const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : '';
    clean = clean.slice(0, MAX_NAME - ext.length) + ext;
  }
  return clean;
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Base64 per write: whole multiples of 3 bytes, so each piece decodes on its own. */
const SAVE_CHUNK = 3 * 256 * 1024;

/** Hands the user a file: a download on the web, the Android save dialog in the app. */
export async function saveFile(name: string, content: string | Blob, mimeType: string): Promise<void> {
  const share = nativePlugin('FileShare');
  const filename = share ? safeFileName(name) : name;
  // A large file (a backup with every photo) goes to the device in pieces: as
  // one base64 string it can take more memory than the app has.
  if (share?.beginSave && typeof content !== 'string' && content.size > SAVE_CHUNK) {
    let opened: { opened?: boolean } | null = null;
    try {
      opened = (await share.beginSave({ filename, mimeType })) as { opened?: boolean };
    } catch {
      opened = null; // an app without chunked saving: the one-piece save below
    }
    if (opened) {
      if (!opened.opened) return; // cancelled in the save dialog
      try {
        for (let at = 0; at < content.size; at += SAVE_CHUNK) await share.writeChunk!({ data: await toBase64(content.slice(at, at + SAVE_CHUNK)) });
        await share.endSave!();
      } catch (err) {
        await share.abortSave?.().catch(() => undefined);
        throw err;
      }
      return;
    }
  }
  if (share?.saveToDevice) {
    const body = typeof content === 'string' ? { filename, content, mimeType } : { filename, content: await toBase64(content), mimeType, encoding: 'base64' };
    await share.saveToDevice(body);
    return;
  }
  const blob = typeof content === 'string' ? new Blob([content], { type: mimeType }) : content;
  if (isNative() && (await webShare(filename, blob, mimeType))) return;
  downloadBlob(filename, blob);
}

/**
 * The browser's own share dialog with the file attached; false where there is
 * none. In the app without the FileShare plugin (the iOS shell) this is the
 * way out for a file: WKWebView ignores <a download> and cannot open a blob
 * URL in a new tab, but its share sheet offers Save to Files, Mail and Print.
 */
async function webShare(name: string, blob: Blob, mimeType: string): Promise<boolean> {
  const data = { files: [new File([blob], name, { type: mimeType })], title: name };
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function' || !navigator.canShare?.(data)) return false;
  try {
    await navigator.share(data);
  } catch (err) {
    // Closing the dialog is not a failure.
    if (!(err instanceof DOMException && err.name === 'AbortError')) throw err;
  }
  return true;
}

/** Somewhere a file is written to piece by piece, as it arrives. */
export interface FileSink {
  write(bytes: Uint8Array): Promise<void>;
  /** The file is complete: keep it. */
  close(): Promise<void>;
  /** Something failed: leave no half file behind. */
  abort(): Promise<void>;
}

/** In the app: pieces go straight to the file the user picked, so the whole never sits in the WebView's memory. */
function deviceSink(share: NonNullable<ReturnType<typeof nativePlugin>>): FileSink {
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  // One bridge call per SAVE_CHUNK, not per network packet.
  const flush = async (): Promise<void> => {
    if (!heldBytes) return;
    const blob = new Blob(held as BlobPart[]);
    held = [];
    heldBytes = 0;
    for (let at = 0; at < blob.size; at += SAVE_CHUNK) await share.writeChunk!({ data: await toBase64(blob.slice(at, at + SAVE_CHUNK)) });
  };
  return {
    write: async (bytes) => {
      held.push(bytes);
      heldBytes += bytes.length;
      if (heldBytes >= SAVE_CHUNK) await flush();
    },
    close: async () => {
      await flush();
      await share.endSave!();
    },
    abort: async () => void (await share.abortSave?.().catch(() => undefined)),
  };
}

/** In a browser, and in an app without chunked saving: the pieces are gathered and handed over as one file. */
function gatheringSink(filename: string, mimeType: string): FileSink {
  const parts: Uint8Array[] = [];
  return {
    write: async (bytes) => void parts.push(bytes),
    close: () => saveFile(filename, new Blob(parts as BlobPart[], { type: mimeType }), mimeType),
    abort: async () => void parts.splice(0),
  };
}

/**
 * Opens a file to save a download into while it arrives. In the app the save
 * dialog comes first; null means the user cancelled it.
 */
export async function openFileSink(filename: string, mimeType: string): Promise<FileSink | null> {
  const share = nativePlugin('FileShare');
  if (!share?.beginSave || !share.writeChunk || !share.endSave) return gatheringSink(filename, mimeType);
  let opened: { opened?: boolean };
  try {
    // A plain, safe name, like everything else handed to the FileShare plugin.
    opened = (await share.beginSave({ filename: safeFileName(filename), mimeType })) as { opened?: boolean };
  } catch {
    return gatheringSink(filename, mimeType); // an app without chunked saving
  }
  return opened.opened ? deviceSink(share) : null;
}

/**
 * Opens a document for reading or printing: a new tab on the web, the
 * device's own viewer in the app. Returns false when the web tab was blocked
 * so the caller can show the content inline instead.
 */
export async function openDocument(name: string, content: string, mimeType = 'text/html;charset=utf-8'): Promise<boolean> {
  const share = nativePlugin('FileShare');
  const filename = safeFileName(name);
  if (share?.openFile) {
    // Android picks a viewer by the bare type; a charset parameter matches
    // nothing but a plain-text editor, which shows the markup as text.
    const type = mimeType.split(';')[0]!.trim();
    try {
      await share.openFile({ filename, content, mimeType: type });
    } catch {
      await share.shareFile?.({ filename, content, mimeType: type });
    }
    return true;
  }
  if (isNative() && (await webShare(filename, new Blob([content], { type: mimeType }), mimeType))) return true;
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const win = window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return Boolean(win);
}

/**
 * Opens a binary file (a PDF ticket, a photo) in the device's own viewer: a
 * new tab on the web, the Android viewer in the app. Falls back to saving it
 * when nothing can show it, and returns false only if a web tab was blocked.
 */
export async function openFileBlob(name: string, blob: Blob, mimeType: string): Promise<boolean> {
  const share = nativePlugin('FileShare');
  const filename = safeFileName(name);
  if (share?.openFile) {
    const body = { filename, content: await toBase64(blob), mimeType, encoding: 'base64' };
    try {
      await share.openFile(body);
    } catch {
      await share.shareFile?.(body);
    }
    return true;
  }
  if (isNative() && (await webShare(filename, blob, mimeType))) return true;
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return Boolean(win);
}

/**
 * Hands a file to another app - mail, a messenger, a drive: the Android share
 * sheet in the app, the browser's own share dialog where it has one. False
 * when there is neither (a desk browser), so the caller saves it instead.
 */
export async function shareFile(name: string, blob: Blob, mimeType: string): Promise<boolean> {
  const share = nativePlugin('FileShare');
  if (share?.shareFile) {
    await share.shareFile({ filename: safeFileName(name), content: await toBase64(blob), mimeType, encoding: 'base64' });
    return true;
  }
  return webShare(name, blob, mimeType);
}

/**
 * Deletes the files handed to other apps (receipts, exports, tickets) from the
 * app's cache. An APK before 6.0 has no such call: its files stay in the
 * cache until Android clears it, as before.
 */
export async function clearSharedFiles(): Promise<void> {
  const share = nativePlugin('FileShare');
  if (!share?.clearShared) return;
  try {
    await share.clearShared();
  } catch {
    /* best effort: the cache is Android's to clear in the end */
  }
}

/**
 * Puts text on the clipboard. The clipboard API where the WebView allows it,
 * else the old select-and-copy; false when neither did.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* blocked or missing: the fallback below */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
