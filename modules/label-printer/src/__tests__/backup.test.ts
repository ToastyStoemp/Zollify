import { describe, expect, it } from 'vitest';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import part from '../backup';

/** Label printer: the label size and print settings travel; the paired printer does not. */

function memory() {
  const tables = new Map<string, unknown[]>();
  const writer: BackupWriter = {
    rows: async (t, r) => void tables.set(t, [...(tables.get(t) ?? []), ...(JSON.parse(JSON.stringify(r)) as unknown[])]),
    file: async () => '',
    checkpoint: async () => undefined,
  };
  const reader: BackupReader = { rows: <T>(t: string) => (tables.get(t) ?? []) as T[], file: () => null };
  return { writer, reader, tables };
}

function device(initial: Record<string, unknown> = {}): Map<string, unknown> {
  const kept = new Map(Object.entries(initial));
  setSdk({ config: { get: async (k: string) => kept.get(k), set: async (k: string, v: unknown) => void kept.set(k, v), remove: async (k: string) => void kept.delete(k) } } as unknown as Sdk);
  return kept;
}

const settings: Record<string, unknown> = { labelSize: { w: 50, h: 30 }, speed: 3, density: 10, printMode: 'gap', titleScale: 1.2, showSkuText: false, showArtist: true };
const deviceOnly: Record<string, unknown> = { printerDeviceId: 'AA:BB:CC:DD' };

describe('its part of a backup', () => {
  it('round-trips the settings onto a new phone, and nothing that belongs to this one', async () => {
    device({ ...settings, ...deviceOnly });
    const m = memory();
    await part.export(m.writer);
    for (const key of Object.keys(deviceOnly)) expect(JSON.stringify(m.tables.get('config'))).not.toContain(key);

    const fresh = device();
    const result = await part.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result.restored).toBe(Object.keys(settings).length);
    expect(Object.fromEntries(fresh)).toEqual(settings);
  });

  it('leaves what is set here as it is', async () => {
    device(settings);
    const m = memory();
    await part.export(m.writer);
    const here = device({ [Object.keys(settings)[0]!]: 'set here' });
    await part.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(here.get(Object.keys(settings)[0]!)).toBe('set here');
  });
});
