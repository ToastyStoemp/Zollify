import type { CatalogRow, FillHow, PrinterState, Scene, Session, Settings, SlicerKind } from '../electron/shared';
import type { LinkPoll, LinkStart } from '../electron/zollify';
import type { MaterialAccess } from '../electron/cost';

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, never>, Record<string, never>, unknown>;
  export default component;
}

/** What a test slice gave. `ok` per setting: null when the slicer's output says nothing about settings (binary G-code). */
export interface TestSlice {
  file: string;
  seconds: number;
  minutes?: number;
  grams?: number;
  basics: Record<string, string>;
  checks: { key: string; asked: string; used: string | null; ok: boolean | null }[];
}

/** What the main process sends after every change and every few seconds. */
export interface FarmUpdate {
  settings: Settings;
  states: Record<string, PrinterState>;
  busy: string;
  error: string;
}

/** What electron/preload.cjs exposes. */
export interface PrintFarmApi {
  settings: { get(): Promise<Settings>; set(patch: Partial<Settings>): Promise<Settings> };
  /** The path of a dropped file, '' when it has none. */
  pathOf(file: File): string;
  pick: {
    exe(kind: SlicerKind): Promise<string | null>;
    profiles(multi: boolean): Promise<string[]>;
    models(): Promise<string[]>;
  };
  zollify: {
    resume(): Promise<Session | null>;
    login(input: { server: string; email: string; password: string; code?: string }): Promise<Session>;
    linkStart(server: string): Promise<LinkStart>;
    linkPoll(id: string, pollSecret: string): Promise<LinkPoll>;
    logout(): Promise<void>;
    catalog(): Promise<CatalogRow[]>;
  };
  printers: {
    /** Stores a printer's access code, password or API key ('' removes it). */
    setSecret(id: string, secret: string): Promise<Settings>;
    /** Checks the connection end to end; a line per thing found. */
    test(id: string): Promise<string[]>;
    /** Slices a 20 mm cube with its profiles and settings; what came out, and whether each setting was used. */
    testSlice(id: string): Promise<TestSlice>;
  };
  library: {
    /** Reads the files and adds them (or reads them again); an error per file that could not be read. */
    add(files: string[]): Promise<{ settings: Settings; errors: string[] }>;
    /** Per linked item: its picture (a data: URL) and the cost Zollify has for it now. */
    itemInfo(): Promise<Record<string, { image?: string; cost?: number }>>;
    /** Keeps a picture rendered for a model with no product picture. */
    setThumb(id: string, dataUrl: string): Promise<Settings>;
  };
  costs: {
    /** Writes each item's cost onto its product in Zollify; the items changed. */
    write(costs: { key: string; cost: number }[]): Promise<string[]>;
  };
  plates: {
    /** Plans the copies wanted again; plates not started go. */
    plan(): Promise<{ plates: number; unplaced: string[] }>;
    slice(id: string): Promise<void>;
    start(id: string): Promise<void>;
    /** The next plate on each free printer, or on one. */
    startNext(printerId?: string): Promise<{ started: number; errors: string[] }>;
    /** Says how a plate ended, when the printer could not tell. */
    mark(id: string, ok: boolean): Promise<Settings>;
    remove(id: string): Promise<Settings>;
    again(id: string): Promise<Settings>;
    /** Shows the sliced file in the file manager. */
    open(id: string): Promise<void>;
    /** This plate's own settings, once; a sliced plate goes back to the queue. */
    setSettings(id: string, settings: Record<string, string>): Promise<Settings>;
    /** Slices again, a step quicker each time, until the plate takes no more than `minutes`. */
    fitTime(id: string, minutes: number): Promise<{ fits: boolean; minutes: number; steps: string[] }>;
  };
  /** What the 3D preview draws. */
  scene: {
    plate(id: string): Promise<Scene>;
    model(id: string): Promise<Scene>;
  };
  materials: {
    /** Sourcing's materials with their stock and price, and the account's currency; `note` says why there are none. */
    list(): Promise<MaterialAccess>;
  };
  counts: {
    /** Sets each linked item's count to reach its target from Zollify's stock; the copies in all. */
    /** Fills the copies wanted up to the targets, from the last event, or from the forecast; the copies, and what it went by. */
    fill(how: FillHow): Promise<{ total: number; from: string }>;
  };
  farm: {
    state(): Promise<FarmUpdate>;
    /** Sends shared settings changed here, takes on what other devices set. */
    sync(): Promise<Settings>;
    /** Reads the printers now. */
    tick(): Promise<void>;
    onUpdate(cb: (u: FarmUpdate) => void): () => void;
  };
}

declare global {
  interface Window {
    printFarm: PrintFarmApi;
  }
}
