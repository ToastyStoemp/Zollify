import { describe, expect, it } from 'vitest';
import { exportConfigKeys, restoreConfigKeys } from '../backup-config';

const store = (initial: Record<string, unknown> = {}) => {
  const kept = new Map(Object.entries(initial));
  return { kept, get: async <T>(k: string) => kept.get(k) as T | undefined, set: async (k: string, v: unknown) => void kept.set(k, v) };
};

describe('a module config in a backup', () => {
  it('takes only the listed keys that hold a value, as plain copies', async () => {
    const s = store({ size: { w: 50 }, empty: null, apiKey: 'secret' });
    const rows = await exportConfigKeys(s, ['size', 'empty', 'missing']);
    expect(rows).toEqual([{ key: 'size', value: { w: 50 } }]);
    (rows[0]!.value as { w: number }).w = 1;
    expect(s.kept.get('size')).toEqual({ w: 50 });
  });

  it('fills only listed keys not set here, whatever else the file says', async () => {
    const s = store({ size: 'mine' });
    const set = await restoreConfigKeys(s, [{ key: 'size', value: 'theirs' }, { key: 'speed', value: 3 }, { key: 'apiKey', value: 'planted' }, null, 'junk', { key: 'mode' }], ['size', 'speed', 'mode']);
    expect(set).toBe(1);
    expect(Object.fromEntries(s.kept)).toEqual({ size: 'mine', speed: 3 });
  });
});
