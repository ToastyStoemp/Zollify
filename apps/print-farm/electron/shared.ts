/** Types and pure helpers used by both the Electron main process and the renderer. */
import type { FilamentLink } from './cost.js';
import type { HistoryEntry } from './stats.js';

export type PrinterKind = 'bambu' | 'prusalink' | 'moonraker';
export type SlicerKind = 'orca' | 'bambu-studio' | 'prusaslicer';
export type Theme = 'system' | 'light' | 'dark';

export const PRINTER_KINDS: Record<PrinterKind, string> = { bambu: 'Bambu Lab (LAN mode)', prusalink: 'Prusa (PrusaLink)', moonraker: 'Klipper (Moonraker)' };
export const SLICERS: Record<SlicerKind, string> = { orca: 'OrcaSlicer', 'bambu-studio': 'Bambu Studio', prusaslicer: 'PrusaSlicer' };

/** A printer on the network, as set up on this computer. Its secret (access code, password, API key) is kept apart, encrypted. */
export interface PrinterConfig {
  id: string;
  name: string;
  kind: PrinterKind;
  /** IP or host name; Moonraker may carry a port ("192.168.1.20:7125"). */
  host: string;
  /** Bambu: the printer's serial number (Settings → Device on the printer). */
  serial: string;
  /** PrusaLink: the user name for HTTP digest ("maker"); empty with an API key. */
  user: string;
  /** Usable bed in mm. */
  bed: { x: number; y: number };
  /** Highest part it can print, mm. */
  height: number;
  /** Kept free along the bed's edges, mm. */
  margin: number;
  slicer: SlicerKind;
  /**
   * The slicer's profiles. OrcaSlicer and Bambu Studio: the printer (machine) and process JSON,
   * as exported from the slicer. PrusaSlicer: one or more .ini files (a config export).
   */
  profiles: string[];
  /** OrcaSlicer and Bambu Studio: the filament JSON. PrusaSlicer: an optional filament .ini. */
  filamentProfile: string;
  /** What is loaded now, as you name it ("PLA Black"). Plates only go to printers with their filament loaded, when any has it. */
  filament: string;
  /** Bambu: the AMS slot to print from (0-15), or null for the external spool. */
  amsSlot: number | null;
  /** PrusaLink: where files go ("usb"). */
  storage: string;
  /** Further arguments for the slicer, as typed (space-separated, quotes allowed). */
  extraArgs: string;
  /** What an hour of this printer costs (power, wear, its share of the machine), in the account currency; for the cost per copy. */
  hourlyRate?: number;
  /** Slicer settings this printer needs over its profiles (its purge volumes, its bed type), by the slicer's own keys. */
  settings: Record<string, string>;
  enabled: boolean;
  /** Set when a secret is stored for it; the secret itself never reaches the window. */
  hasSecret?: boolean;
}

/** A model in the library: a file on this computer, linked to a Zollify product or variant (or not). */
export interface Model {
  id: string;
  name: string;
  file: string;
  /** The stock key ("productId:variantId") a print adds to; null for a model not sold as such. */
  item: string | null;
  /** The filament it prints in ("PLA Black"); plates hold one filament. '' prints in whatever is loaded. */
  filament: string;
  /** Copies one print of the file makes (a 3MF of a set of four: 4). */
  yield: number;
  /** Its size as it lies in the file, mm. */
  size: { x: number; y: number; z: number };
  /** mm³, for a time estimate until it has been sliced. */
  volume: number;
  /** May turn by 90° on the plate to fit more. */
  rotate: boolean;
  /** Slicer settings this model needs over the printer's (more walls, supports, another infill). Its plates hold only models with the same. */
  settings?: Record<string, string>;
  /** Its picture when it is linked to no product with one: rendered from the mesh (a small data: URL). */
  thumb?: string;
  /** Minutes one print takes, learned from sliced plates. */
  minutes?: number;
  /** Grams of filament one print takes, learned from sliced plates. */
  grams?: number;
}

/** One print of a model on a plate. x, y: the corner of its footprint on the bed (mm, after the margin). */
export interface PlatePart {
  modelId: string;
  x: number;
  y: number;
  /** Turned 90° about Z. */
  rot: boolean;
  /** Its footprint on the bed, after turning. */
  w: number;
  h: number;
}

/**
 * auto: a plate of its own for each model that fills one, leftovers of models that print about
 * as long together; model: one model per plate; filament: any models of one filament together.
 */
export type PlateGrouping = 'auto' | 'model' | 'filament';

/** How the copies wanted are filled: up to the targets, as the last event sold, or as the next is expected to. */
export type FillHow = 'target' | 'last-event' | 'forecast';

export type PlateState = 'queued' | 'slicing' | 'sliced' | 'sending' | 'printing' | 'check' | 'done' | 'failed';

export interface Plate {
  id: string;
  /** Plate 1, 2...: the run's numbering, as it shows. */
  n: number;
  printerId: string;
  filament: string;
  parts: PlatePart[];
  /** Copies per demand key it makes. */
  items: Record<string, number>;
  /** Of those, the copies over what was wanted, added to fill the plate. */
  extra?: Record<string, number>;
  state: PlateState;
  /** Minutes, the planner's guess until sliced, the slicer's after. */
  minutes: number;
  grams?: number;
  /** The sliced file. */
  file?: string;
  /** The name it has on the printer, to know its job. */
  jobName?: string;
  message?: string;
  startedAt?: number;
  endedAt?: number;
  /** Its copies went into Zollify's stock. */
  counted?: boolean;
  /** Settings for this plate only, over the printer's and the model's: a one-time change, e.g. to make it quicker. */
  settings?: Record<string, string>;
  /** What the last slice used of the settings that trade quality for time (layer height, infill, walls). */
  slicedWith?: Record<string, string>;
  /** Minutes the plate took when sliced without its own settings, to show what they changed. */
  baseMinutes?: number;
  /** How far the printer got, as last seen (for what a failed plate used). */
  progress?: number;
  /**
   * Its filament off Sourcing: "pending" once it ended with a material linked, "logged" once
   * Zollify took it, "none" when there was nothing to take (no material, or it never started).
   */
  usage?: 'pending' | 'logged' | 'none';
  /** Grams it took off the material (all of them, or as far as a failed plate got). */
  usedGrams?: number;
  /** What those grams cost, at the material's price when it was logged. */
  cost?: number;
}

/** One sellable item of the catalogue, keyed like the inventory ("pid:vid", '' for no variant). */
export interface CatalogRow {
  key: string;
  productId: string;
  variantId: string;
  title: string;
  variant: string;
  sku: string;
  onHand: number;
}

/** What the 3D preview draws: the bed, each model's mesh once, and each part's 3MF transform. */
export interface Scene {
  title: string;
  bed: { x: number; y: number };
  margin: number;
  meshes: { id: string; name: string; positions: Float32Array; indices: Uint32Array }[];
  parts: { modelId: string; matrix: number[] }[];
}

export interface Session {
  accountId: string;
  email: string;
}

/** A printer as it is now, read over the network. */
export type PrinterStateName = 'offline' | 'idle' | 'busy' | 'printing' | 'paused' | 'finished' | 'failed';
/** An error or warning as the printer reports it, in words where it gives some. */
export interface PrinterError {
  /** The printer's own code ("0700_2000_0002_0001", "0300_400C"), when it has one. */
  code?: string;
  text: string;
  level?: 'fatal' | 'serious' | 'common' | 'info';
  /** Where the maker explains it. */
  url?: string;
}

export interface PrinterState {
  state: PrinterStateName;
  /** What is wrong, as the printer says it; the first one is also `message`. */
  errors?: PrinterError[];
  progress?: number;
  remainingMin?: number;
  /** The file it prints or printed last, as the printer names it. */
  job?: string;
  message?: string;
  nozzle?: number;
  bed?: number;
}

export interface Settings {
  server: string;
  deviceId: string;
  theme: Theme;
  /** Where each slicer's executable is ('' not set). */
  slicers: Record<SlicerKind, string>;
  printers: PrinterConfig[];
  /** Per account: the library. */
  models: Record<string, Model[]>;
  /** Per account: the plates planned and printed. */
  plates: Record<string, Plate[]>;
  /** Per account: copies wanted per demand key. */
  counts: Record<string, Record<string, number>>;
  /** Stock to print up to, when an item has no target of its own. */
  target: number;
  itemTargets: Record<string, Record<string, number>>;
  /** Per account: items printed elsewhere, out of the fills and plans. */
  hidden: Record<string, string[]>;
  /** Per account: demand keys in the order they matter (first first). */
  order: Record<string, string[]>;
  /** Count finished copies into Zollify's stock. */
  addToStock: boolean;
  /** mm between parts on a plate. */
  spacing: number;
  /** How models share plates: see PlateGrouping. */
  groupBy: PlateGrouping;
  /** Auto: models share a plate when their prints take within this many times as long. */
  mixWithin: number;
  /** A one-model plate with room left is filled with more of that model. */
  fillPlates: boolean;
  /** Starting plates and setting counts when asked from Zollify. */
  allowRemote: boolean;
  /** Per account: what became of each plate, for the failure rates (stats.ts). */
  history: Record<string, HistoryEntry[]>;
  /** Per account: per filament (filamentKey), the Sourcing material it comes off. */
  filamentMaterials: Record<string, Record<string, FilamentLink>>;
}

/** The demand key of a model: its stock key, or its own for a model not linked to an item. */
export const demandKey = (m: Pick<Model, 'id' | 'item'>): string => m.item ?? `model:${m.id}`;
export const stockKey = (pid: string, vid: string | null | undefined): string => `${pid}:${vid ?? ''}`;
export const isStockKey = (key: string): boolean => !key.startsWith('model:');

/** Rough minutes for one print of a model never sliced: a few minutes plus some per cm³. */
export const guessMinutes = (m: Pick<Model, 'volume' | 'minutes'>): number => m.minutes ?? Math.round(3 + (m.volume / 1000) * 4);

/** Prints of a model needed for `copies` copies. */
export const printsFor = (copies: number, yieldPer: number): number => Math.ceil(Math.max(0, copies) / Math.max(1, yieldPer));

/** Copies to reach the target from what is on hand (0 when there already). */
export function toTarget(onHand: number, target: number): number {
  return Math.max(0, Math.floor(target) - Math.max(0, Math.floor(onHand)));
}

/** "1 h 05 min", "40 min". */
export function duration(min: number): string {
  const m = Math.max(0, Math.round(min));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Splits extra arguments as a shell would: words, with "quoted parts" (anywhere in a word) kept together. */
export function splitArgs(s: string): string[] {
  return [...(s ?? '').matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
}

export const newPrinter = (id: string): PrinterConfig => ({
  id,
  name: 'New printer',
  kind: 'bambu',
  host: '',
  serial: '',
  user: 'maker',
  bed: { x: 256, y: 256 },
  height: 250,
  margin: 5,
  slicer: 'orca',
  profiles: [],
  filamentProfile: '',
  filament: '',
  amsSlot: null,
  storage: 'usb',
  extraArgs: '',
  settings: {},
  enabled: true,
});

/** Same filament, by name, ignoring case and spaces at the ends. */
export const sameFilament = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
