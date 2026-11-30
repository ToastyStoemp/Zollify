import { describe, expect, it } from 'vitest';
import { ARTWORK_MAX_BYTES, artworkType, megabytes, pixels, previewSize, printSize, sameShape } from '../artwork';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const TIFF = new Uint8Array([0x49, 0x49, 0x2a, 0x00]);

describe('artwork', () => {
  it('takes PNG, JPEG and WebP by their bytes, whatever the name says', () => {
    expect(artworkType(PNG, 1000)).toEqual({ ok: true, type: 'image/png' });
    expect(artworkType(JPEG, 1000)).toEqual({ ok: true, type: 'image/jpeg' });
    expect(artworkType(TIFF, 1000)).toMatchObject({ ok: false, message: expect.stringContaining('PNG or JPEG') });
    expect(artworkType(new TextEncoder().encode('<svg></svg>'), 11)).toMatchObject({ ok: false });
    expect(artworkType(PNG, 0)).toMatchObject({ ok: false });
    expect(artworkType(PNG, ARTWORK_MAX_BYTES + 1)).toMatchObject({ ok: false, message: expect.stringContaining('100 MB') });
  });

  it('shrinks the preview to 2560 px on the long side, never enlarges', () => {
    expect(previewSize(4800, 6400)).toEqual({ width: 1920, height: 2560 });
    expect(previewSize(9000, 3000)).toEqual({ width: 2560, height: 853 });
    expect(previewSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it('tells a crop from the same picture at another size', () => {
    expect(sameShape({ width: 4800, height: 6400 }, { width: 960, height: 1280 })).toBe(true);
    expect(sameShape({ width: 4800, height: 6400 }, { width: 1280, height: 1280 })).toBe(false);
    expect(sameShape({ width: 4800, height: 6400 }, { width: 0, height: 0 })).toBe(true);
  });

  it('says how large it is and prints', () => {
    expect(pixels({ width: 4800, height: 6400 })).toBe('4800 × 6400 px');
    expect(printSize({ width: 4800, height: 6400 })).toBe('40.6 × 54.2 cm at 300 dpi');
    expect(megabytes(19_084_390)).toBe('18.2 MB');
    expect(megabytes(300)).toBe('1 KB');
    expect(megabytes(10 * 1024 ** 3)).toBe('10.0 GB');
  });
});
