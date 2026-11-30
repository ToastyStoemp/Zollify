import { SNIFF_BYTES, checkPickedFile, sniffFileKind, type FileKind, type PickedFile } from '@zollify/shared';

/**
 * A receipt as the phone keeps and sends it: a PDF as it is, or a photo of the
 * paper receipt shrunk and re-encoded first.
 *
 * A phone camera hands over 3 to 15 MB per photo; the receipt only has to stay
 * readable for the tax office, and the phone keeps waiting receipts in a 30 MB
 * queue (expense-queue.ts), so a photo is brought down to at most
 * `RECEIPT_MAX_PX` on its longest side as a JPEG of `RECEIPT_JPEG_QUALITY` -
 * a few hundred kB. Drawing it on a canvas and encoding it again also leaves
 * the camera's EXIF data behind, the GPS position where it was taken among it:
 * personal data the ledger has no use for.
 *
 * Plain canvas and `toBlob`, decoded through an <img>: works on the Android
 * WebView 89 the oldest supported phones run (no OffscreenCanvas), and an
 * <img> applies the photo's EXIF orientation before it is drawn, so a receipt
 * shot upright stays upright once the EXIF is gone.
 */

/** Longest side of a receipt photo once shrunk: small print on a till roll stays legible. */
export const RECEIPT_MAX_PX = 2000;
export const RECEIPT_JPEG_QUALITY = 0.8;

/** The size a picture of `width` x `height` is drawn at: within `maxPx` on its longest side, never enlarged, never 0. */
export function fitWithin(width: number, height: number, maxPx = RECEIPT_MAX_PX): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 1, height: 1 };
  const scale = Math.min(1, maxPx / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** What a picked receipt is, from its first bytes. */
export type ReceiptKind = 'pdf' | 'photo' | 'refused';

export function receiptKindOf(kind: FileKind): ReceiptKind {
  if (kind === 'pdf') return 'pdf';
  if (kind === 'jpeg' || kind === 'png' || kind === 'webp') return 'photo';
  return 'refused';
}

/** The name of the shrunk copy: the photo's own name, ending in .jpg because that is what it now is. */
export function photoName(original: string): string {
  const base = original.trim().replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[^\w\- ]+/g, '_').slice(0, 80);
  return `${base || 'receipt'}.jpg`;
}

export interface PreparedReceipt {
  name: string;
  bytes: Uint8Array;
}

/** Shrinks and re-encodes a photo; swapped in tests, where jsdom has no image decoder. */
export type Downscale = (file: Blob) => Promise<Blob>;

export type PrepareResult = { ok: true; receipt: PreparedReceipt } | { ok: false; message: string };

/**
 * Turns a picked file into the receipt to queue. A PDF goes as it is (after
 * the same check the server makes); a JPEG, PNG or WebP photo is shrunk to a
 * JPEG; anything else - an iPhone HEIC photo the picker may hand over, too -
 * is refused with a message to show.
 */
export async function prepareReceipt(file: PickedFile & Blob, downscale: Downscale = downscalePhoto): Promise<PrepareResult> {
  if (file.size <= 0) return { ok: false, message: 'That file is empty.' };
  const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  const kind = sniffFileKind(head);
  const what = receiptKindOf(kind);
  if (what === 'pdf') {
    const problem = await checkPickedFile('invoice', file);
    return problem ? { ok: false, message: problem } : { ok: true, receipt: { name: file.name || 'receipt.pdf', bytes: new Uint8Array(await file.arrayBuffer()) } };
  }
  if (what === 'refused') {
    // The same words the server would use, HEIC included.
    return { ok: false, message: (await checkPickedFile('invoice', file)) ?? 'That file cannot be used as a receipt. Use a photo (JPEG, PNG) or a PDF.' };
  }
  const problem = await checkPickedFile('receiptPhoto', file);
  if (problem) return { ok: false, message: problem };
  let small: Blob;
  try {
    small = await downscale(file);
  } catch {
    return { ok: false, message: 'That photo could not be read. Take it again, or attach the receipt later in the ledger.' };
  }
  const receipt = { name: photoName(file.name), bytes: new Uint8Array(await small.arrayBuffer()) };
  // What leaves the phone is checked as the server will check it.
  const after = await checkPickedFile('invoice', { name: receipt.name, size: receipt.bytes.byteLength, type: 'image/jpeg', slice: (a, b) => new Blob([receipt.bytes.slice(a, b) as BlobPart]) });
  return after ? { ok: false, message: after } : { ok: true, receipt };
}

/** Decodes through an <img>, which applies the EXIF orientation. */
function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('The photo could not be decoded.'));
    };
    img.src = url;
  });
}

/** The browser's encoder; `toDataURL` where an old WebView's `toBlob` gives nothing back. */
function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const fallback = (): void => {
      try {
        const data = canvas.toDataURL('image/jpeg', quality);
        const bin = atob(data.slice(data.indexOf(',') + 1));
        resolve(new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0)) as BlobPart], { type: 'image/jpeg' }));
      } catch (err) {
        reject(err);
      }
    };
    if (typeof canvas.toBlob !== 'function') return fallback();
    canvas.toBlob((blob) => (blob ? resolve(blob) : fallback()), 'image/jpeg', quality);
  });
}

/** Shrinks a photo to `RECEIPT_MAX_PX` and encodes it as a JPEG with no EXIF. */
export async function downscalePhoto(file: Blob): Promise<Blob> {
  const img = await loadImage(file);
  const size = fitWithin(img.naturalWidth || img.width, img.naturalHeight || img.height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas to draw the photo on.');
  // A PNG with see-through parts would turn black as a JPEG: paper is white.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, size.width, size.height);
  const out = await encodeJpeg(canvas, RECEIPT_JPEG_QUALITY);
  // Release the decoded pixels now: a phone with little memory may take several photos in a row.
  canvas.width = canvas.height = 0;
  return out;
}
