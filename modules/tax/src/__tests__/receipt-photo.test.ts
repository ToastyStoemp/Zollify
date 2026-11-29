import { afterEach, describe, expect, it, vi } from 'vitest';
import { RECEIPT_JPEG_QUALITY, RECEIPT_MAX_PX, downscalePhoto, fitWithin, photoName, prepareReceipt, receiptKindOf } from '../receipt-photo';
import { ExpenseQueue, type QueueStore, type QueuedExpense } from '../expense-queue';

/**
 * A photo of a paper receipt is shrunk on the phone before it waits to be
 * sent: small enough that the 30 MB the phone keeps holds many, readable
 * enough for the tax office, and with the camera's EXIF (the GPS position
 * among it) left behind by drawing it again.
 */

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WEBP = Uint8Array.from([...text('RIFF'), 0, 0, 0, 0, ...text('WEBPVP8 ')]);
const HEIC = Uint8Array.from([0, 0, 0, 0x18, ...text('ftypheic'), 0, 0, 0, 0]);
const PDF = text('%PDF-1.7\n%....\n%%EOF\n');
/** What the shrinking hands back in these tests: a small JPEG. */
const SMALL = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 1, 2, 3, 4, 0xff, 0xd9]);

const file = (name: string, type: string, body: Uint8Array, size?: number): File => {
  const f = new File([body as BlobPart], name, { type });
  return size === undefined ? f : (Object.defineProperty(f, 'size', { value: size }) as File);
};
const fakeShrink = vi.fn(async () => new Blob([SMALL as BlobPart], { type: 'image/jpeg' }));

describe('fitWithin', () => {
  it('brings the longest side down to the limit and keeps the shape', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 1500, height: 2000 });
    expect(fitWithin(4032, 3024)).toEqual({ width: 2000, height: 1500 });
    // A till roll: long and thin.
    expect(fitWithin(1000, 9000)).toEqual({ width: 222, height: 2000 });
    expect(RECEIPT_MAX_PX).toBe(2000);
  });

  it('never enlarges a small picture, and never gives a side of 0', () => {
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(2000, 2000)).toEqual({ width: 2000, height: 2000 });
    expect(fitWithin(100000, 10)).toEqual({ width: 2000, height: 1 });
    expect(fitWithin(0, 0)).toEqual({ width: 1, height: 1 });
    expect(fitWithin(Number.NaN, 5)).toEqual({ width: 1, height: 1 });
  });
});

describe('what a picked receipt is', () => {
  it('tells a PDF from a photo from something else', () => {
    expect(receiptKindOf('pdf')).toBe('pdf');
    for (const k of ['jpeg', 'png', 'webp'] as const) expect(receiptKindOf(k)).toBe('photo');
    for (const k of ['heic', 'gif', 'zip', 'markup', 'unknown'] as const) expect(receiptKindOf(k)).toBe('refused');
  });

  it('names the shrunk copy .jpg, after the photo', () => {
    expect(photoName('IMG_2041.HEIC')).toBe('IMG_2041.jpg');
    expect(photoName('Screenshot 2026-03-07.png')).toBe('Screenshot 2026-03-07.jpg');
    expect(photoName('')).toBe('receipt.jpg');
    expect(photoName('../../x".webp')).toBe('_x_.jpg');
  });
});

describe('prepareReceipt', () => {
  afterEach(() => fakeShrink.mockClear());

  it.each([
    ['a JPEG', 'IMG_2041.jpg', 'image/jpeg', JPEG],
    ['a PNG', 'shot.png', 'image/png', PNG],
    ['a WebP', 'cam.webp', 'image/webp', WEBP],
    // The type and name a picker hands over are not believed: the bytes are a JPEG.
    ['a JPEG the picker calls something else', 'photo', 'application/octet-stream', JPEG],
  ])('shrinks %s to a JPEG and keeps that copy, not the original', async (_label, name, type, body) => {
    const res = await prepareReceipt(file(name, type, body), fakeShrink);
    expect(fakeShrink).toHaveBeenCalledOnce();
    expect(res).toEqual({ ok: true, receipt: { name: photoName(name), bytes: SMALL } });
  });

  it('keeps a PDF as it is', async () => {
    const res = await prepareReceipt(file('bill.pdf', 'application/pdf', PDF), fakeShrink);
    expect(fakeShrink).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: true, receipt: { name: 'bill.pdf', bytes: PDF } });
  });

  it('refuses an iPhone HEIC photo in plain words, and other types', async () => {
    const heic = await prepareReceipt(file('IMG_0001.HEIC', 'image/heic', HEIC), fakeShrink);
    expect(heic.ok ? '' : heic.message).toMatch(/HEIC.*JPEG/);
    const gif = await prepareReceipt(file('a.gif', 'image/gif', text('GIF89a......')), fakeShrink);
    expect(gif.ok).toBe(false);
    const svg = await prepareReceipt(file('r.jpg', 'image/jpeg', text('<svg onload="x()"></svg>')), fakeShrink);
    expect(svg.ok).toBe(false);
    expect(fakeShrink).not.toHaveBeenCalled();
  });

  it('refuses a PDF the picker calls a photo, as the server would', async () => {
    const res = await prepareReceipt(file('receipt.jpg', 'image/jpeg', PDF), fakeShrink);
    expect(res.ok).toBe(false);
  });

  it('takes a camera photo far over the 10 MB the server keeps, since only the shrunk copy is sent', async () => {
    const res = await prepareReceipt(file('IMG_big.jpg', 'image/jpeg', JPEG, 18 * 1024 * 1024), fakeShrink);
    expect(res).toMatchObject({ ok: true, receipt: { bytes: SMALL } });
  });

  it('says so when the photo cannot be read', async () => {
    const res = await prepareReceipt(file('broken.jpg', 'image/jpeg', JPEG), async () => {
      throw new Error('decode');
    });
    expect(res.ok ? '' : res.message).toMatch(/could not be read/);
  });

  it('refuses an empty file', async () => {
    expect((await prepareReceipt(file('a.jpg', 'image/jpeg', new Uint8Array(0)), fakeShrink)).ok).toBe(false);
  });
});

describe('downscalePhoto, with a stand-in for the browser canvas', () => {
  const originals = { Image: globalThis.Image, document: globalThis.document, createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
  afterEach(() => {
    Object.assign(globalThis, { Image: originals.Image, document: originals.document });
    URL.createObjectURL = originals.createObjectURL;
    URL.revokeObjectURL = originals.revokeObjectURL;
  });

  function browser(natural: { w: number; h: number }, toBlobGives: Blob | null) {
    const calls: { fill: unknown[]; draw: unknown[]; toBlob: unknown[]; dataUrl: unknown[]; revoked: string[] } = { fill: [], draw: [], toBlob: [], dataUrl: [], revoked: [] };
    class FakeImage {
      naturalWidth = natural.w;
      naturalHeight = natural.h;
      width = natural.w;
      height = natural.h;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    const ctx = {
      fillStyle: '',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      fillRect: (...a: unknown[]) => calls.fill.push([ctx.fillStyle, ...a]),
      drawImage: (...a: unknown[]) => calls.draw.push(a.slice(1)),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      toBlob: (cb: (b: Blob | null) => void, type: string, q: number) => {
        calls.toBlob.push([type, q]);
        cb(toBlobGives);
      },
      toDataURL: (type: string, q: number) => {
        calls.dataUrl.push([type, q]);
        return `data:image/jpeg;base64,${btoa(String.fromCharCode(...SMALL))}`;
      },
    };
    Object.assign(globalThis, { Image: FakeImage, document: { createElement: () => canvas } });
    URL.createObjectURL = () => 'blob:photo';
    URL.revokeObjectURL = (u: string) => void calls.revoked.push(u);
    return calls;
  }

  it('draws a 12 MP photo at 2000 px on white and encodes it as a JPEG at 0.8', async () => {
    const calls = browser({ w: 4032, h: 3024 }, new Blob([SMALL as BlobPart], { type: 'image/jpeg' }));
    const out = await downscalePhoto(new Blob([JPEG as BlobPart]));
    expect(calls.fill).toEqual([['#fff', 0, 0, 2000, 1500]]);
    expect(calls.draw).toEqual([[0, 0, 2000, 1500]]);
    expect(calls.toBlob).toEqual([['image/jpeg', RECEIPT_JPEG_QUALITY]]);
    expect(RECEIPT_JPEG_QUALITY).toBe(0.8);
    expect(new Uint8Array(await out.arrayBuffer())).toEqual(SMALL);
    expect(calls.revoked).toEqual(['blob:photo']);
  });

  it('falls back to toDataURL where an old WebView gives no blob', async () => {
    const calls = browser({ w: 800, h: 600 }, null);
    const out = await downscalePhoto(new Blob([JPEG as BlobPart]));
    expect(calls.draw).toEqual([[0, 0, 800, 600]]);
    expect(calls.dataUrl).toEqual([['image/jpeg', RECEIPT_JPEG_QUALITY]]);
    expect(out.type).toBe('image/jpeg');
    expect(new Uint8Array(await out.arrayBuffer())).toEqual(SMALL);
  });
});

describe('the queue keeps the shrunk copy', () => {
  it('stores and sends the prepared receipt, not the camera original', async () => {
    const rows = new Map<string, QueuedExpense>();
    const store: QueueStore = {
      get: async (id) => (rows.has(id) ? structuredClone(rows.get(id)!) : undefined),
      put: async (row) => void rows.set(row.id, structuredClone(row)),
      delete: async (id) => void rows.delete(id),
      toArray: async () => [...rows.values()].map((r) => structuredClone(r)),
    };
    const sent: QueuedExpense[] = [];
    const queue = new ExpenseQueue({
      store,
      // Offline: it stays in the queue, as it would at the event.
      send: async (row) => {
        sent.push(row);
        throw new TypeError('Failed to fetch');
      },
      userId: () => 'u1',
      accountId: () => null,
      newId: () => 'quick-0000-0000-0001',
      schedule: () => () => {},
    });
    const original = file('IMG_2041.jpg', 'image/jpeg', JPEG, 6 * 1024 * 1024);
    const prepared = await prepareReceipt(original, fakeShrink);
    if (!prepared.ok) throw new Error(prepared.message);
    await queue.add({ eventId: 'ev-1', category: 'parking', amount: 5, currency: 'EUR', date: '2026-03-07', vendor: 'Parkhaus', note: '', paidFrom: 'card' }, prepared.receipt);
    await queue.drain();
    const kept = rows.get('quick-0000-0000-0001')!;
    expect(kept.receipt).toEqual({ name: 'IMG_2041.jpg', bytes: SMALL });
    expect(kept.receipt!.bytes.byteLength).toBeLessThan(original.size);
    expect(sent[0]!.receipt!.bytes).toEqual(SMALL);
    queue.stop();
  });
});
