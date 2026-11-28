import { createHash, type Hash } from 'node:crypto';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

/**
 * A zip written straight to a stream, one entry after the other, so an
 * archive of any size costs the memory of one chunk. Each entry's size and
 * SHA-256 are noted as it goes, for a manifest written as the last entry.
 *
 * Entries are written one at a time on purpose: a zip stream holds a second
 * open entry in memory until the first is closed.
 *
 * Compression is synchronous, so every write is cut into small pieces and
 * the event loop gets a turn between them - the server keeps answering other
 * requests during a long export. A slow reader slows the writer (drain), it
 * does not fill the heap.
 */

export interface ZipEntry {
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * What a zip without the ZIP64 extension can hold (the writer used here has
 * none): 65,535 entries and 4 GB. An export beyond either stops with an error
 * rather than producing an archive that does not open.
 */
const MAX_ENTRIES = 65_000;
const MAX_ARCHIVE_BYTES = 0xf000_0000;

/** Small enough that compressing one piece is a short pause, large enough to compress well. */
const PIECE = 64 * 1024;

const pause = (): Promise<void> => new Promise((done) => setImmediate(done));
const bytesOf = (data: Uint8Array | string): Uint8Array => (typeof data === 'string' ? Buffer.from(data, 'utf8') : data);

/** Formats that are compressed already: deflating them again costs time and saves nothing. */
const STORED = /\.(jpe?g|png|gif|webp|heic|zip|gz|mp4|mov|docx|xlsx)$/i;

export class ZipEntryWriter {
  private readonly hash: Hash = createHash('sha256');
  private bytes = 0;

  constructor(
    private readonly path: string,
    private readonly push: (piece: Uint8Array, final: boolean) => Promise<void>,
    private readonly finished: (entry: ZipEntry) => void,
  ) {}

  async write(data: Uint8Array | string): Promise<void> {
    const all = bytesOf(data);
    this.hash.update(all);
    this.bytes += all.length;
    for (let at = 0; at < all.length; at += PIECE) {
      await this.push(all.subarray(at, at + PIECE), false);
      if (at + PIECE < all.length) await pause();
    }
  }

  async end(): Promise<ZipEntry> {
    await this.push(new Uint8Array(0), true);
    const entry = { path: this.path, bytes: this.bytes, sha256: this.hash.digest('hex') };
    this.finished(entry);
    return entry;
  }
}

export class ZipStream {
  private readonly zip: Zip;
  private failure: Error | null = null;
  private written = 0;
  readonly entries: ZipEntry[] = [];

  constructor(private readonly out: Writable) {
    this.zip = new Zip((err, chunk) => {
      if (err) this.failure = err;
      else if (!out.destroyed) out.write(chunk);
      this.written += chunk?.length ?? 0;
    });
    out.on('error', (err) => (this.failure = err));
  }

  /** Throws when the reader went away or the stream broke, so an export nobody receives stops at once. */
  private async flowing(): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.out.destroyed) throw new Error('The download was closed before it finished');
    if (this.written > MAX_ARCHIVE_BYTES) throw new Error('The export is larger than one zip file can hold (4 GB)');
    if (this.out.writableNeedDrain) await once(this.out, 'drain');
  }

  /** Opens the next entry. End it before opening another; ending it notes it in `entries`. */
  entry(path: string): ZipEntryWriter {
    if (this.entries.length >= MAX_ENTRIES) throw new Error('The export has more files than one zip file can hold');
    const file = STORED.test(path) ? new ZipPassThrough(path) : new ZipDeflate(path, { level: 6 });
    this.zip.add(file);
    const push = async (piece: Uint8Array, final: boolean): Promise<void> => {
      await this.flowing();
      file.push(piece, final);
    };
    return new ZipEntryWriter(path, push, (entry) => this.entries.push(entry));
  }

  /** One whole entry from what is already in memory. */
  async add(path: string, data: Uint8Array | string): Promise<ZipEntry> {
    const entry = this.entry(path);
    await entry.write(data);
    return entry.end();
  }

  /** Writes the directory of the zip and ends the stream. */
  async end(): Promise<void> {
    await this.flowing();
    this.zip.end();
    if (this.failure) throw this.failure;
    this.out.end();
  }
}
