import { plateLabel } from './plan.js';
import type { FillHow, Plate, PlateState, PrinterConfig, PrinterState, Settings } from './shared.js';

/**
 * Following a plate on its printer, and Print Farm in Zollify (modules/print-farm,
 * apps/server/src/modules/print-farm.ts): the settings every farm desk of an account shares, the
 * status it reports, and the requests it takes.
 */

/** Whether the printer's job is this plate's file, by name ("zollify-plate3-ab12cd", with or without extension). */
export function sameJob(printerJob: string | undefined, jobName: string | undefined): boolean {
  if (!printerJob || !jobName) return false;
  const stem = (s: string): string => s.toLowerCase().replace(/\.(gcode\.3mf|bgcode|gcode)$/, '');
  return stem(printerJob) === stem(jobName);
}

/** How long a sent plate may take to start before it counts as not started. */
export const START_WAIT_MS = 5 * 60_000;

/**
 * What a plate that was sent is now, from its printer's state; null when nothing changed.
 * Finished counts only when the printer says so for this plate's file (or names no file while
 * it was printing it); a printer gone idle mid-plate is a "check": done or not, someone says.
 */
export function followPlate(plate: Pick<Plate, 'state' | 'jobName' | 'startedAt'>, s: PrinterState, now: number): { state: PlateState; message?: string } | null {
  if (plate.state !== 'sending' && plate.state !== 'printing') return null;
  if (s.state === 'offline') return null;
  const named = !!s.job;
  const ours = sameJob(s.job, plate.jobName);
  const running = s.state === 'printing' || s.state === 'paused' || s.state === 'busy';
  if (named && !ours) {
    // Another file on the printer: ours was replaced, or never started.
    if (plate.state === 'printing') return { state: 'check', message: `The printer moved on to ${s.job}: did this plate finish?` };
    if (running) return { state: 'failed', message: `The printer is printing ${s.job} instead.` };
    if (plate.startedAt && now - plate.startedAt > START_WAIT_MS) return { state: 'failed', message: 'The printer did not start it.' };
    return null;
  }
  if (running) {
    const message = s.state === 'paused' ? (s.message ?? 'Paused') : undefined;
    return plate.state === 'printing' && !message ? null : { state: 'printing', ...(message ? { message } : {}) };
  }
  if (s.state === 'finished' && (ours || plate.state === 'printing')) return { state: 'done' };
  if (s.state === 'failed' && (ours || plate.state === 'printing')) return { state: 'failed', message: s.message ?? 'The print failed.' };
  if (s.state === 'idle' && plate.state === 'printing') return { state: 'check', message: 'The printer is idle: did this plate finish?' };
  if (plate.startedAt && now - plate.startedAt > START_WAIT_MS) return { state: 'failed', message: 'The printer did not start it.' };
  return null;
}

/** The shared settings as the server keeps them: one account's, so the per-account maps are flat. */
export interface SharedConfig {
  target?: number;
  itemTargets?: Record<string, number>;
  hidden?: string[];
  order?: string[];
  addToStock?: boolean;
  spacing?: number;
  filamentMaterials?: Record<string, { material: string; gramsPerUnit: number }>;
}
const PER_ACCOUNT = ['itemTargets', 'hidden', 'order', 'filamentMaterials'] as const;
const PLAIN = ['target', 'addToStock', 'spacing'] as const;

/** The shared settings in `patch`, as the server takes them; {} when it changes none. */
export function sharedOf(patch: Partial<Settings>, account: string): SharedConfig {
  const out: Record<string, unknown> = {};
  for (const k of PLAIN) if (patch[k] !== undefined) out[k] = patch[k];
  for (const k of PER_ACCOUNT) if (patch[k] !== undefined) out[k] = patch[k][account] ?? (k === 'hidden' || k === 'order' ? [] : {});
  return out as SharedConfig;
}

/** The change to `settings` that takes on the server's shared settings for `account`. */
export function withShared(settings: Settings, account: string, config: SharedConfig): Partial<Settings> {
  const out: Record<string, unknown> = {};
  for (const k of PLAIN) if (config[k] !== undefined) out[k] = config[k];
  for (const k of PER_ACCOUNT) if (config[k] !== undefined) out[k] = { ...settings[k], [account]: config[k] };
  return out as Partial<Settings>;
}

export interface FarmStatus {
  allowRemote?: boolean;
  currency?: string;
  printers: { id: string; name: string; kind: PrinterConfig['kind']; state: PrinterState['state']; progress?: number; remainingMin?: number; job?: string; jobId?: string; message?: string; errors?: { code?: string; text: string; level?: string; url?: string }[]; filament?: string; nozzle?: number; bed?: number }[];
  plates: { id: string; label: string; printerId: string | null; filament: string; items: Record<string, number>; minutes?: number; grams?: number; cost?: number; state: 'queued' | 'slicing' | 'sliced' | 'sending' | 'printing' | 'done' | 'failed'; message?: string }[];
  counts: Record<string, number>;
  linked: string[];
  busy?: string;
  error?: string;
}

const cut = (s: string | undefined, n: number): string | undefined => (s ? s.slice(0, n) : undefined);
const clampCount = (n: number): number => Math.min(999, Math.max(0, Math.floor(n)));
/** The plate a printer is on: the one printing on it, else the last one that ended there. */
const currentPlate = (plates: Plate[], printerId: string): Plate | undefined =>
  plates.find((p) => p.printerId === printerId && (p.state === 'printing' || p.state === 'sending' || p.state === 'check')) ??
  [...plates].filter((p) => p.printerId === printerId && p.endedAt).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];

/** A status report within what the server takes. "check" goes up as printing, with its question as the message. */
export function statusReport(
  printers: PrinterConfig[],
  states: Record<string, PrinterState>,
  plates: Plate[],
  counts: Record<string, number>,
  linked: string[],
  extra: { busy?: string; error?: string; currency?: string; price?: (p: Plate) => { grams?: number; cost?: number } } = {},
): FarmStatus {
  const priced = (p: Plate): { grams?: number; cost?: number } => {
    const r = extra.price?.(p) ?? {};
    const ok = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
    return { ...(ok(r.grams) ? { grams: Math.min(1_000_000, Math.round(r.grams * 10) / 10) } : {}), ...(ok(r.cost) ? { cost: Math.min(1_000_000, Math.round(r.cost * 100) / 100) } : {}) };
  };
  const recent = plates.filter((p) => p.state !== 'done' || (p.endedAt ?? 0) > Date.now() - 24 * 3600_000).slice(-300);
  return {
    printers: printers.slice(0, 50).map((cfg) => {
      const s = states[cfg.id] ?? { state: 'offline' as const };
      const plate = currentPlate(plates, cfg.id);
      return {
        id: cfg.id.slice(0, 60),
        name: cfg.name.slice(0, 80),
        kind: cfg.kind,
        state: cfg.enabled ? s.state : 'offline',
        ...(s.progress !== undefined ? { progress: Math.max(0, Math.min(100, s.progress)) } : {}),
        ...(s.remainingMin !== undefined ? { remainingMin: Math.max(0, Math.min(100_000, Math.round(s.remainingMin))) } : {}),
        ...(plate ? { job: cut(plateLabel(plate), 160), jobId: plate.id.slice(0, 80) } : s.job ? { job: cut(s.job, 160) } : {}),
        ...(s.message ? { message: cut(s.message, 300) } : {}),
        ...(s.errors?.length ? { errors: s.errors.slice(0, 8).map((e) => ({ text: e.text.slice(0, 200), ...(e.code ? { code: e.code.slice(0, 40) } : {}), ...(e.level ? { level: e.level } : {}), ...(e.url ? { url: e.url.slice(0, 200) } : {}) })) } : {}),
        ...(cfg.filament ? { filament: cut(cfg.filament, 80) } : {}),
        ...(s.nozzle !== undefined ? { nozzle: s.nozzle } : {}),
        ...(s.bed !== undefined ? { bed: s.bed } : {}),
      };
    }),
    plates: recent.map((p) => ({
      id: p.id.slice(0, 80),
      label: plateLabel(p).slice(0, 160),
      printerId: p.printerId ? p.printerId.slice(0, 60) : null,
      filament: p.filament.slice(0, 80),
      items: Object.fromEntries(Object.entries(p.items).slice(0, 200).map(([k, n]) => [k.slice(0, 120), clampCount(n)])),
      ...(p.minutes ? { minutes: Math.min(100_000, Math.round(p.minutes)) } : {}),
      ...priced(p),
      state: p.state === 'check' ? 'printing' : p.state,
      ...(p.message ? { message: cut(p.message, 300) } : {}),
    })),
    counts: Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => [k.slice(0, 120), clampCount(n)])),
    linked: linked.slice(0, 5000),
    ...(extra.currency && /^[A-Z]{3}$/.test(extra.currency) ? { currency: extra.currency } : {}),
    ...(extra.busy ? { busy: cut(extra.busy, 200) } : {}),
    ...(extra.error ? { error: cut(extra.error, 500) } : {}),
  };
}

export interface FarmRequest {
  id: string;
  kind: 'counts' | 'fill' | 'plan' | 'start';
  payload: { counts?: Record<string, number>; how?: FillHow; printerId?: string };
}
