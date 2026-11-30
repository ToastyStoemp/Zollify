import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planPlates } from './plan';
import { iniOf, layered, patchJson, settingsKey, settingsOfGcode, speedUpSteps } from './settings';
import { settingsOfProject } from './threemf';
import { newPrinter, type Model } from './shared';
import { profilesWith, sliceArgs } from './slicer';
import { writeZip } from './zip';

describe('settings in layers', () => {
  it('lets later layers win, and an empty value take a key back out', () => {
    expect(layered({ prime_volume: '45', wall_loops: '2' }, { wall_loops: '4' }, { prime_volume: ' ' })).toEqual({ wall_loops: '4' });
  });
  it('knows two sets are the same whatever their order', () => {
    expect(settingsKey({ a: '1', b: '2' })).toBe(settingsKey({ b: '2', a: '1' }));
    expect(settingsKey({})).toBe(settingsKey(undefined));
    expect(settingsKey({ a: '1' })).not.toBe(settingsKey({ a: '2' }));
  });
  it('changes the keys a JSON profile has, every place of a list', () => {
    const r = patchJson({ type: 'process', layer_height: '0.2', flush_multiplier: ['1', '1'] }, { layer_height: '0.28', flush_multiplier: '0.8', unknown_key: 'x' });
    expect(r.profile).toEqual({ type: 'process', layer_height: '0.28', flush_multiplier: ['0.8', '0.8'] });
    expect(r.used.sort()).toEqual(['flush_multiplier', 'layer_height']);
  });
  it('writes an ini of valid keys only, one line each', () => {
    expect(iniOf({ fill_density: '10%', 'bad key': 'x', wipe_tower: '1\n2' })).toBe('# Print Farm: this plate\'s settings, over the printer\'s profiles\nfill_density = 10%\nwipe_tower = 1 2\n');
  });
  it('reads back what a slice used', () => {
    expect(settingsOfProject(writeZip([{ name: 'Metadata/project_settings.config', data: JSON.stringify({ layer_height: '0.2', wall_loops: '3', nozzle_diameter: ['0.4'] }) }]))).toMatchObject({ layer_height: '0.2', wall_loops: '3', nozzle_diameter: '0.4' });
    expect(settingsOfGcode('G1 X1\n; prusaslicer_config = begin\n; fill_density = 15%\n; layer_height = 0.2\n')).toMatchObject({ fill_density: '15%', layer_height: '0.2' });
  });
});

describe('profiles with settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'print-farm-profiles-'));
  const machine = join(dir, 'X1C machine.json');
  const process = join(dir, 'process.json');
  const filament = join(dir, 'pla.json');
  writeFileSync(machine, JSON.stringify({ type: 'machine', printer_model: 'X1C', nozzle_diameter: ['0.4'] }));
  writeFileSync(process, JSON.stringify({ type: 'process', layer_height: '0.2', wall_loops: '2' }));
  writeFileSync(filament, JSON.stringify({ type: 'filament', nozzle_temperature: ['220'] }));
  const printer = { ...newPrinter('p'), profiles: [machine, process], filamentProfile: filament };

  it('uses the printer\'s own files when there is nothing to change', async () => {
    expect(await profilesWith(printer, {}, dir, 'plate1')).toEqual({ profiles: [machine, process], filament });
  });
  it('writes copies with each key where a profile has it, new keys into the process profile', async () => {
    const files = await profilesWith(printer, { wall_loops: '4', nozzle_temperature: '230', prime_volume: '30' }, dir, 'plate1');
    expect(files.profiles).toHaveLength(2);
    expect(files.profiles.every((f) => f.startsWith(join(dir, 'plate1.')))).toBe(true);
    const [m, p] = files.profiles.map((f) => JSON.parse(readFileSync(f, 'utf8')));
    expect(m).toEqual({ type: 'machine', printer_model: 'X1C', nozzle_diameter: ['0.4'] });
    expect(p).toEqual({ type: 'process', layer_height: '0.2', wall_loops: '4', prime_volume: '30' });
    expect(JSON.parse(readFileSync(files.filament, 'utf8'))).toEqual({ type: 'filament', nozzle_temperature: ['230'] });
    // The originals stay as they were.
    expect(JSON.parse(readFileSync(process, 'utf8')).wall_loops).toBe('2');
    expect(sliceArgs(printer, 'in.3mf', dir, 'plate1', files)).toEqual(expect.arrayContaining(['--load-settings', files.profiles.join(';')]));
  });
  it('gives PrusaSlicer one more ini, loaded after the others', async () => {
    const p = { ...printer, slicer: 'prusaslicer' as const, profiles: [join(dir, 'mk4.ini')], filamentProfile: '' };
    const files = await profilesWith(p, { fill_density: '10%' }, dir, 'plate2');
    const args = sliceArgs(p, 'in.3mf', dir, 'plate2', files);
    const loads = args.flatMap((a, i) => (args[i - 1] === '--load' ? [a] : []));
    expect(loads).toEqual([join(dir, 'mk4.ini'), join(dir, 'plate2.settings.ini')]);
    expect(readFileSync(loads[1]!, 'utf8')).toContain('fill_density = 10%');
  });
});

describe('making a plate quicker', () => {
  it('goes from less infill to thicker layers to a wall fewer, each step on the last', () => {
    expect(speedUpSteps('orca', { layer_height: '0.2', sparse_infill_density: '15%', wall_loops: '3' }, 0.4)).toEqual([
      { label: 'infill 10%', settings: { sparse_infill_density: '10%' } },
      { label: 'layers 0.24 mm', settings: { sparse_infill_density: '10%', layer_height: '0.24' } },
      { label: '2 walls', settings: { sparse_infill_density: '10%', layer_height: '0.24', wall_loops: '2' } },
      { label: 'layers 0.28 mm', settings: { sparse_infill_density: '10%', layer_height: '0.28', wall_loops: '2' } },
    ]);
  });
  it("uses PrusaSlicer's keys, and skips what is already at its floor", () => {
    expect(speedUpSteps('prusaslicer', { layer_height: '0.28', fill_density: '8%', perimeters: '2' }, 0.4)).toEqual([]);
    expect(speedUpSteps('prusaslicer', { layer_height: '0.2', fill_density: '20%', perimeters: '2' }, 0.4)[0]).toEqual({ label: 'infill 13%', settings: { fill_density: '13%' } });
  });
});

describe('planning with model settings', () => {
  const printer = { ...newPrinter('p1'), bed: { x: 200, y: 200 }, height: 200, margin: 5 };
  const model = (id: string, settings?: Record<string, string>): Model => ({ id, name: id, file: id, item: `${id}:`, filament: '', yield: 1, size: { x: 30, y: 30, z: 10 }, volume: 1000, rotate: true, ...(settings ? { settings } : {}) });
  it('never puts models with different settings on one plate', () => {
    for (const groupBy of ['auto', 'filament'] as const) {
      const { plates } = planPlates({ models: [model('a'), model('b', { wall_loops: '4' }), model('c', { wall_loops: '4' })], counts: { 'a:': 2, 'b:': 2, 'c:': 2 }, printers: [printer], spacing: 4, groupBy, order: [] });
      expect(plates.map((p) => Object.keys(p.items).sort())).toEqual([['a:'], ['b:', 'c:']]);
    }
  });
});
