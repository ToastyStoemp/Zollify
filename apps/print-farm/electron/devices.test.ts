import { describe, expect, it } from 'vitest';
import { followPlate, sameJob, sharedOf, START_WAIT_MS, statusReport, withShared } from './farm';
import { BAMBU_ERROR_URL, bambuErrors, bambuPrintCommand, bambuState, digestHeader, jobFileName, moonrakerState, prusaState } from './printers';
import { newPrinter, splitArgs, type Plate, type Settings } from './shared';
import { gcodeStats, sliceArgs } from './slicer';

describe('printer states', () => {
  it('reads Moonraker, with the time left from progress', () => {
    expect(moonrakerState({ print_stats: { state: 'printing', filename: 'sub/zollify-plate1-abc.gcode', print_duration: 600 }, virtual_sdcard: { progress: 0.25 }, extruder: { temperature: 214.6 }, heater_bed: { temperature: 60.2 } })).toEqual({
      state: 'printing', progress: 25, remainingMin: 30, job: 'zollify-plate1-abc.gcode', nozzle: 215, bed: 60,
    });
    expect(moonrakerState({ print_stats: { state: 'cancelled' } })).toMatchObject({ state: 'failed', message: 'Cancelled' });
  });
  it('reads PrusaLink', () => {
    expect(prusaState({ printer: { state: 'PRINTING', temp_nozzle: 215, temp_bed: 60 }, job: { progress: 42, time_remaining: 1800 } }, 'zollify-plate2-x.bgcode')).toEqual({ state: 'printing', progress: 42, remainingMin: 30, job: 'zollify-plate2-x.bgcode', nozzle: 215, bed: 60 });
    expect(prusaState({ printer: { state: 'ATTENTION' } })).toMatchObject({ state: 'paused', message: 'Needs attention at the printer' });
  });
  it('reads a Bambu report', () => {
    expect(bambuState({ gcode_state: 'RUNNING', mc_percent: 50, mc_remaining_time: 12, subtask_name: 'zollify-plate3-abcdef', nozzle_temper: 220.4, bed_temper: 55 }, true)).toEqual({ state: 'printing', progress: 50, remainingMin: 12, job: 'zollify-plate3-abcdef', nozzle: 220, bed: 55 });
    expect(bambuState({ gcode_state: 'FAILED', print_error: 0x0300400c }, true)).toMatchObject({ state: 'failed', message: 'Print error 0300_400C', errors: [{ code: '0300_400C', url: BAMBU_ERROR_URL }] });
    expect(bambuState({}, false).state).toBe('offline');
  });
  it("decodes Bambu's HMS list: the code as Bambu writes it, the part, how serious; notices that are no fault left out", () => {
    expect(bambuErrors({ hms: [{ attr: 0x07002000, code: 0x00020001 }, { attr: 0x0c000300, code: 0x0003000b }, { attr: 0, code: 5 }] })).toEqual([
      { code: '0700_2000_0002_0001', text: 'AMS: error HMS 0700_2000_0002_0001', level: 'serious', url: BAMBU_ERROR_URL },
    ]);
    expect(bambuErrors({ hms: [{ attr: 0x05001000, code: 0x00040001 }] })[0]).toMatchObject({ text: 'Mainboard: notice HMS 0500_1000_0004_0001', level: 'info' });
  });
  it("passes Klipper's own words through when it is down", () => {
    expect(moonrakerState({ webhooks: { state: 'shutdown', state_message: 'MCU \'mcu\' shutdown: Timer too close\nOnce the underlying issue is corrected...' }, print_stats: { state: 'printing' } })).toEqual({
      state: 'failed',
      errors: [{ text: "Klipper shutdown: MCU 'mcu' shutdown: Timer too close", level: 'fatal' }],
      message: "Klipper shutdown: MCU 'mcu' shutdown: Timer too close",
    });
    expect(moonrakerState({ print_stats: { state: 'printing' }, display_status: { message: 'Layer 3 of 120' } }).message).toBe('Layer 3 of 120');
  });
  it('builds the Bambu print command, with the AMS slot when one is set', () => {
    const cmd = bambuPrintCommand('zollify-plate1-abc.gcode.3mf', 2).print as Record<string, unknown>;
    expect(cmd).toMatchObject({ command: 'project_file', param: 'Metadata/plate_1.gcode', url: 'ftp:///zollify-plate1-abc.gcode.3mf', subtask_name: 'zollify-plate1-abc', use_ams: true, ams_mapping: [-1, -1, -1, -1, 2], bed_levelling: true });
    expect((bambuPrintCommand('a.gcode.3mf', null).print as Record<string, unknown>).use_ams).toBe(false);
  });
  it('answers HTTP digest as RFC 2617 does', () => {
    const h = digestHeader('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"', 'Mufasa', 'Circle Of Life', 'GET', '/dir/index.html', 1, '0a4f113b');
    expect(h).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(h).toContain('nc=00000001');
    expect(h).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
  });
  it('names a job file with the extension its printer wants', () => {
    expect(jobFileName(3, 'abcdef123', '/x/plate3.gcode.3mf')).toBe('zollify-plate3-abcdef.gcode.3mf');
    expect(jobFileName(3, 'abcdef123', '/x/plate3.bgcode')).toBe('zollify-plate3-abcdef.bgcode');
    expect(jobFileName(3, 'abcdef123', '/x/plate3.gcode')).toBe('zollify-plate3-abcdef.gcode');
  });
});

describe('following a plate', () => {
  const plate = (state: Plate['state'], startedAt = 1000): Pick<Plate, 'state' | 'jobName' | 'startedAt'> => ({ state, jobName: 'zollify-plate1-abc.gcode.3mf', startedAt });
  it('matches its job with or without extension', () => {
    expect(sameJob('zollify-plate1-abc', 'zollify-plate1-abc.gcode.3mf')).toBe(true);
    expect(sameJob('zollify-plate2-abc', 'zollify-plate1-abc.gcode.3mf')).toBe(false);
  });
  it('goes from sent to printing to done', () => {
    expect(followPlate(plate('sending'), { state: 'printing', job: 'zollify-plate1-abc' }, 2000)).toEqual({ state: 'printing' });
    expect(followPlate(plate('printing'), { state: 'printing', job: 'zollify-plate1-abc' }, 2000)).toBeNull();
    expect(followPlate(plate('printing'), { state: 'finished', job: 'zollify-plate1-abc' }, 2000)).toEqual({ state: 'done' });
    // A printer that names no file, finishing what it printed.
    expect(followPlate(plate('printing'), { state: 'finished' }, 2000)).toEqual({ state: 'done' });
  });
  it("does not take the last plate's finish for a new one", () => {
    expect(followPlate(plate('sending'), { state: 'finished', job: 'zollify-plate0-zzz' }, 2000)).toBeNull();
    expect(followPlate(plate('sending'), { state: 'finished' }, 2000)).toBeNull();
    expect(followPlate(plate('sending'), { state: 'idle' }, 1000 + START_WAIT_MS + 1)).toMatchObject({ state: 'failed' });
  });
  it('fails, pauses, and asks when it cannot tell', () => {
    expect(followPlate(plate('printing'), { state: 'failed', job: 'zollify-plate1-abc', message: 'Cancelled' }, 2000)).toEqual({ state: 'failed', message: 'Cancelled' });
    expect(followPlate(plate('printing'), { state: 'paused', job: 'zollify-plate1-abc', message: 'Filament runout' }, 2000)).toEqual({ state: 'printing', message: 'Filament runout' });
    expect(followPlate(plate('printing'), { state: 'idle' }, 2000)).toMatchObject({ state: 'check' });
    expect(followPlate(plate('printing'), { state: 'printing', job: 'other.gcode' }, 2000)).toMatchObject({ state: 'check' });
    expect(followPlate(plate('printing'), { state: 'offline' }, 2000)).toBeNull();
    expect(followPlate(plate('done'), { state: 'finished' }, 2000)).toBeNull();
  });
});

describe('Zollify', () => {
  const settings = { target: 3, itemTargets: { acc: { 'a:': 5 } }, hidden: { acc: ['b:'] }, order: {}, addToStock: true, spacing: 6 } as unknown as Settings;
  it('shares one account flat, and takes it back', () => {
    expect(sharedOf(settings, 'acc')).toEqual({ target: 3, addToStock: true, spacing: 6, itemTargets: { 'a:': 5 }, hidden: ['b:'], order: [] });
    expect(withShared(settings, 'acc', { hidden: ['c:'], spacing: 4 })).toEqual({ spacing: 4, hidden: { acc: ['c:'] } });
  });
  it('reports printers with the plate on them, and "check" as printing', () => {
    const plates: Plate[] = [{ id: 'plate-1', n: 1, printerId: 'p1', filament: 'PLA', parts: [], items: { 'a:': 2 }, state: 'check', minutes: 30, message: 'Did it finish?' }];
    const r = statusReport([{ ...newPrinter('p1'), name: 'X1C', filament: 'PLA' }], { p1: { state: 'idle' } }, plates, { 'a:': 4, 'b:': 0 }, ['a:']);
    expect(r.printers[0]).toMatchObject({ id: 'p1', name: 'X1C', kind: 'bambu', state: 'idle', jobId: 'plate-1', filament: 'PLA' });
    expect(r.plates[0]).toMatchObject({ state: 'printing', label: 'Plate 1 · PLA · 0 parts', message: 'Did it finish?' });
    expect(r.counts).toEqual({ 'a:': 4 });
  });
});

describe('slicing', () => {
  const p = { ...newPrinter('p'), profiles: ['m.json', 'p.json'], filamentProfile: 'f.json', extraArgs: '--curr-bed-type="Textured PEI Plate" --x' };
  it('keeps the plate as planned with OrcaSlicer and Bambu Studio, extra arguments last', () => {
    const args = sliceArgs(p, '/t/in.3mf', '/t', 'plate1');
    expect(args.slice(0, 5)).toEqual(['/t/in.3mf', '--load-settings', 'm.json;p.json', '--load-filaments', 'f.json']);
    expect(args).toEqual(expect.arrayContaining(['--arrange', '0', '--orient', '0', '--slice', '0']));
    expect(args.at(-3)).toMatch(/plate1\.gcode\.3mf$/);
    expect(args.slice(-2)).toEqual(['--curr-bed-type=Textured PEI Plate', '--x']);
  });
  it('loads every PrusaSlicer config and keeps positions', () => {
    const args = sliceArgs({ ...p, slicer: 'prusaslicer', profiles: ['a.ini'], filamentProfile: '', extraArgs: '' }, 'in.3mf', '/t', 'plate1');
    expect(args).toEqual(['--export-gcode', '--dont-arrange', '--load', 'a.ini', '--output', expect.stringMatching(/plate1\.gcode$/), 'in.3mf']);
  });
  it("reads PrusaSlicer's time and filament", () => {
    expect(gcodeStats('; filament used [g] = 23.45\n; estimated printing time (normal mode) = 1d 2h 3m 4s\n')).toEqual({ minutes: 1563, grams: 23.45 });
    expect(gcodeStats('G28')).toEqual({ minutes: undefined, grams: undefined });
  });
  it('splits arguments like a shell, quotes kept together', () => {
    expect(splitArgs(`--a 1 "b c" 'd e'`)).toEqual(['--a', '1', 'b c', 'd e']);
  });
});
