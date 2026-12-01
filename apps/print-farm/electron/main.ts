import { BrowserWindow, app, dialog, ipcMain, nativeTheme, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filamentKey, plateGrams, pricePerGram, wastedGrams, type FilamentLink, type MaterialAccess } from './cost.js';
import type { FillHow } from './shared.js';
import { followPlate, sharedOf, statusReport, withShared, type FarmRequest, type SharedConfig } from './farm.js';
import { cubeMesh, loadMesh, modelInfo, MODEL_EXTENSIONS, type Mesh } from './mesh.js';
import { PLATE_OVERHEAD_MIN, planPlates, plateLabel } from './plan.js';
import { driverFor, jobFileName, type PrinterDriver } from './printers.js';
import { DEFAULT_PATHS, findSlicer, slice } from './slicer.js';
import { demandKey, guessMinutes, isStockKey, toTarget, type Model, type Scene, type Plate, type PrinterConfig, type PrinterState, type Settings, type SlicerKind } from './shared.js';
import { family, layered, SPEED_KEYS, speedUpSteps, validKey, type Overrides } from './settings.js';
import { historyEntry, recordOutcome } from './stats.js';
import { Store } from './store.js';
import { partTransform, plate3mf } from './threemf.js';
import { Zollify, ZollifyError, type LoginInput } from './zollify.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const store = new Store(join(app.getPath('userData'), 'print-farm.json'));
for (const k of Object.keys(store.data.slicers) as SlicerKind[]) if (!store.data.slicers[k]) store.data.slicers[k] = findSlicer(k);
const platesDir = join(app.getPath('userData'), 'plates');

/** A secret as stored: safeStorage's ciphertext (base64) when `encrypted`, else as it is. */
function readSecret(value: string | undefined, encrypted: boolean | undefined): string {
  if (!value) return '';
  if (!encrypted) return value;
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'));
  } catch {
    return '';
  }
}
function sealSecret(secret: string): { value: string; encrypted: boolean } {
  const encrypted = !!secret && safeStorage.isEncryptionAvailable();
  return { value: encrypted ? safeStorage.encryptString(secret).toString('base64') : secret, encrypted };
}
function writeRefresh(token: string): void {
  const { value, encrypted } = sealSecret(token);
  store.data.refreshToken = value;
  store.data.refreshEncrypted = encrypted;
  store.save();
}
const printerSecret = (id: string): string => readSecret(store.data.secrets?.[id]?.value, store.data.secrets?.[id]?.encrypted);

/** IPC errors reach the renderer as a message only, so a 2FA prompt travels as a prefix. */
const fail = (err: unknown): never => {
  if (err instanceof ZollifyError && err.needs2fa) throw new Error(`2FA:${err.message}`);
  throw new Error(err instanceof Error ? err.message : String(err));
};
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'Zollify Print Farm',
    webPreferences: { preload: join(here, '..', 'electron', 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  // Links (a printer error's page) open in the browser, never in the app's own window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  void win.loadFile(join(here, '..', 'dist', 'index.html'));
  return win;
}

void app.whenReady().then(() => {
  const zollify = new Zollify(store.data.server, readSecret(store.data.refreshToken, store.data.refreshEncrypted), store.data.deviceId, writeRefresh);
  const owner = (e: Electron.IpcMainInvokeEvent): BrowserWindow => BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]!;
  nativeTheme.themeSource = store.data.theme;

  const account = (): string => {
    const a = zollify.session?.accountId;
    if (!a) throw new Error('Sign in to Zollify first.');
    return a;
  };
  const models = (): Model[] => (store.data.models[account()] ??= []);
  const plates = (): Plate[] => (store.data.plates[account()] ??= []);
  const counts = (): Record<string, number> => (store.data.counts[account()] ??= {});

  // ── What the window sees: the settings, the printers' states, what the farm is busy with ──
  const states: Record<string, PrinterState> = {};
  let busy = '';
  let lastError = '';
  /** Zollify's Print Farm module is off for the account, or this server has none: not asked again until the next sign-in. */
  let farmOff = false;
  const update = (): void => {
    const payload = { settings: store.settings(), states, busy, error: lastError };
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('farm:update', payload);
  };
  const saved = (): Settings => {
    store.save();
    update();
    return store.settings();
  };

  ipcMain.handle('settings:get', (): Settings => store.settings());
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>): Settings => {
    Object.assign(store.data, patch);
    if (patch.theme) nativeTheme.themeSource = patch.theme;
    if (patch.printers) refreshDrivers();
    pushShared(patch);
    return saved();
  });
  ipcMain.handle('farm:state', () => ({ settings: store.settings(), states, busy, error: lastError }));

  // ── Printers: one driver per printer, made again when its set-up or secret changes ──
  const drivers = new Map<string, { sig: string; driver: PrinterDriver }>();
  function refreshDrivers(): void {
    const ids = new Set(store.data.printers.map((p) => p.id));
    for (const [id, d] of drivers) {
      if (!ids.has(id)) {
        d.driver.close();
        drivers.delete(id);
        delete states[id];
      }
    }
    for (const p of store.data.printers) {
      const secret = printerSecret(p.id);
      const sig = JSON.stringify([p.kind, p.host, p.serial, p.user, p.storage, p.amsSlot, p.name, p.enabled, secret]);
      const had = drivers.get(p.id);
      if (had?.sig === sig) continue;
      had?.driver.close();
      if (!p.enabled || !p.host.trim()) {
        drivers.delete(p.id);
        states[p.id] = { state: 'offline', message: p.enabled ? 'No address set' : 'Switched off here' };
        continue;
      }
      drivers.set(p.id, { sig, driver: driverFor(p, secret) });
    }
  }
  ipcMain.handle('printer:setSecret', (_e, id: string, secret: string): Settings => {
    const s = String(secret ?? '');
    store.data.secrets = { ...store.data.secrets, [id]: sealSecret(s) };
    if (!s) delete store.data.secrets[id];
    refreshDrivers();
    return saved();
  });
  // ── Trying a printer: the connection end to end, and a test slice with its profiles and settings ──
  ipcMain.handle('printer:test', async (_e, id: string): Promise<string[]> => {
    const p = store.data.printers.find((x) => x.id === id);
    if (!p) return fail(new Error('That printer is gone.'));
    if (!p.host.trim()) return fail(new Error('Set its address first.'));
    // The farm's own connection when it has one (Bambu printers take few MQTT clients at once); else one for the test.
    const own = drivers.get(p.id)?.driver;
    const d = own ?? driverFor(p, printerSecret(p.id));
    try {
      // Bambu answers over MQTT a moment after connecting.
      if (p.kind === 'bambu') for (let i = 0; i < 20 && (await d.status()).state === 'offline'; i++) await new Promise((r) => setTimeout(r, 500));
      return await d.test();
    } catch (err) {
      return fail(err);
    } finally {
      if (d !== own) d.close();
    }
  });
  /**
   * Slices a 20 mm cube in the middle of the bed with the printer's profiles and settings, and says
   * what came out: the time and filament, and for each of its settings whether the slicer used it.
   */
  ipcMain.handle('printer:testSlice', async (_e, id: string) => {
    const p = store.data.printers.find((x) => x.id === id);
    if (!p) return fail(new Error('That printer is gone.'));
    try {
      const dir = join(app.getPath('userData'), 'tests');
      await mkdir(dir, { recursive: true });
      const out = `test-${p.id.slice(0, 8)}`;
      const cube = cubeMesh(20);
      const input = join(dir, `${out}.3mf`);
      await writeFile(input, plate3mf([{ modelId: 'cube', x: p.bed.x / 2 - 10, y: p.bed.y / 2 - 10, rot: false, w: 20, h: 20 }], new Map([['cube', { name: 'Test cube', mesh: cube }]])));
      const wanted = layered(p.settings);
      const started = Date.now();
      const r = await slice(store.data.slicers[p.slicer], p, input, dir, out, wanted);
      const used = r.settings ?? {};
      const keys = SPEED_KEYS[family(p.slicer)];
      return {
        file: r.file,
        seconds: Math.round((Date.now() - started) / 1000),
        minutes: r.minutes,
        grams: r.grams,
        basics: Object.fromEntries([keys.layer, keys.infill, keys.walls, 'nozzle_diameter'].filter((k) => used[k] !== undefined).map((k) => [k, used[k]!])),
        // A setting counts as taken when the slicer's value reads the same (numbers compared as numbers).
        checks: Object.entries(wanted).map(([key, asked]) => {
          const got = used[key];
          const same = got !== undefined && (got === asked || (parseFloat(got) === parseFloat(asked) && !Number.isNaN(parseFloat(asked))));
          return { key, asked, used: got ?? null, ok: Object.keys(used).length ? same : null };
        }),
      };
    } catch (err) {
      return fail(err);
    }
  });
  ipcMain.handle('pick:exe', async (e, kind: SlicerKind) => {
    const r = await dialog.showOpenDialog(owner(e), { properties: ['openFile'], title: `Where is ${kind}?`, defaultPath: DEFAULT_PATHS[kind]?.[0] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('pick:profiles', async (e, multi: boolean) => {
    const r = await dialog.showOpenDialog(owner(e), { properties: multi ? ['openFile', 'multiSelections'] : ['openFile'], title: 'Slicer profiles', filters: [{ name: 'Slicer profiles', extensions: ['json', 'ini'] }] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('pick:models', async (e) => {
    const r = await dialog.showOpenDialog(owner(e), { properties: ['openFile', 'multiSelections'], filters: [{ name: '3D models', extensions: [...MODEL_EXTENSIONS] }] });
    return r.canceled ? [] : r.filePaths;
  });

  // ── The library ──
  /** Reads each file and adds it; a file already in the library is read again (its size may have changed). Errors per file. */
  ipcMain.handle('library:add', async (_e, files: string[]): Promise<{ settings: Settings; errors: string[] }> => {
    const errors: string[] = [];
    for (const file of files) {
      try {
        const info = modelInfo(await loadMesh(file));
        meshCache.delete(file);
        const had = models().find((m) => m.file === file);
        if (had) Object.assign(had, { size: info.size, volume: info.volume });
        else models().push({ id: randomUUID(), name: basename(file, extname(file)), file, item: null, filament: '', yield: 1, size: info.size, volume: info.volume, rotate: true });
      } catch (err) {
        errors.push(`${basename(file)}: ${message(err)}`);
      }
    }
    return { settings: saved(), errors };
  });
  const meshCache = new Map<string, Mesh>();
  const meshOf = async (file: string): Promise<Mesh> => {
    let m = meshCache.get(file);
    if (!m) {
      m = await loadMesh(file);
      meshCache.set(file, m);
    }
    return m;
  };

  // ── Plates ──
  /** Copies already on plates being printed: the plan leaves them out. */
  const inPrint = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of plates()) if (['slicing', 'sending', 'printing', 'check'].includes(p.state)) for (const [k, n] of Object.entries(p.items)) out[k] = (out[k] ?? 0) + n;
    return out;
  };
  /** Plans the copies wanted again: plates not started yet go, new ones come. */
  async function plan(): Promise<{ plates: number; unplaced: string[] }> {
    const acc = account();
    const keep = plates().filter((p) => !['queued', 'sliced', 'failed'].includes(p.state));
    const gone = plates().filter((p) => !keep.includes(p));
    for (const p of gone) if (p.file) await rm(p.file, { force: true }).catch(() => {});
    const hidden = new Set(store.data.hidden[acc] ?? []);
    const printing = inPrint();
    const want: Record<string, number> = {};
    for (const [k, n] of Object.entries(counts())) if (!hidden.has(k)) want[k] = Math.max(0, n - (printing[k] ?? 0));
    const load: Record<string, number> = {};
    for (const p of keep) if (p.state !== 'done') load[p.printerId] = (load[p.printerId] ?? 0) + p.minutes;
    const res = planPlates({
      models: models(),
      counts: want,
      printers: store.data.printers,
      spacing: store.data.spacing,
      groupBy: store.data.groupBy,
      fill: store.data.fillPlates,
      mixWithin: store.data.mixWithin,
      order: store.data.order[acc] ?? [],
      load,
      firstN: keep.reduce((n, p) => Math.max(n, p.n), 0) + 1,
    });
    store.data.plates[acc] = [...keep, ...res.plates.map((p) => ({ ...p, id: randomUUID() }))];
    saved();
    const name = (id: string): string => models().find((m) => m.id === id)?.name ?? id;
    return { plates: res.plates.length, unplaced: res.unplaced.map((u) => `${name(u.modelId)} (${u.prints}): ${u.reason}`) };
  }
  ipcMain.handle('plates:plan', () => plan().catch(fail));

  /** Sets what one print of each model on a sliced plate takes, from the slicer's figures. */
  function learn(plate: Plate, minutes?: number, grams?: number): void {
    const parts = plate.parts.map((p) => models().find((m) => m.id === p.modelId)).filter((m): m is Model => !!m);
    const guess = parts.reduce((n, m) => n + guessMinutes(m), 0) || 1;
    for (const m of new Set(parts)) {
      const share = parts.filter((x) => x === m).length;
      const weight = (guessMinutes(m) * share) / guess;
      if (minutes) {
        const each = Math.max(1, ((minutes - PLATE_OVERHEAD_MIN) * weight) / share);
        m.minutes = Math.round(m.minutes ? (m.minutes + each) / 2 : each);
      }
      if (grams) {
        const each = (grams * weight) / share;
        m.grams = Math.round((m.grams ? (m.grams + each) / 2 : each) * 10) / 10;
      }
    }
  }
  const plateById = (id: string): Plate => {
    const p = plates().find((x) => x.id === id);
    if (!p) throw new Error('That plate is gone: plan again.');
    return p;
  };
  const printerOf = (p: Plate): PrinterConfig => {
    const pr = store.data.printers.find((x) => x.id === p.printerId);
    if (!pr) throw new Error(`Plate ${p.n}'s printer is no longer set up: plan again.`);
    return pr;
  };
  async function slicePlate(id: string): Promise<void> {
    const plate = plateById(id);
    const printer = printerOf(plate);
    plate.state = 'slicing';
    plate.message = undefined;
    busy = `Slicing ${plateLabel(plate)}`;
    saved();
    try {
      const meshes = new Map<string, { name: string; mesh: Mesh }>();
      for (const part of plate.parts) {
        if (meshes.has(part.modelId)) continue;
        const m = models().find((x) => x.id === part.modelId);
        if (!m) throw new Error('A model on this plate left the library: plan again.');
        meshes.set(m.id, { name: m.name, mesh: await meshOf(m.file) });
      }
      const dir = join(platesDir, account());
      await mkdir(dir, { recursive: true });
      const out = `plate${plate.n}-${plate.id.slice(0, 6)}`;
      const input = join(dir, `${out}.3mf`);
      await writeFile(input, plate3mf(plate.parts, meshes));
      // The printer's settings, then the model's (a plate's models all have the same), then this plate's own.
      const model = models().find((x) => x.id === plate.parts[0]?.modelId);
      const settings = layered(printer.settings, model?.settings, plate.settings);
      const sliced = await slice(store.data.slicers[printer.slicer], printer, input, dir, out, settings);
      plate.file = sliced.file;
      if (sliced.minutes) plate.minutes = sliced.minutes;
      if (sliced.grams) plate.grams = Math.round(sliced.grams * 10) / 10;
      const keys = [...Object.values(SPEED_KEYS[family(printer.slicer)]), 'nozzle_diameter'];
      plate.slicedWith = Object.fromEntries(keys.filter((k) => sliced.settings?.[k] !== undefined).map((k) => [k, sliced.settings![k]!]));
      // A plate with settings of its own says nothing about what a model usually takes.
      if (!Object.keys(plate.settings ?? {}).length) {
        learn(plate, sliced.minutes, sliced.grams);
        plate.baseMinutes = sliced.minutes;
      }
      plate.state = 'sliced';
    } catch (err) {
      plate.state = 'failed';
      plate.message = message(err);
      throw err;
    } finally {
      busy = '';
      saved();
    }
  }
  ipcMain.handle('plates:slice', (_e, id: string) => slicePlate(id).catch(fail));

  // ── One plate's own settings: a one-time change, gone when the plate is planned again ──
  const editable = (p: Plate): void => {
    if (!['queued', 'sliced', 'failed'].includes(p.state)) throw new Error('This plate is on its printer: its settings can no longer change.');
  };
  /** Sets the plate's own settings; a sliced plate goes back to the queue, to be sliced with them. */
  async function setPlateSettings(p: Plate, settings: Overrides): Promise<void> {
    editable(p);
    const clean = Object.fromEntries(Object.entries(settings).map(([k, v]): [string, string] => [k.trim(), String(v).trim()]).filter(([k, v]) => validKey(k) && v));
    p.settings = Object.keys(clean).length ? clean : undefined;
    if (p.file) await rm(p.file, { force: true }).catch(() => {});
    Object.assign(p, { state: 'queued', file: undefined, message: undefined });
  }
  ipcMain.handle('plates:setSettings', async (_e, id: string, settings: Overrides) => {
    await setPlateSettings(plateById(id), settings ?? {}).catch(fail);
    return saved();
  });
  /**
   * Makes a plate take no longer than `target` minutes, for this once: sliced again with less
   * infill, then thicker layers, then a wall fewer, then thicker layers still, until it fits. It
   * keeps the first step that fits, or the quickest when none does; Reset takes it back.
   */
  ipcMain.handle('plates:fitTime', async (_e, id: string, target: number): Promise<{ fits: boolean; minutes: number; steps: string[] }> => {
    try {
      const plate = plateById(id);
      editable(plate);
      const printer = printerOf(plate);
      if (plate.state !== 'sliced' || !plate.slicedWith) await slicePlate(id);
      const now = plateById(id);
      if (now.minutes <= target) return { fits: true, minutes: now.minutes, steps: [] };
      const base = now.settings ?? {};
      const nozzle = parseFloat(now.slicedWith?.nozzle_diameter ?? '') || 0.4;
      const steps = speedUpSteps(printer.slicer, { ...now.slicedWith, ...base }, nozzle);
      if (!steps.length) return { fits: false, minutes: now.minutes, steps: [] };
      const tried: string[] = [];
      for (const step of steps) {
        tried.push(step.label);
        await setPlateSettings(plateById(id), layered(base, step.settings));
        saved();
        await slicePlate(id);
        const p = plateById(id);
        if (p.minutes <= target) return { fits: true, minutes: p.minutes, steps: tried };
      }
      return { fits: false, minutes: plateById(id).minutes, steps: tried };
    } catch (err) {
      return fail(err);
    } finally {
      saved();
    }
  });

  /** Whether a printer can take a new plate: on, not printing, and no plate of ours on it. */
  const free = (printerId: string): boolean => {
    const s = states[printerId]?.state;
    return (s === 'idle' || s === 'finished' || s === 'failed') && !plates().some((p) => p.printerId === printerId && ['sending', 'printing', 'check'].includes(p.state));
  };
  async function startPlate(id: string): Promise<void> {
    let plate = plateById(id);
    const printer = printerOf(plate);
    if (!free(printer.id)) throw new Error(`${printer.name} is not free: ${states[printer.id]?.state ?? 'offline'}.`);
    if (plate.state !== 'sliced' || !plate.file) await slicePlate(id);
    plate = plateById(id);
    const d = drivers.get(printer.id);
    if (!d) throw new Error(`${printer.name} is not connected.`);
    const name = jobFileName(plate.n, plate.id, plate.file!);
    plate.state = 'sending';
    plate.jobName = name;
    plate.startedAt = Date.now();
    plate.message = undefined;
    saved();
    try {
      await d.driver.print(plate.file!, name);
    } catch (err) {
      plate.state = 'failed';
      plate.message = message(err);
      saved();
      throw err;
    }
  }
  ipcMain.handle('plates:start', (_e, id: string) => startPlate(id).catch(fail));
  /** Starts the next plate on each free printer (or on one); how many started, and why others didn't. */
  async function startNext(printerId?: string): Promise<{ started: number; errors: string[] }> {
    let started = 0;
    const errors: string[] = [];
    for (const pr of store.data.printers.filter((p) => p.enabled && (!printerId || p.id === printerId))) {
      if (!free(pr.id)) continue;
      const next = plates().find((p) => p.printerId === pr.id && (p.state === 'queued' || p.state === 'sliced'));
      if (!next) continue;
      try {
        await startPlate(next.id);
        started++;
      } catch (err) {
        errors.push(`${pr.name}: ${message(err)}`);
      }
    }
    return { started, errors };
  }
  ipcMain.handle('plates:startNext', (_e, printerId?: string) => startNext(printerId).catch(fail));

  /** A plate finished: its copies come off the counts and, when set, go into the stock. */
  function finish(plate: Plate, ok: boolean, why?: string): void {
    plate.state = ok ? 'done' : 'failed';
    plate.endedAt = Date.now();
    plate.message = why;
    // Its filament comes off its material: all of it, or as far as a failed plate got.
    plate.usage = links()[filamentKey(plate.filament)] && (ok || (plate.progress ?? 0) > 0) ? 'pending' : 'none';
    if (ok) {
      const c = counts();
      for (const [k, n] of Object.entries(plate.items)) c[k] = Math.max(0, (c[k] ?? 0) - n);
      plate.counted = !store.data.addToStock || !Object.keys(plate.items).some(isStockKey);
    }
    remember(plate);
  }
  /** Keeps what became of a plate, for the failure rates; again once its filament is logged (grams, cost). */
  function remember(plate: Plate): void {
    if (plate.state !== 'done' && plate.state !== 'failed') return;
    const acc = account();
    store.data.history[acc] = recordOutcome(store.data.history[acc] ?? [], historyEntry(plate, plate.state === 'done', plate.endedAt ?? Date.now()));
  }
  ipcMain.handle('plates:mark', (_e, id: string, ok: boolean) => {
    finish(plateById(id), !!ok, ok ? undefined : 'Marked as failed.');
    void countStock();
    return saved();
  });
  ipcMain.handle('plates:remove', async (_e, id: string) => {
    const p = plateById(id);
    if (['sending', 'printing'].includes(p.state)) throw new Error('That plate is on a printer: mark it done or failed first.');
    if (p.file) await rm(p.file, { force: true }).catch(() => {});
    store.data.plates[account()] = plates().filter((x) => x !== p);
    return saved();
  });
  /** Puts a failed or done plate back in the queue, to print the same again. */
  ipcMain.handle('plates:again', (_e, id: string) => {
    const p = plateById(id);
    if (!['failed', 'done'].includes(p.state)) throw new Error('Only a failed or done plate can go again.');
    Object.assign(p, { state: p.file ? 'sliced' : 'queued', message: undefined, jobName: undefined, startedAt: undefined, endedAt: undefined, counted: undefined, progress: undefined, usage: undefined, usedGrams: undefined, cost: undefined });
    return saved();
  });
  // ── 3D preview: the meshes, and where each part goes, as the slicer will get them ──
  async function sceneOf(bed: { x: number; y: number }, margin: number, title: string, parts: { modelId: string; x: number; y: number; rot: boolean }[]): Promise<Scene> {
    const meshes: Scene['meshes'] = [];
    for (const id of new Set(parts.map((p) => p.modelId))) {
      const m = models().find((x) => x.id === id);
      if (!m) throw new Error('A model on this plate left the library: plan again.');
      const mesh = await meshOf(m.file);
      meshes.push({ id, name: m.name, positions: mesh.positions, indices: mesh.indices });
    }
    const byId = new Map(meshes.map((m) => [m.id, m]));
    return { title, bed, margin, meshes, parts: parts.map((p) => ({ modelId: p.modelId, matrix: partTransform(byId.get(p.modelId)!, p) })) };
  }
  ipcMain.handle('scene:plate', async (_e, id: string) => {
    const p = plateById(id);
    const printer = store.data.printers.find((x) => x.id === p.printerId);
    return sceneOf(printer?.bed ?? { x: 256, y: 256 }, printer?.margin ?? 0, `${plateLabel(p)}${printer ? ` · ${printer.name}` : ''}`, p.parts).catch(fail);
  });
  /** One model in the middle of the first printer's bed (or a bed just big enough). */
  ipcMain.handle('scene:model', async (_e, id: string) => {
    const m = models().find((x) => x.id === id);
    if (!m) return fail(new Error('That model is gone.'));
    const printer = store.data.printers.find((p) => p.enabled) ?? store.data.printers[0];
    const bed = printer && printer.bed.x >= m.size.x && printer.bed.y >= m.size.y ? printer.bed : { x: Math.ceil(m.size.x + 20), y: Math.ceil(m.size.y + 20) };
    return sceneOf(bed, printer?.margin ?? 0, m.name, [{ modelId: m.id, x: (bed.x - m.size.x) / 2, y: (bed.y - m.size.y) / 2, rot: false }]).catch(fail);
  });
  ipcMain.handle('plates:open', (_e, id: string) => {
    const p = plateById(id);
    return p.file ? shell.showItemInFolder(p.file) : undefined;
  });

  /** Copies of finished plates not in the stock yet go there: added onto Zollify's count as it is now. */
  let counting = false;
  async function countStock(): Promise<void> {
    if (counting || !zollify.session) return;
    counting = true;
    try {
      for (const p of plates().filter((x) => x.state === 'done' && !x.counted)) {
        const items = Object.entries(p.items)
          .filter(([k]) => isStockKey(k))
          .map(([k, n]) => {
            const i = k.indexOf(':');
            return { productId: k.slice(0, i), variantId: k.slice(i + 1), add: n };
          });
        try {
          await zollify.addOnHand(items);
          p.counted = true;
        } catch (err) {
          p.message = `Not in the stock yet: ${message(err)}`;
        }
      }
    } finally {
      counting = false;
      saved();
    }
  }

  /**
   * Fills the copies wanted for each linked item (hidden ones left alone):
   * - target: what it takes to reach its target from Zollify's stock;
   * - last-event: what the last closed event sold of it (0 for what it sold none of);
   * - forecast: what the next event is expected to sell of it (Print Desk's forecast: sales per
   *   event day over the last year, times the next event's days), less what is on hand.
   * The copies in all, and what the fill went by.
   */
  async function fill(how: FillHow): Promise<{ total: number; from: string }> {
    const acc = account();
    const rows = new Map((await zollify.catalog()).map((r) => [r.key, r.onHand]));
    const hidden = new Set(store.data.hidden[acc] ?? []);
    const keys = [...new Set(models().map((m) => m.item).filter((k): k is string => !!k && !hidden.has(k)))];
    let want: (k: string) => number;
    let from: string;
    if (how === 'target') {
      const targets = store.data.itemTargets[acc] ?? {};
      want = (k) => toTarget(rows.get(k) ?? 0, targets[k] ?? store.data.target);
      from = 'the targets';
    } else if (how === 'last-event') {
      const last = await zollify.lastEventSold();
      if (!last) throw new Error('No event is closed yet in Zollify: nothing to fill from.');
      want = (k) => Math.max(0, Math.round(last.sold[k] ?? 0));
      from = `what ${last.event.name || 'the last event'} sold`;
    } else {
      const d = new Date();
      const f = await zollify.forecast(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
      want = (k) => Math.max(0, Math.ceil((f.perDay[k] ?? 0) * f.horizonDays) - Math.max(0, rows.get(k) ?? 0));
      from = f.event ? `the forecast for ${f.event.name} (${f.event.days} ${f.event.days === 1 ? 'day' : 'days'})` : `the forecast for an average event (${Math.round(f.horizonDays * 10) / 10} days)`;
    }
    const c = counts();
    let total = 0;
    for (const k of keys) {
      c[k] = want(k);
      total += c[k];
    }
    saved();
    return { total, from };
  }
  ipcMain.handle('counts:fill', (_e, how: FillHow) => fill(how).catch(fail));

  // ── Pictures and costs of the linked items, and writing the cost per copy back ──
  ipcMain.handle('library:itemInfo', () => {
    const keys = [...new Set(models().map((m) => m.item).filter((k): k is string => !!k))];
    return zollify.itemInfo(keys).catch(fail);
  });
  ipcMain.handle('costs:write', (_e, costs: { key: string; cost: number }[]) =>
    zollify.setCosts((costs ?? []).filter((c) => isStockKey(c.key) && Number.isFinite(c.cost) && c.cost >= 0)).catch(fail),
  );
  /** A model never linked to a product has a picture of its own: the window renders it once and sends it here. */
  ipcMain.handle('library:setThumb', (_e, id: string, dataUrl: string) => {
    const m = models().find((x) => x.id === id);
    if (!m || !/^data:image\/(png|webp|jpeg);base64,/.test(dataUrl) || dataUrl.length > 200_000) return store.settings();
    m.thumb = dataUrl;
    return saved();
  });

  // ── Zollify ──
  ipcMain.handle('zollify:resume', async () => {
    const s = await zollify.resume();
    farmOff = false;
    update();
    return s;
  });
  ipcMain.handle('zollify:login', async (_e, input: LoginInput) => {
    const session = await zollify.login(input).catch(fail);
    farmOff = false;
    store.data.server = input.server;
    store.save();
    return session;
  });
  ipcMain.handle('zollify:linkStart', (_e, server: string) => zollify.linkStart(server).catch(fail));
  ipcMain.handle('zollify:linkPoll', async (_e, id: string, pollSecret: string) => {
    const r = await zollify.linkPoll(id, pollSecret).catch(fail);
    if (r.status === 'approved') {
      farmOff = false;
      store.data.server = zollify.server;
      store.save();
    }
    return r;
  });
  ipcMain.handle('zollify:logout', () => zollify.logout());
  ipcMain.handle('zollify:catalog', () => zollify.catalog().catch(fail));

  // ── Filament and what it costs: Sourcing's materials, through the sign-in ──
  const links = (): Record<string, FilamentLink> => (zollify.session ? (store.data.filamentMaterials[zollify.session.accountId] ?? {}) : {});
  let access: MaterialAccess = { materials: [], currency: 'CHF', note: 'Not read yet.' };
  let materialsAt = 0;
  /** How often the materials (their stock and price) are read again. */
  const MATERIALS_MS = 5 * 60_000;
  async function loadMaterials(): Promise<MaterialAccess> {
    materialsAt = Date.now();
    if (!zollify.session) return (access = { materials: [], currency: access.currency, note: 'Sign in to Zollify first.' });
    try {
      const [materials, currency] = await Promise.all([zollify.printingMaterials(), zollify.currency().catch(() => access.currency)]);
      access = { materials, currency, note: '' };
    } catch (err) {
      const status = err instanceof ZollifyError ? err.status : 0;
      const note =
        status === 402 || status === 404
          ? 'Sourcing is switched off for this account in Zollify (or the server is too old for it).'
          : status === 403
            ? 'Only owners and admins can use Sourcing materials.'
            : message(err);
      access = { materials: [], currency: access.currency, note };
    }
    update();
    return access;
  }
  ipcMain.handle('materials:list', () => loadMaterials());
  /**
   * Takes the filament of ended plates off their materials: a done plate all its grams, a failed
   * one as far as it got, as waste. The plate's id makes a use sent twice count once.
   */
  let logging = false;
  async function logUsage(): Promise<void> {
    if (logging || !zollify.session) return;
    logging = true;
    try {
      for (const p of plates().filter((x) => x.usage === 'pending')) {
        const link = links()[filamentKey(p.filament)];
        const grams = plateGrams(p, models());
        const used = p.state === 'done' ? grams : wastedGrams(grams, p.progress);
        if (!link || !(used > 0)) {
          p.usage = 'none';
          continue;
        }
        const perGram = pricePerGram(p.filament, links(), access.materials);
        try {
          await zollify.printingUse({
            material: link.material,
            qty: Math.round((used / link.gramsPerUnit) * 1000) / 1000,
            note: `${plateLabel(p)}${p.state === 'failed' ? ' (failed)' : ''} · Print Farm`.slice(0, 200),
            id: `pf-${p.id}`,
            ...(p.state === 'failed' ? { waste: true } : {}),
          });
          Object.assign(p, { usage: 'logged', usedGrams: Math.round(used * 10) / 10, ...(perGram !== null ? { cost: Math.round(used * perGram * 100) / 100 } : {}) });
          remember(p);
        } catch (err) {
          // Sourcing off, or not this user's to change: nothing to log from here.
          if (err instanceof ZollifyError && [402, 403, 404].includes(err.status)) p.usage = 'none';
          else p.message = `Filament not logged yet: ${message(err)}`;
        }
      }
    } finally {
      logging = false;
      saved();
    }
    void loadMaterials();
  }

  // ── Zollify's Print Farm module: shared settings, this desk's status, requests to it (as Print Desk) ──
  let unsent: Record<string, unknown> = {};
  let sharing: Promise<void> = Promise.resolve();
  const sendUnsent = async (): Promise<void> => {
    const body = { ...unsent };
    if (!Object.keys(body).length) return;
    try {
      await zollify.farm('PUT', 'config', body);
      for (const k of Object.keys(body)) if (unsent[k] === body[k]) delete unsent[k];
    } catch (err) {
      if (err instanceof ZollifyError && (err.status === 403 || err.status === 404)) unsent = {};
    }
  };
  function pushShared(patch: Partial<Settings>): void {
    const acc = zollify.session?.accountId;
    const change = acc ? sharedOf(patch, acc) : {};
    if (!Object.keys(change).length) return;
    unsent = { ...unsent, ...change };
    sharing = sharing.then(sendUnsent);
  }
  async function syncShared(): Promise<void> {
    const acc = zollify.session?.accountId;
    if (!acc) return;
    await (sharing = sharing.then(sendUnsent));
    const { config, updatedAt } = await zollify.farm<{ config: SharedConfig; updatedAt: number }>('GET', 'config');
    if (!updatedAt) pushShared(store.data);
    else if (!Object.keys(unsent).length) {
      const mine = sharedOf(store.data, acc) as Record<string, unknown>;
      const missing = Object.fromEntries(Object.entries(mine).filter(([k]) => !(k in config)));
      Object.assign(store.data, withShared(store.data, acc, config));
      saved();
      if (Object.keys(missing).length) {
        unsent = { ...missing, ...unsent };
        sharing = sharing.then(sendUnsent);
      }
    }
  }
  ipcMain.handle('farm:sync', () => syncShared().then(() => store.settings()).catch(fail));

  const desk = encodeURIComponent(store.data.deviceId);
  async function report(): Promise<void> {
    const acc = zollify.session?.accountId;
    if (!acc) return;
    const linked = [...new Set((store.data.models[acc] ?? []).map(demandKey).filter(isStockKey))];
    const status = statusReport(store.data.printers, states, plates(), counts(), linked, {
      busy,
      error: lastError,
      currency: access.currency,
      price: (p) => {
        const grams = p.usedGrams ?? plateGrams(p, models());
        const perGram = pricePerGram(p.filament, links(), access.materials);
        return { grams, ...(p.cost !== undefined ? { cost: p.cost } : perGram !== null ? { cost: grams * perGram } : {}) };
      },
    });
    await zollify.farm('PUT', `status/${desk}`, { ...status, name: hostname().slice(0, 80) || 'Print Farm', version: app.getVersion(), email: zollify.session?.email, allowRemote: store.data.allowRemote });
  }
  async function takeRequests(): Promise<void> {
    const requests = (await zollify.farm<{ requests: FarmRequest[] }>('GET', `requests?deviceId=${desk}`)).requests;
    for (const r of requests) {
      const claimed = await zollify.farm('POST', `requests/${encodeURIComponent(r.id)}/claim`, { deviceId: store.data.deviceId }).then(() => true, () => false);
      if (!claimed) continue;
      let status: 'done' | 'failed' | 'refused' = 'done';
      let result = '';
      try {
        if (r.kind === 'counts') {
          store.data.counts[account()] = Object.fromEntries(Object.entries(r.payload.counts ?? {}).filter(([, n]) => n > 0));
          result = 'Counts set.';
        } else if (r.kind === 'fill') {
          const f = await fill(r.payload.how ?? 'target');
          result = `${f.total} copies to print, from ${f.from}.`;
        }
        else if (r.kind === 'plan') {
          const p = await plan();
          result = `${p.plates} ${p.plates === 1 ? 'plate' : 'plates'} planned.${p.unplaced.length ? ` Not placed: ${p.unplaced.join('; ')}` : ''}`;
        } else if (r.kind === 'start') {
          if (!store.data.allowRemote) {
            status = 'refused';
            result = 'This desk does not start prints when asked from Zollify.';
          } else {
            const s = await startNext(r.payload.printerId);
            result = `${s.started} ${s.started === 1 ? 'plate' : 'plates'} started.${s.errors.length ? ` ${s.errors.join('; ')}` : ''}`;
          }
        }
        saved();
      } catch (err) {
        status = 'failed';
        result = message(err);
      }
      await zollify.farm('POST', `requests/${encodeURIComponent(r.id)}/outcome`, { status, result: result.slice(0, 500) }).catch(() => {});
    }
  }

  // ── Every few seconds: the printers' states, the plates on them, the stock, Zollify ──
  const TICK_MS = 5000;
  let ticking = false;
  let lastSync = 0;
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      await Promise.all([...drivers].map(async ([id, d]) => (states[id] = await d.driver.status())));
      const acc = zollify.session?.accountId;
      if (acc) {
        let changed = false;
        for (const p of plates()) {
          const s = states[p.printerId];
          if (!s) continue;
          if (p.state === 'printing' && s.progress !== undefined) p.progress = s.progress;
          const next = followPlate(p, s, Date.now());
          if (!next) continue;
          changed = true;
          if (next.state === 'done') finish(p, true);
          else if (next.state === 'failed') finish(p, false, next.message);
          else Object.assign(p, { state: next.state, message: next.message });
        }
        if (changed) store.save();
        if (store.data.addToStock && plates().some((p) => p.state === 'done' && !p.counted)) await countStock();
        if (plates().some((p) => p.usage === 'pending')) await logUsage();
        if (Date.now() - materialsAt > MATERIALS_MS) await loadMaterials();
        if (!farmOff) {
          try {
            await report();
            await takeRequests();
            if (Date.now() - lastSync > 30_000) {
              lastSync = Date.now();
              await syncShared();
            }
          } catch (err) {
            // The module is off, or the server has none: stop asking.
            if (err instanceof ZollifyError && (err.status === 403 || err.status === 404)) farmOff = true;
          }
        }
      }
    } catch (err) {
      lastError = message(err);
    } finally {
      ticking = false;
      update();
    }
  }
  refreshDrivers();
  const timer = setInterval(() => void tick(), TICK_MS);
  ipcMain.handle('farm:tick', () => tick());
  app.on('will-quit', () => {
    clearInterval(timer);
    for (const d of drivers.values()) d.driver.close();
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
