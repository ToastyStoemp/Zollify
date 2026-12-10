import { describe, expect, it } from 'vitest';
import { DamagedBackupError, KDF_ITERATIONS, WrongPasswordError, decryptBlob, decryptWithKey, deriveBackupKey, encryptBlob, hasEncryptedTrailer, isEncryptedBackup } from '../auto-backup/crypto';

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const latin = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);
const contains = (hay: Uint8Array, needle: Uint8Array): boolean => latin(hay).includes(latin(needle));


/** The real iteration count is slow on purpose; the format and the checks are the same at a lower one. */
const FAST = 100_000;

const bytesOf = async (b: Blob): Promise<Uint8Array> => new Uint8Array(await b.arrayBuffer());
function sample(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + 7) & 0xff;
  return out;
}

describe('password-locked backups', () => {
  it('uses a strong key derivation by default', () => {
    expect(KDF_ITERATIONS).toBeGreaterThanOrEqual(600_000);
  });

  it('round-trips a file of several pieces, and the stored key opens it too', async () => {
    const plain = sample(2.5 * 1024 * 1024); // three 1 MiB pieces
    const key = await deriveBackupKey('correct horse battery staple', undefined, FAST);
    const locked = await encryptBlob(new Blob([plain as BlobPart]), key);
    const head = await bytesOf(locked.slice(0, 16));
    expect(isEncryptedBackup(head)).toBe(true);
    expect(hasEncryptedTrailer(await bytesOf(locked.slice(-22)))).toBe(true);
    // Nothing of the content shows through.
    expect(contains(await bytesOf(locked), plain.subarray(0, 64))).toBe(false);
    // Compared as buffers: a deep equal over millions of elements takes longer than the test may.
    expect(same(await bytesOf(await decryptBlob(locked, 'correct horse battery staple')), plain)).toBe(true);
    expect(same(await bytesOf(await decryptWithKey(locked, key.key)), plain)).toBe(true);
  });

  it('round-trips an empty file', async () => {
    const key = await deriveBackupKey('pw', undefined, FAST);
    const locked = await encryptBlob(new Blob([]), key);
    expect((await decryptBlob(locked, 'pw')).size).toBe(0);
  });

  it('refuses the wrong password', async () => {
    const key = await deriveBackupKey('right', undefined, FAST);
    const locked = await encryptBlob(new Blob([sample(1000) as BlobPart]), key);
    await expect(decryptBlob(locked, 'wrong')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('two files never share a nonce', async () => {
    const key = await deriveBackupKey('pw', undefined, FAST);
    const a = await bytesOf(await encryptBlob(new Blob([sample(100) as BlobPart]), key));
    const b = await bytesOf(await encryptBlob(new Blob([sample(100) as BlobPart]), key));
    expect(same(a, b)).toBe(false);
  });

  it('notices a file cut off, a piece dropped, or a byte changed', async () => {
    const key = await deriveBackupKey('pw', undefined, FAST);
    const locked = await bytesOf(await encryptBlob(new Blob([sample(2.2 * 1024 * 1024) as BlobPart]), key));
    // Cut off mid-way: no end marker.
    await expect(decryptBlob(new Blob([locked.subarray(0, locked.length - 5000) as BlobPart]), 'pw')).rejects.toBeInstanceOf(DamagedBackupError);
    // The last piece dropped but the end marker kept: the piece before it was not sealed as the last one.
    const end = locked.length - 8;
    const lastPiece = 4 + (Math.floor(2.2 * 1024 * 1024) % (1024 * 1024)) + 16;
    const dropped = new Uint8Array(end - lastPiece + 8);
    dropped.set(locked.subarray(0, end - lastPiece));
    dropped.set(locked.subarray(end), end - lastPiece);
    await expect(decryptBlob(new Blob([dropped as BlobPart]), 'pw')).rejects.toBeInstanceOf(DamagedBackupError);
    // One byte of the second piece changed.
    const changed = locked.slice();
    changed[changed.length - 200_000]! ^= 1;
    await expect(decryptBlob(new Blob([changed as BlobPart]), 'pw')).rejects.toBeInstanceOf(DamagedBackupError);
  });

  it('a plain zip is not taken for a locked file', () => {
    expect(isEncryptedBackup(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0]))).toBe(false);
  });
});
