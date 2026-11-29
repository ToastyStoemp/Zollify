import { beforeEach, describe, expect, it } from 'vitest';
import { keepLogo, keptLogo } from '../display-logo';

/** The customer display's logo survives a start with no connection; a removed logo goes from the device too. */

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

beforeEach(() => store.clear());

describe('the display logo kept on this device', () => {
  it('is there for the next start, per account', () => {
    expect(keptLogo('acc')).toBeUndefined();
    keepLogo('acc', 'iVBORw0K');
    expect(keptLogo('acc')).toBe('iVBORw0K');
    expect(keptLogo('other')).toBeUndefined();
  });

  it('goes when the server says no logo is set any more', () => {
    keepLogo('acc', 'iVBORw0K');
    keepLogo('acc', null);
    expect(keptLogo('acc')).toBeUndefined();
  });
});
