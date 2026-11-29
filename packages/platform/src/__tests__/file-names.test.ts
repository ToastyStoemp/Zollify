import { describe, expect, it } from 'vitest';
import { safeFileName } from '../native';

/**
 * A file name handed to the FileShare plugin is a plain name in the shared
 * folder - never a path out of it. FileSharePlugin.kt applies the same rule
 * and checks the canonical path on top.
 */

describe('safeFileName', () => {
  it('keeps ordinary names, accents included', () => {
    expect(safeFileName('zollify-booth-2026-11-29_10-00-00.zip')).toBe('zollify-booth-2026-11-29_10-00-00.zip');
    expect(safeFileName('Quittung Müller (2).pdf')).toBe('Quittung Müller (2).pdf');
  });

  it('drops folders and every way of climbing out of one', () => {
    expect(safeFileName('../../shared_prefs/zollify_secure_store.xml')).toBe('zollify_secure_store.xml');
    expect(safeFileName('..\\..\\evil.apk')).toBe('evil.apk');
    expect(safeFileName('..')).toBe('file');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('a..b.pdf')).toBe('a.b.pdf');
    expect(safeFileName('')).toBe('file');
  });

  it('replaces anything else and keeps the extension when shortening', () => {
    expect(safeFileName('receipt:<1>|"x".html')).toBe('receipt__1___x_.html');
    const long = safeFileName(`${'x'.repeat(300)}.pdf`);
    expect(long).toHaveLength(100);
    expect(long.endsWith('.pdf')).toBe(true);
  });
});
