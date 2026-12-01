import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Client as FtpClient } from 'basic-ftp';
import mqtt, { type MqttClient } from 'mqtt';
import type { PrinterConfig, PrinterError, PrinterState, PrinterStateName } from './shared.js';

/**
 * Talking to the printers on the local network: what each is doing, and sending it a sliced
 * plate to print.
 *
 * - Bambu Lab in LAN mode: MQTT over TLS on 8883 (user "bblp", the printer's access code) for
 *   its state and the print command; the file goes up by implicit FTPS on 990 first. The
 *   printer's certificate is Bambu's own, not one a computer trusts, so it isn't checked: this
 *   only ever talks to an address on the local network that you typed in.
 * - PrusaLink (MK4, XL, MINI, Core One): HTTP, with digest sign-in (user "maker" and the
 *   password on the printer's screen) or an API key. PUT uploads and prints in one go.
 * - Moonraker (Klipper): HTTP, an optional API key. A multipart upload with print=true.
 */

export interface PrinterDriver {
  status(): Promise<PrinterState>;
  /** Sends a sliced file and starts it; `name` is what it is called on the printer. */
  print(file: string, name: string): Promise<void>;
  close(): void;
  /** Checks the connection end to end (sign-in, storage) and says what it found, a line each; throws when it fails. */
  test(): Promise<string[]>;
}

/** Bambu's page for looking an error code up. */
export const BAMBU_ERROR_URL = 'https://wiki.bambulab.com/en/hms/home';
const HMS_LEVELS: Record<number, PrinterError['level']> = { 1: 'fatal', 2: 'serious', 3: 'common', 4: 'info' };
const HMS_PARTS: Record<number, string> = { 0x03: 'Motion controller', 0x05: 'Mainboard', 0x07: 'AMS', 0x08: 'Toolhead', 0x0c: 'Camera (XCam)' };
const hex4 = (n: number): string => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');
/** Notices Bambu sends as HMS that are no fault (the first layer being inspected). */
const HMS_NOT_ERRORS = new Set(['0C00_0300_0003_000B']);

/**
 * A Bambu report's errors: the HMS list (`attr` and `code`, each 32 bits: the code as Bambu
 * writes it is their halves in hex, attr first; the part from attr's top byte, how serious from
 * code's top half) and `print_error` ("0300_400C"). Bambu's own texts for the codes are on its
 * wiki, linked; they are not bundled here.
 */
export function bambuErrors(p: Record<string, unknown>): PrinterError[] {
  const out: PrinterError[] = [];
  const pe = typeof p.print_error === 'number' ? p.print_error : 0;
  if (pe) {
    const code = `${hex4(Math.floor(pe / 0x10000))}_${hex4(pe)}`;
    out.push({ code, text: `Print error ${code}`, level: 'serious', url: BAMBU_ERROR_URL });
  }
  for (const h of Array.isArray(p.hms) ? (p.hms as { attr?: unknown; code?: unknown }[]) : []) {
    const attr = Number(h.attr) || 0;
    const code = Number(h.code) || 0;
    if (!attr || !code) continue;
    const id = `${hex4(Math.floor(attr / 0x10000))}_${hex4(attr)}_${hex4(Math.floor(code / 0x10000))}_${hex4(code)}`;
    if (HMS_NOT_ERRORS.has(id)) continue;
    const level = HMS_LEVELS[Math.floor(code / 0x10000)] ?? 'common';
    const part = HMS_PARTS[Math.floor(attr / 0x1000000) & 0xff] ?? 'Printer';
    out.push({ code: id, text: `${part}: ${level === 'fatal' || level === 'serious' ? 'error' : level === 'info' ? 'notice' : 'warning'} HMS ${id}`, level, url: BAMBU_ERROR_URL });
  }
  return out;
}

const TIMEOUT_MS = 8000;
const baseUrl = (host: string, port?: number): string => {
  const h = host.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(h)) return h;
  return port && !/:\d+$/.test(h) ? `http://${h}:${port}` : `http://${h}`;
};
const offline = (err: unknown): PrinterState => ({ state: 'offline', message: err instanceof Error ? err.message : String(err) });

// ── Moonraker ──
export function moonrakerState(s: { print_stats?: { state?: string; filename?: string; message?: string; print_duration?: number }; virtual_sdcard?: { progress?: number }; extruder?: { temperature?: number }; heater_bed?: { temperature?: number }; webhooks?: { state?: string; state_message?: string }; display_status?: { message?: string | null } }): PrinterState {
  const ps = s.print_stats ?? {};
  const map: Record<string, PrinterStateName> = { standby: 'idle', printing: 'printing', paused: 'paused', complete: 'finished', cancelled: 'failed', error: 'failed' };
  const state = map[ps.state ?? ''] ?? 'busy';
  const progress = s.virtual_sdcard?.progress;
  const elapsed = ps.print_duration ?? 0;
  const remainingMin = state === 'printing' && progress && progress > 0.01 ? Math.round((elapsed / progress - elapsed) / 60) : undefined;
  // Klipper itself down (a shutdown, an MCU that stopped answering): its own words, and nothing prints.
  const klippy = s.webhooks?.state;
  const errors: PrinterError[] = [];
  if (klippy === 'shutdown' || klippy === 'error') errors.push({ text: `Klipper ${klippy}: ${(s.webhooks?.state_message ?? '').trim().split('\n')[0] || 'no reason given'}`, level: 'fatal' });
  if (ps.state === 'error' && ps.message) errors.push({ text: ps.message, level: 'serious' });
  if (errors.length) return { state: 'failed', errors, message: errors[0]!.text };
  const shown = s.display_status?.message?.trim();
  return {
    state,
    ...(progress !== undefined ? { progress: Math.round(progress * 1000) / 10 } : {}),
    ...(remainingMin !== undefined ? { remainingMin } : {}),
    ...(ps.filename ? { job: basename(ps.filename) } : {}),
    ...(ps.state === 'cancelled' ? { message: 'Cancelled' } : ps.message ? { message: ps.message } : shown ? { message: shown } : {}),
    ...(s.extruder?.temperature !== undefined ? { nozzle: Math.round(s.extruder.temperature) } : {}),
    ...(s.heater_bed?.temperature !== undefined ? { bed: Math.round(s.heater_bed.temperature) } : {}),
  };
}

class Moonraker implements PrinterDriver {
  private readonly base: string;
  constructor(cfg: PrinterConfig, private readonly key: string) {
    this.base = baseUrl(cfg.host);
  }
  private headers(): Record<string, string> {
    return this.key ? { 'X-Api-Key': this.key } : {};
  }
  async status(): Promise<PrinterState> {
    try {
      const res = await fetch(`${this.base}/printer/objects/query?print_stats&virtual_sdcard&extruder&heater_bed&webhooks&display_status`, { headers: this.headers(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) return { state: 'offline', message: `Moonraker answered ${res.status}` };
      const json = (await res.json()) as { result?: { status?: Parameters<typeof moonrakerState>[0] } };
      return moonrakerState(json.result?.status ?? {});
    } catch (err) {
      return offline(err);
    }
  }
  async print(file: string, name: string): Promise<void> {
    const form = new FormData();
    form.append('file', new Blob([await readFile(file)]), name);
    form.append('root', 'gcodes');
    form.append('print', 'true');
    const res = await fetch(`${this.base}/server/files/upload`, { method: 'POST', headers: this.headers(), body: form });
    if (!res.ok) throw new Error(`Moonraker refused the file (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  async test(): Promise<string[]> {
    const get = async <T,>(path: string): Promise<T> => {
      const res = await fetch(`${this.base}${path}`, { headers: this.headers(), signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 401 || res.status === 403) throw new Error('Moonraker wants an API key (or this one is wrong).');
      if (!res.ok) throw new Error(`Moonraker answered ${res.status} for ${path}.`);
      return ((await res.json()) as { result: T }).result;
    };
    const server = await get<{ klippy_state?: string; moonraker_version?: string }>('/server/info');
    const lines = [`Moonraker ${server.moonraker_version ?? ''} answers; Klipper is ${server.klippy_state ?? 'unknown'}.`];
    const info = await get<{ software_version?: string; hostname?: string; state_message?: string }>('/printer/info').catch(() => null);
    if (info) lines.push(`Klipper ${info.software_version ?? ''} on ${info.hostname ?? 'the printer'}${info.state_message ? `: ${info.state_message.split('\n')[0]}` : ''}.`);
    const files = await get<unknown[]>('/server/files/list?root=gcodes');
    lines.push(`${files.length} G-code ${files.length === 1 ? 'file' : 'files'} on it: uploads can go there.`);
    return lines;
  }
  close(): void {}
}

// ── PrusaLink ──
/** The Authorization header for HTTP digest (RFC 7616, MD5, qop auth), from the server's challenge. */
export function digestHeader(challenge: string, user: string, password: string, method: string, uri: string, nc: number, cnonce: string): string {
  const p = Object.fromEntries([...challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map((m) => [m[1]!.toLowerCase(), m[2] ?? m[3]!]));
  const md5 = (s: string): string => createHash('md5').update(s).digest('hex');
  const ha1 = md5(`${user}:${p.realm ?? ''}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (p.qop ?? '').split(',').map((s) => s.trim()).includes('auth') ? 'auth' : '';
  const ncHex = nc.toString(16).padStart(8, '0');
  const response = qop ? md5(`${ha1}:${p.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${p.realm ?? ''}"`, `nonce="${p.nonce ?? ''}"`, `uri="${uri}"`, `response="${response}"`, 'algorithm=MD5'];
  if (qop) parts.push(`qop=${qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`);
  if (p.opaque) parts.push(`opaque="${p.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

export function prusaState(s: { printer?: { state?: string; temp_nozzle?: number; temp_bed?: number }; job?: { progress?: number; time_remaining?: number } }, jobName?: string): PrinterState {
  const map: Record<string, PrinterStateName> = { IDLE: 'idle', READY: 'idle', BUSY: 'busy', PRINTING: 'printing', PAUSED: 'paused', ATTENTION: 'paused', FINISHED: 'finished', STOPPED: 'failed', ERROR: 'failed' };
  const raw = s.printer?.state ?? '';
  return {
    state: map[raw] ?? 'busy',
    ...(s.job?.progress !== undefined ? { progress: s.job.progress } : {}),
    ...(s.job?.time_remaining !== undefined ? { remainingMin: Math.round(s.job.time_remaining / 60) } : {}),
    ...(jobName ? { job: jobName } : {}),
    ...(raw === 'ATTENTION' ? { message: 'Needs attention at the printer' } : raw === 'STOPPED' ? { message: 'Stopped' } : raw === 'ERROR' ? { message: 'Printer error' } : {}),
    ...(s.printer?.temp_nozzle !== undefined ? { nozzle: Math.round(s.printer.temp_nozzle) } : {}),
    ...(s.printer?.temp_bed !== undefined ? { bed: Math.round(s.printer.temp_bed) } : {}),
  };
}

class PrusaLink implements PrinterDriver {
  private readonly base: string;
  private challenge = '';
  private nc = 0;
  constructor(private readonly cfg: PrinterConfig, private readonly secret: string) {
    this.base = baseUrl(cfg.host);
  }
  private async request(method: string, path: string, init: { headers?: Record<string, string>; body?: Buffer; timeout?: number } = {}): Promise<Response> {
    const send = (auth: Record<string, string>): Promise<Response> =>
      fetch(`${this.base}${path}`, { method, headers: { ...init.headers, ...auth }, ...(init.body ? { body: init.body } : {}), signal: AbortSignal.timeout(init.timeout ?? TIMEOUT_MS) });
    if (!this.cfg.user) return send(this.secret ? { 'X-Api-Key': this.secret } : {});
    const digest = (): Record<string, string> => (this.challenge ? { Authorization: digestHeader(this.challenge, this.cfg.user, this.secret, method, path, ++this.nc, randomBytes(8).toString('hex')) } : {});
    let res = await send(digest());
    const asked = res.headers.get('www-authenticate');
    if (res.status === 401 && asked?.toLowerCase().startsWith('digest')) {
      this.challenge = asked;
      this.nc = 0;
      res = await send(digest());
    }
    if (res.status === 401) throw new Error('PrusaLink refused the user name or password.');
    return res;
  }
  async status(): Promise<PrinterState> {
    try {
      const res = await this.request('GET', '/api/v1/status');
      if (!res.ok) return { state: 'offline', message: `PrusaLink answered ${res.status}` };
      const json = (await res.json()) as Parameters<typeof prusaState>[0];
      let name: string | undefined;
      if (json.job) {
        const job = await this.request('GET', '/api/v1/job');
        if (job.status === 200) {
          const j = (await job.json()) as { file?: { name?: string; display_name?: string } };
          name = j.file?.name ?? j.file?.display_name;
        }
      }
      return prusaState(json, name);
    } catch (err) {
      return offline(err);
    }
  }
  async print(file: string, name: string): Promise<void> {
    const body = await readFile(file);
    const res = await this.request('PUT', `/api/v1/files/${encodeURIComponent(this.cfg.storage || 'usb')}/${encodeURIComponent(name)}`, {
      headers: { 'Content-Type': 'application/octet-stream', 'Print-After-Upload': '?1', Overwrite: '?1' },
      body,
      timeout: 10 * 60_000,
    });
    if (res.status === 409) throw new Error('PrusaLink says the printer is busy.');
    if (!res.ok) throw new Error(`PrusaLink refused the file (${res.status}).`);
  }
  async test(): Promise<string[]> {
    const v = await this.request('GET', '/api/version');
    if (!v.ok) throw new Error(`PrusaLink answered ${v.status}.`);
    const ver = (await v.json()) as { hostname?: string; text?: string; server?: string; firmware?: string; capabilities?: Record<string, unknown> };
    const lines = [`${ver.text ?? 'PrusaLink'} ${ver.server ?? ''} on ${ver.hostname ?? 'the printer'}${ver.firmware ? `, firmware ${ver.firmware}` : ''}: signed in.`];
    if (ver.capabilities && ver.capabilities['upload-by-put'] === false) lines.push('It does not take uploads by PUT: its firmware is too old for Print Farm.');
    const st = await this.request('GET', '/api/v1/storage');
    if (st.ok) {
      const list = ((await st.json()) as { storage_list?: { path?: string; name?: string; available?: boolean; free_space?: number }[] }).storage_list ?? [];
      const names = list.map((x) => `${(x.path ?? x.name ?? '').replace(/^\//, '')}${x.available === false ? ' (not available)' : ''}`);
      lines.push(`Storage: ${names.join(', ') || 'none'}.`);
      const want = this.cfg.storage || 'usb';
      if (!list.some((x) => (x.path ?? x.name ?? '').replace(/^\//, '') === want && x.available !== false)) lines.push(`"${want}" is not there to upload to: set Storage to one of these.`);
    }
    return lines;
  }
  close(): void {}
}

// ── Bambu Lab, LAN mode ──
export function bambuState(p: Record<string, unknown>, connected: boolean): PrinterState {
  if (!connected) return { state: 'offline' };
  const map: Record<string, PrinterStateName> = { IDLE: 'idle', PREPARE: 'busy', SLICING: 'busy', RUNNING: 'printing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'failed' };
  const n = (k: string): number | undefined => (typeof p[k] === 'number' ? (p[k] as number) : undefined);
  const errors = bambuErrors(p);
  const state = map[String(p.gcode_state ?? '')] ?? (p.gcode_state ? 'busy' : 'idle');
  return {
    state,
    ...(errors.length ? { errors } : {}),
    ...(n('mc_percent') !== undefined ? { progress: n('mc_percent') } : {}),
    ...(n('mc_remaining_time') !== undefined ? { remainingMin: n('mc_remaining_time') } : {}),
    ...(p.subtask_name ? { job: String(p.subtask_name) } : {}),
    ...(errors.length ? { message: errors.map((e) => e.text).join('; ') } : {}),
    ...(n('nozzle_temper') !== undefined ? { nozzle: Math.round(n('nozzle_temper')!) } : {}),
    ...(n('bed_temper') !== undefined ? { bed: Math.round(n('bed_temper')!) } : {}),
  };
}

/** The print command for a .gcode.3mf on the printer's storage. */
export function bambuPrintCommand(name: string, amsSlot: number | null): Record<string, unknown> {
  return {
    print: {
      sequence_id: String(Date.now() % 1_000_000),
      command: 'project_file',
      param: 'Metadata/plate_1.gcode',
      project_id: '0',
      profile_id: '0',
      task_id: '0',
      subtask_id: '0',
      subtask_name: name.replace(/\.gcode\.3mf$/i, ''),
      file: name,
      url: `ftp:///${name}`,
      md5: '',
      timelapse: false,
      bed_type: 'auto',
      bed_levelling: true,
      flow_cali: false,
      vibration_cali: false,
      layer_inspect: false,
      use_ams: amsSlot !== null,
      // One filament on slot X: [-1, -1, -1, -1, X], filled from the right.
      ams_mapping: amsSlot !== null ? [-1, -1, -1, -1, amsSlot] : [],
    },
  };
}

class Bambu implements PrinterDriver {
  private client: MqttClient;
  private state: Record<string, unknown> = {};
  private connected = false;
  private lastError = '';
  constructor(private readonly cfg: PrinterConfig, private readonly code: string) {
    this.client = mqtt.connect(`mqtts://${cfg.host.trim()}:8883`, { username: 'bblp', password: code, rejectUnauthorized: false, reconnectPeriod: 10_000, connectTimeout: TIMEOUT_MS });
    const report = `device/${cfg.serial.trim()}/report`;
    this.client.on('connect', () => {
      this.connected = true;
      this.lastError = '';
      this.client.subscribe(report);
      this.publish({ pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } });
    });
    this.client.on('close', () => (this.connected = false));
    this.client.on('error', (err) => (this.lastError = err.message));
    this.client.on('message', (_topic, payload) => {
      try {
        const msg = JSON.parse(payload.toString('utf8')) as { print?: Record<string, unknown> };
        // P1 and A1 printers send only what changed: merged onto what is known.
        if (msg.print) this.state = { ...this.state, ...msg.print };
      } catch {
        /* not JSON: ignored */
      }
    });
  }
  private publish(msg: unknown): void {
    this.client.publish(`device/${this.cfg.serial.trim()}/request`, JSON.stringify(msg));
  }
  async status(): Promise<PrinterState> {
    const s = bambuState(this.state, this.connected);
    return this.connected ? s : { ...s, message: this.lastError || 'Not connected (is LAN mode on, and the access code right?)' };
  }
  async print(file: string, name: string): Promise<void> {
    if (!this.connected) throw new Error(`${this.cfg.name} is not connected.`);
    const ftp = new FtpClient(60_000);
    try {
      await ftp.access({ host: this.cfg.host.trim(), port: 990, user: 'bblp', password: this.code, secure: 'implicit', secureOptions: { rejectUnauthorized: false } });
      await ftp.uploadFrom(file, `/${name}`);
    } catch (err) {
      throw new Error(`Could not send the file to ${this.cfg.name}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    } finally {
      ftp.close();
    }
    this.publish(bambuPrintCommand(name, this.cfg.amsSlot));
  }
  async test(): Promise<string[]> {
    if (!this.connected) throw new Error(`MQTT: ${this.lastError || 'not connected'} (is LAN mode on, and the access code and serial right?)`);
    const lines = [`MQTT: connected${this.state.gcode_state ? `, the printer reports ${String(this.state.gcode_state).toLowerCase()}` : ', no report yet: check the serial number'}.`];
    if (this.state.nozzle_diameter) lines.push(`Nozzle ${String(this.state.nozzle_diameter)} mm.`);
    const ftp = new FtpClient(20_000);
    try {
      await ftp.access({ host: this.cfg.host.trim(), port: 990, user: 'bblp', password: this.code, secure: 'implicit', secureOptions: { rejectUnauthorized: false } });
      const files = await ftp.list('/');
      lines.push(`FTPS: signed in, ${files.length} ${files.length === 1 ? 'file' : 'files'} on its storage: uploads can go there.`);
    } catch (err) {
      throw new Error(`MQTT works, but FTPS (for uploads) does not: ${err instanceof Error ? err.message : String(err)}. Is a storage card in?`, { cause: err });
    } finally {
      ftp.close();
    }
    return lines;
  }
  close(): void {
    this.client.end(true);
  }
}

export function driverFor(cfg: PrinterConfig, secret: string): PrinterDriver {
  if (cfg.kind === 'bambu') return new Bambu(cfg, secret);
  if (cfg.kind === 'prusalink') return new PrusaLink(cfg, secret);
  return new Moonraker(cfg, secret);
}

/** The file name a plate gets on a printer: short, unique, and with the extension the printer expects. */
export function jobFileName(plateN: number, plateId: string, file: string): string {
  const ext = /\.gcode\.3mf$/i.test(file) ? '.gcode.3mf' : /\.bgcode$/i.test(file) ? '.bgcode' : '.gcode';
  return `zollify-plate${plateN}-${plateId.slice(0, 6)}${ext}`;
}
