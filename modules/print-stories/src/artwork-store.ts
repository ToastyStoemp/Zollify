import type Dexie from 'dexie';
import { PREVIEW_QUALITY, artworkType, previewSize, type ArtworkInfo, type ArtworkRec } from './engine/artwork';
import { sdk } from './runtime';

/**
 * Artwork on this device (see engine/artwork.ts): the module's own database,
 * which nothing syncs, backs up or uploads. Erasing the account's data on the
 * device, or removing the module, takes it with it.
 */

type ArtworkDb = Dexie & { artwork: Dexie.Table<ArtworkRec, string> };
let db: ArtworkDb | null = null;
const store = (): Dexie.Table<ArtworkRec, string> => (db ??= sdk().db({ artwork: 'productId' }, 1) as ArtworkDb).artwork;

export function closeArtworkStore(): void {
  for (const { url } of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  db = null;
}

const info = ({ original: _o, preview: _p, ...rest }: ArtworkRec): ArtworkInfo => rest;

/** What artwork this device holds, without loading any of the pictures. */
export async function listArtwork(): Promise<ArtworkInfo[]> {
  const out: ArtworkInfo[] = [];
  // Row by row, so a list of 50 prints never holds 50 originals in memory at once.
  await store().each((rec) => void out.push(info(rec)));
  return out;
}

/** Object URLs handed out, per product and version, so a screen asking twice gets the same one. */
const urls = new Map<string, { addedAt: number; url: string }>();
function forget(productId: string): void {
  const known = urls.get(productId);
  if (known) URL.revokeObjectURL(known.url);
  urls.delete(productId);
}

/** The preview as an object URL, or null when this device has no artwork for the print. */
export async function previewUrl(productId: string): Promise<string | null> {
  const rec = await store().get(productId);
  if (!rec) {
    forget(productId);
    return null;
  }
  const known = urls.get(productId);
  if (known?.addedAt === rec.addedAt) return known.url;
  forget(productId);
  const url = URL.createObjectURL(rec.preview);
  urls.set(productId, { addedAt: rec.addedAt, url });
  return url;
}

async function decode(file: Blob, resize?: { width: number; height: number }): Promise<ImageBitmap> {
  try {
    return resize ? await createImageBitmap(file, { resizeWidth: resize.width, resizeHeight: resize.height, resizeQuality: 'high' }) : await createImageBitmap(file);
  } catch {
    if (resize) return decode(file);
    throw new Error('That picture could not be opened on this device. Save it as a PNG or JPEG and try again.');
  }
}

/** On white, so a transparent PNG does not turn black as a JPEG. */
async function makePreview(file: Blob, width: number, height: number): Promise<Blob> {
  const size = previewSize(width, height);
  // Scaled while decoding where the browser can, so a huge scan is never held full size twice.
  const source = await decode(file, size);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This device could not make a preview of the picture.');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, size.width, size.height);
  source.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', PREVIEW_QUALITY));
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error('This device could not make a preview of the picture.');
  return blob;
}

/**
 * Keeps `file` as a print's artwork on this device, replacing any it had.
 * The original is stored as it is, with a preview made from it.
 */
export async function addArtwork(productId: string, file: File): Promise<ArtworkInfo> {
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const kind = artworkType(head, file.size);
  if (!kind.ok) throw new Error(kind.message);
  const bitmap = await decode(file);
  const { width, height } = bitmap;
  bitmap.close();
  const preview = await makePreview(file, width, height);
  const rec: ArtworkRec = {
    productId,
    name: file.name || 'artwork',
    type: kind.type,
    size: file.size,
    width,
    height,
    previewSize: preview.size,
    addedAt: Date.now(),
    original: file.slice(0, file.size, kind.type),
    preview,
  };
  try {
    await store().put(rec);
  } catch (err) {
    if ((err as { name?: string }).name === 'QuotaExceededError' || (err as { inner?: { name?: string } }).inner?.name === 'QuotaExceededError') {
      throw new Error('This device is out of room for artwork. Remove some, or free up space on the device.');
    }
    throw err;
  }
  forget(productId);
  // Asked once artwork is here: the browser may otherwise clear site data when the device runs low on space.
  void navigator.storage?.persist?.().catch(() => false);
  return info(rec);
}

export async function removeArtwork(productId: string): Promise<void> {
  await store().delete(productId);
  forget(productId);
}

/** How much this device's storage holds and allows, where the browser says. */
export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  return est?.usage !== undefined && est.quota ? { usage: est.usage, quota: est.quota } : null;
}
