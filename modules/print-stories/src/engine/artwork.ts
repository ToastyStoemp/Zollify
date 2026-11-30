import { sniffFileKind } from '@zollify/shared';

/**
 * High-resolution artwork for a print, kept on this device only.
 *
 * Catalogue photos are shrunk to 1280 px, and other devices only ever get a
 * 200 px thumbnail: right for a till, too soft for a story card or a gallery
 * on a screen at the booth. Artwork is the file the print was made from,
 * added on the device that shows it. Like the customer display's videos it
 * never syncs, never goes into a backup and never reaches the server, so
 * there is no copy anywhere online for someone to download. Each device that
 * shows the gallery gets its own, added once.
 *
 * Screens use a preview of at most `PREVIEW_MAX_PX`; the original is kept
 * beside it for zooming in and printing.
 */

/** The preview's long side: sharp on an A4 card (about 300 dpi across the picture) and on a large screen. */
export const PREVIEW_MAX_PX = 2560;
export const PREVIEW_QUALITY = 0.9;
/** Bounded by what a phone or tablet can decode, not by any upload: nothing is uploaded. */
export const ARTWORK_MAX_BYTES = 100 * 1024 * 1024;

export interface ArtworkInfo {
  productId: string;
  name: string;
  /** Type of the original, from its bytes. */
  type: string;
  /** Bytes of the original. */
  size: number;
  /** Pixel size of the original. */
  width: number;
  height: number;
  previewSize: number;
  addedAt: number;
}

export interface ArtworkRec extends ArtworkInfo {
  original: Blob;
  preview: Blob;
}

/** Only what every browser can draw. A TIFF or PSD is exported as PNG or JPEG first. */
const TYPES: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

/** The type a picked file really is, from its first bytes, or the reason it cannot be used. */
export function artworkType(head: Uint8Array, size: number): { ok: true; type: string } | { ok: false; message: string } {
  if (size <= 0) return { ok: false, message: 'That file is empty.' };
  if (size > ARTWORK_MAX_BYTES) return { ok: false, message: `That file is ${Math.round(size / 1024 / 1024)} MB; artwork can be up to ${ARTWORK_MAX_BYTES / 1024 / 1024} MB.` };
  const kind = sniffFileKind(head);
  const type = TYPES[kind];
  if (type) return { ok: true, type };
  if (kind === 'tiff' || kind === 'psd') return { ok: false, message: 'Save the artwork as a PNG or JPEG first: browsers cannot show TIFF or Photoshop files.' };
  if (kind === 'heic') return { ok: false, message: 'That is an iPhone HEIC photo. Save it as a JPEG first.' };
  return { ok: false, message: 'Use a PNG, JPEG or WebP picture.' };
}

/** The size of the preview of a `width` × `height` original: never larger than it. */
export function previewSize(width: number, height: number, maxPx = PREVIEW_MAX_PX): { width: number; height: number } {
  const scale = Math.min(1, maxPx / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Whether two pictures have the same shape, within `tolerance` (1% by default).
 * Points placed in percent on one land in the same spots on the other only
 * when they do; a crop or a border moves them.
 */
export function sameShape(a: { width: number; height: number }, b: { width: number; height: number }, tolerance = 0.01): boolean {
  if (!a.width || !a.height || !b.width || !b.height) return true;
  const ra = a.width / a.height;
  const rb = b.width / b.height;
  return Math.abs(ra - rb) / Math.max(ra, rb) <= tolerance;
}

/** "4800 × 6400 px" */
export const pixels = (m: { width: number; height: number }): string => `${m.width} × ${m.height} px`;

/** How large it prints sharp, at 300 dpi: "40.6 × 54.2 cm at 300 dpi". */
export function printSize(m: { width: number; height: number }, dpi = 300): string {
  const cm = (px: number): string => ((px / dpi) * 2.54).toFixed(1);
  return `${cm(m.width)} × ${cm(m.height)} cm at ${dpi} dpi`;
}

/** "18.2 MB", "3.4 GB" */
export function megabytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
