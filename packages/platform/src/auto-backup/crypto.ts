/**
 * Password-locked backup files.
 *
 * Optional, off by default. A backup holds every customer's name and every
 * sale; a folder on an SD card or in a cloud app is easier to lose than the
 * phone. With a password set, an automatic backup is written so that only
 * that password opens it.
 *
 * Choices, and why:
 *   - AES-256-GCM through WebCrypto (crypto.subtle, in every WebView this app
 *     supports, 89 included): authenticated, so a changed or cut-off file is
 *     refused rather than restored wrong.
 *   - The key comes from the password with PBKDF2-SHA-256 at 600 000
 *     iterations (OWASP's figure for that hash) and a random 16-byte salt.
 *     Argon2 or scrypt would be stronger against guessing, but WebCrypto has
 *     neither and a hand-written one in JavaScript would be slow and new code
 *     to trust. A long password matters more than the function.
 *   - The file is encrypted in 1 MiB pieces, each sealed on its own, so a
 *     backup with hundreds of photos never needs a second copy of itself in
 *     memory at once. The piece's number and whether it is the last are
 *     sealed in with it: pieces cannot be reordered, dropped or cut off
 *     without the restore noticing.
 *   - The password itself is kept nowhere. Automatic backups need to lock
 *     files without asking, so the derived key is kept on this device as a
 *     WebCrypto key that cannot be exported (in the app's own database,
 *     which Android never backs up). It opens nothing on its own outside
 *     this app on this device - and this device already holds the data
 *     itself. A restore, here or on another device, asks for the password.
 *   - A forgotten password cannot be recovered: there is no copy and no back
 *     door. The settings screen says so before one is set.
 */

const MAGIC = 'ZFYENC01';
const TRAILER = 'ZFYEND01';
export const KDF_ITERATIONS = 600_000;
const CHUNK = 1024 * 1024;
const TAG = 16;

export class WrongPasswordError extends Error {
  constructor() {
    super('That password does not open this backup.');
  }
}
export class DamagedBackupError extends Error {
  constructor(detail = '') {
    super(`This backup file is damaged or incomplete${detail ? ` (${detail})` : ''}.`);
  }
}

interface Header {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  nonce: string;
  chunk: number;
}

/** What a stored backup key needs beside the key: the salt and iterations it was made with. */
export interface BackupKey {
  key: CryptoKey;
  salt: string;
  iterations: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('This browser cannot encrypt files (no WebCrypto).');
  return s;
};

const toB64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fromB64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const randomBytes = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** Whether a file starts like a password-locked backup. */
export function isEncryptedBackup(head: Uint8Array): boolean {
  if (head.length < MAGIC.length) return false;
  return dec.decode(head.subarray(0, MAGIC.length)) === MAGIC;
}

/** Whether the last bytes of a file are those of a complete locked backup (the write was not cut off). */
export function hasEncryptedTrailer(tail: Uint8Array): boolean {
  return tail.length >= TRAILER.length && dec.decode(tail.subarray(tail.length - TRAILER.length)) === TRAILER;
}

/** Makes a key from a password. Slow on purpose (about a second on a phone). */
export async function deriveBackupKey(password: string, salt?: string, iterations = KDF_ITERATIONS): Promise<BackupKey> {
  if (!password) throw new Error('A password is needed.');
  const saltB64 = salt ?? toB64(randomBytes(16));
  const base = await subtle().importKey('raw', enc.encode(password) as BufferSource, 'PBKDF2', false, ['deriveKey']);
  const key = await subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64) as BufferSource, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { key, salt: saltB64, iterations };
}

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const ivFor = (nonce: Uint8Array, index: number): Uint8Array => concat(nonce, u32(index));
const aadFor = (header: Uint8Array, index: number, final: boolean): Uint8Array => concat(header, u32(index), new Uint8Array([final ? 1 : 0]));

/**
 * Locks a file with the key. Reads and seals one piece at a time; `signal`
 * stops it between pieces and `yieldBetween` gives the page a turn.
 */
export async function encryptBlob(blob: Blob, k: BackupKey, opts: { signal?: AbortSignal; yieldBetween?: () => Promise<void> } = {}): Promise<Blob> {
  const nonce = randomBytes(8);
  const header: Header = { v: 1, kdf: 'PBKDF2-SHA256', iterations: k.iterations, salt: k.salt, nonce: toB64(nonce), chunk: CHUNK };
  const headerBytes = enc.encode(JSON.stringify(header));
  const parts: BlobPart[] = [enc.encode(MAGIC) as BlobPart, u32(headerBytes.length) as BlobPart, headerBytes as BlobPart];
  const count = Math.max(1, Math.ceil(blob.size / CHUNK));
  for (let i = 0; i < count; i++) {
    if (opts.signal?.aborted) throw new DOMException('The backup was cancelled.', 'AbortError');
    const plain = new Uint8Array(await blob.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
    const sealed = new Uint8Array(
      await subtle().encrypt({ name: 'AES-GCM', iv: ivFor(nonce, i) as BufferSource, additionalData: aadFor(headerBytes, i, i === count - 1) as BufferSource, tagLength: TAG * 8 }, k.key, plain as BufferSource),
    );
    parts.push(u32(sealed.length) as BlobPart, sealed as BlobPart);
    if (opts.yieldBetween) await opts.yieldBetween();
  }
  parts.push(enc.encode(TRAILER) as BlobPart);
  return new Blob(parts, { type: 'application/octet-stream' });
}

async function readHeader(blob: Blob): Promise<{ header: Header; headerBytes: Uint8Array; at: number }> {
  const head = new Uint8Array(await blob.slice(0, MAGIC.length + 4).arrayBuffer());
  if (!isEncryptedBackup(head)) throw new DamagedBackupError('not a locked backup');
  const length = new DataView(head.buffer, head.byteOffset).getUint32(MAGIC.length);
  if (length > 4096) throw new DamagedBackupError('header');
  const at = MAGIC.length + 4;
  const headerBytes = new Uint8Array(await blob.slice(at, at + length).arrayBuffer());
  let header: Header;
  try {
    header = JSON.parse(dec.decode(headerBytes)) as Header;
  } catch {
    throw new DamagedBackupError('header');
  }
  if (header.v !== 1 || header.kdf !== 'PBKDF2-SHA256' || !header.salt || !header.nonce || !(header.chunk > 0) || !(header.iterations >= 100_000)) {
    throw new DamagedBackupError('unknown lock');
  }
  return { header, headerBytes, at: at + length };
}

/** Opens a locked file with its password. Wrong password: WrongPasswordError; a changed or cut-off file: DamagedBackupError. */
export async function decryptBlob(blob: Blob, password: string): Promise<Blob> {
  const { header } = await readHeader(blob);
  const k = await deriveBackupKey(password, header.salt, header.iterations);
  return decryptWithKey(blob, k.key);
}

export async function decryptWithKey(blob: Blob, key: CryptoKey): Promise<Blob> {
  const { header, headerBytes, at: start } = await readHeader(blob);
  const nonce = fromB64(header.nonce);
  const end = blob.size - TRAILER.length;
  const tail = new Uint8Array(await blob.slice(end).arrayBuffer());
  if (!hasEncryptedTrailer(tail)) throw new DamagedBackupError('cut off');
  const parts: BlobPart[] = [];
  let at = start;
  let index = 0;
  let sawFinal = false;
  while (at < end) {
    if (sawFinal) throw new DamagedBackupError('data after the end');
    const lenBytes = new Uint8Array(await blob.slice(at, at + 4).arrayBuffer());
    if (lenBytes.length < 4) throw new DamagedBackupError('cut off');
    const len = new DataView(lenBytes.buffer, lenBytes.byteOffset).getUint32(0);
    if (len < TAG || len > header.chunk + TAG || at + 4 + len > end) throw new DamagedBackupError('piece size');
    const sealed = new Uint8Array(await blob.slice(at + 4, at + 4 + len).arrayBuffer());
    const final = at + 4 + len === end;
    let plain: ArrayBuffer;
    try {
      plain = await subtle().decrypt({ name: 'AES-GCM', iv: ivFor(nonce, index) as BufferSource, additionalData: aadFor(headerBytes, index, final) as BufferSource, tagLength: TAG * 8 }, key, sealed as BufferSource);
    } catch {
      // The first piece failing is the wrong password; a later one, a damaged file.
      if (index === 0) throw new WrongPasswordError();
      throw new DamagedBackupError(`piece ${index + 1}`);
    }
    parts.push(new Uint8Array(plain) as BlobPart);
    sawFinal = final;
    at += 4 + len;
    index++;
  }
  if (!sawFinal) throw new DamagedBackupError('cut off');
  return new Blob(parts, { type: 'application/zip' });
}
