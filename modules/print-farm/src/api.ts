import { sdk } from './runtime';

/**
 * The server half (apps/server/src/modules/print-farm.ts): the settings every desk shares, what
 * each farm desk reports, and requests to a desk.
 */

export interface PrintFarmConfig {
  target?: number;
  itemTargets?: Record<string, number>;
  hidden?: string[];
  order?: string[];
  addToStock?: boolean;
  /** Millimetres between parts on a plate. */
  spacing?: number;
}

export type PrinterState = 'offline' | 'idle' | 'busy' | 'printing' | 'paused' | 'finished' | 'failed';

export interface Printer {
  id: string;
  name: string;
  kind: 'bambu' | 'prusalink' | 'moonraker';
  state: PrinterState;
  progress?: number;
  remainingMin?: number;
  /** The plate's label ("Plate 3 · PLA Black · 12 parts"). */
  job?: string;
  jobId?: string;
  /** The printer's error, or what it waits for. */
  message?: string;
  /** The printer's own errors, with Bambu's lookup page where it has one. */
  errors?: { text: string; code?: string; level?: 'fatal' | 'serious' | 'common' | 'info'; url?: string }[];
  /** What is loaded, as the user named it. */
  filament?: string;
  nozzle?: number;
  bed?: number;
}

export interface Plate {
  id: string;
  label: string;
  printerId: string | null;
  filament: string;
  items: Record<string, number>;
  minutes?: number;
  /** Filament it takes (or took), and what that costs at its Sourcing material's price. */
  grams?: number;
  cost?: number;
  state: 'queued' | 'slicing' | 'sliced' | 'sending' | 'printing' | 'done' | 'failed';
  message?: string;
}

export interface Desk {
  deviceId: string;
  updatedAt: number;
  online: boolean;
  name: string;
  version?: string;
  email?: string;
  allowRemote: boolean;
  /** The currency the plates' costs are in. */
  currency?: string;
  printers: Printer[];
  plates: Plate[];
  /** Copies wanted per item. */
  counts: Record<string, number>;
  /** The items that have a model in this desk's library. */
  linked: string[];
  busy?: string;
  error?: string;
}

export interface FarmRequest {
  id: string;
  deviceId: string | null;
  kind: 'counts' | 'fill' | 'plan' | 'start';
  payload: { counts?: Record<string, number>; how?: FillHow; printerId?: string };
  status: 'pending' | 'taken' | 'done' | 'failed' | 'refused' | 'expired';
  result: string;
  takenBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export const getConfig = (): Promise<{ config: PrintFarmConfig; updatedAt: number }> => sdk().http.get<{ config: PrintFarmConfig; updatedAt: number }>('config');
/** Changes only the settings named; the rest stay as other devices left them. */
export const patchConfig = (patch: PrintFarmConfig): Promise<{ config: PrintFarmConfig; updatedAt: number }> => sdk().http.put<{ config: PrintFarmConfig; updatedAt: number }>('config', patch);
export const getDesks = (): Promise<{ now: number; desks: Desk[] }> => sdk().http.get<{ now: number; desks: Desk[] }>('status');
export const getRequests = (): Promise<{ requests: FarmRequest[] }> => sdk().http.get<{ requests: FarmRequest[] }>('requests');
/** How a desk fills the copies wanted: up to the targets, as the last event sold, or as the next is expected to. */
export type FillHow = 'target' | 'last-event' | 'forecast';
export const FILL_LABELS: Record<FillHow, string> = { target: 'Fill to target', 'last-event': 'Fill from last event', forecast: 'Fill from forecast' };

export const sendRequest = (
  body:
    | { kind: 'counts'; deviceId: string | null; counts: Record<string, number> }
    | { kind: 'fill'; deviceId: string | null; how: FillHow }
    | { kind: 'plan'; deviceId: string | null }
    | { kind: 'start'; deviceId: string | null; printerId?: string },
): Promise<{ request: FarmRequest }> =>
  sdk().http.post<{ request: FarmRequest }>('requests', body);

/** The stock key Zollify uses: "pid:vid", '' for a product without variants. */
export const stockKey = (pid: string, vid: string | null | undefined): string => `${pid}:${vid ?? ''}`;

/** An item's target: its own, else the main one - as Print Farm works it out. */
export const targetOf = (config: PrintFarmConfig, key: string): number => config.itemTargets?.[key] ?? config.target ?? 0;

/** Minutes as "35 min" or "2 h 05 min". */
export function minutes(min: number): string {
  const m = Math.max(0, Math.round(min));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
