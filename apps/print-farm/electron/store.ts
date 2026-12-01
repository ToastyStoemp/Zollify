import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Settings } from './shared.js';

/** Settings, the library and the plates, one JSON file in the app's user data folder; secrets apart from what the window sees. */
export interface Stored extends Settings {
  /** Refresh token, base64 of safeStorage's ciphertext when available. */
  refreshToken?: string;
  refreshEncrypted?: boolean;
  /** Per printer id: its access code, password or API key, sealed like the refresh token. */
  secrets?: Record<string, { value: string; encrypted: boolean }>;
}

export const DEFAULTS: Stored = {
  server: '',
  deviceId: '',
  theme: 'system',
  slicers: { orca: '', 'bambu-studio': '', prusaslicer: '' },
  printers: [],
  models: {},
  plates: {},
  counts: {},
  target: 0,
  itemTargets: {},
  hidden: {},
  order: {},
  addToStock: true,
  spacing: 6,
  groupBy: 'auto',
  mixWithin: 2,
  fillPlates: true,
  allowRemote: false,
  filamentMaterials: {},
  history: {},
};

export class Store {
  data: Stored;
  constructor(readonly file: string) {
    let data: Partial<Stored> = {};
    try {
      data = JSON.parse(readFileSync(file, 'utf8')) as Partial<Stored>;
    } catch {
      /* first run */
    }
    this.data = { ...DEFAULTS, ...data, slicers: { ...DEFAULTS.slicers, ...data.slicers } };
    if (!this.data.deviceId) {
      this.data.deviceId = `print-farm-${randomUUID()}`;
      this.save();
    }
  }
  /** Written beside and moved over, so a crash mid-write never leaves half a library. */
  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }
  settings(): Settings {
    const { refreshToken: _r, refreshEncrypted: _e, secrets, ...rest } = this.data;
    return { ...rest, printers: rest.printers.map((p) => ({ ...p, hasSecret: !!secrets?.[p.id]?.value })) };
  }
}
