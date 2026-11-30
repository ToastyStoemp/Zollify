import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { iniOf, patchJson, settingsOfGcode, validKey, type Overrides } from './settings.js';
import { splitArgs, type PrinterConfig, type SlicerKind } from './shared.js';
import { settingsOfProject, slicedProject } from './threemf.js';

/**
 * Slicing a plate's 3MF with the slicer its printer is set up for, by its command line:
 *
 * - OrcaSlicer and Bambu Studio: the printer and process JSON with --load-settings, the filament
 *   JSON with --load-filaments, --arrange 0 --orient 0 so the plate stays as planned, --slice 0
 *   and --export-3mf: a .gcode.3mf. A Bambu printer takes that file; for the others its
 *   plate's G-code is taken out of it.
 * - PrusaSlicer: --export-gcode with each .ini --load-ed, --dont-arrange. It writes G-code or
 *   binary G-code (.bgcode), as its printer profile says.
 *
 * A printer's own extra arguments go last, so they can put any of this right.
 */

export interface Sliced {
  /** The file to send to the printer. */
  file: string;
  minutes?: number;
  grams?: number;
  /** The settings it was sliced with, as the slicer resolved them (none for binary G-code). */
  settings?: Overrides;
}

/** The profile files a slice loads: the printer's own, or copies with this plate's settings in them. */
export interface ProfileFiles {
  profiles: string[];
  filament: string;
}

/** The usual install places, for the Browse box to start from. */
export const DEFAULT_PATHS: Record<SlicerKind, string[]> = {
  orca: ['C:\\Program Files\\OrcaSlicer\\orca-slicer.exe', '/Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer', '/usr/bin/orca-slicer'],
  'bambu-studio': ['C:\\Program Files\\Bambu Studio\\bambu-studio.exe', '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio', '/usr/bin/bambu-studio'],
  prusaslicer: ['C:\\Program Files\\Prusa3D\\PrusaSlicer\\prusa-slicer-console.exe', '/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer', '/usr/bin/prusa-slicer'],
};
export const findSlicer = (kind: SlicerKind): string => DEFAULT_PATHS[kind].find((p) => existsSync(p)) ?? '';

/** The command line for a plate. `out` is the file name without extension, in the plate's folder. */
export function sliceArgs(printer: PrinterConfig, input: string, dir: string, out: string, files: ProfileFiles = { profiles: printer.profiles, filament: printer.filamentProfile }): string[] {
  const extra = splitArgs(printer.extraArgs);
  if (printer.slicer === 'prusaslicer') {
    return ['--export-gcode', '--dont-arrange', ...files.profiles.flatMap((p) => ['--load', p]), ...(files.filament ? ['--load', files.filament] : []), '--output', join(dir, `${out}.gcode`), ...extra, input];
  }
  return [
    input,
    ...(files.profiles.length ? ['--load-settings', files.profiles.join(';')] : []),
    ...(files.filament ? ['--load-filaments', files.filament] : []),
    '--arrange', '0',
    '--orient', '0',
    '--slice', '0',
    '--outputdir', dir,
    '--export-3mf', join(dir, `${out}.gcode.3mf`),
    ...extra,
  ];
}

/** What a profile set-up lacks for slicing, or ''. */
export function profileProblem(printer: PrinterConfig, exe: string): string {
  if (!exe) return `Set where ${printer.slicer === 'orca' ? 'OrcaSlicer' : printer.slicer === 'bambu-studio' ? 'Bambu Studio' : 'PrusaSlicer'} is (Setup → Slicers).`;
  if (!printer.profiles.length) return `${printer.name} has no slicer profiles: add them under Printers.`;
  if (printer.slicer !== 'prusaslicer' && !printer.filamentProfile) return `${printer.name} has no filament profile: add one under Printers.`;
  return '';
}

function run(exe: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: 20 * 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const tail = `${stderr || stdout}`.trim().split(/\r?\n/).slice(-6).join(' | ');
        reject(new Error(`The slicer stopped: ${tail || err.message}`));
      } else resolve(`${stdout}`);
    });
  });
}

/** PrusaSlicer's time and filament, from the comments at the end of plain G-code. */
export function gcodeStats(text: string): { minutes?: number; grams?: number } {
  const time = /;\s*estimated printing time(?: \(normal mode\))?\s*=\s*([^\r\n]+)/.exec(text)?.[1];
  let minutes: number | undefined;
  if (time) {
    const part = (u: string): number => Number(new RegExp(`(\\d+)${u}`).exec(time)?.[1] ?? 0);
    const secs = part('d') * 86400 + part('h') * 3600 + part('m') * 60 + part('s');
    if (secs) minutes = Math.round(secs / 60);
  }
  const g = Number(/;\s*(?:total )?filament used \[g\]\s*=\s*([\d.]+)/.exec(text)?.[1]);
  return { minutes, grams: Number.isFinite(g) && g > 0 ? g : undefined };
}

/**
 * The profile files with `settings` in them, written into `dir`. OrcaSlicer and Bambu Studio:
 * copies of the JSON profiles, each key changed where a profile has it, keys none has added to the
 * process profile. PrusaSlicer: the printer's .ini files and one more after them.
 */
export async function profilesWith(printer: PrinterConfig, settings: Overrides, dir: string, out: string): Promise<ProfileFiles> {
  const keep = Object.fromEntries(Object.entries(settings).filter(([k]) => validKey(k)));
  const plain: ProfileFiles = { profiles: printer.profiles, filament: printer.filamentProfile };
  if (!Object.keys(keep).length) return plain;
  if (printer.slicer === 'prusaslicer') {
    const ini = join(dir, `${out}.settings.ini`);
    await writeFile(ini, iniOf(keep));
    // Loaded last, after the filament too, so these win.
    return { profiles: [...printer.profiles, ...(printer.filamentProfile ? [printer.filamentProfile] : [])], filament: ini };
  }
  const read = async (f: string): Promise<Record<string, unknown>> => {
    try {
      return JSON.parse(await readFile(f, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(`The profile ${basename(f)} is not JSON the app can read.`);
    }
  };
  const all = [...printer.profiles, ...(printer.filamentProfile ? [printer.filamentProfile] : [])];
  const docs = await Promise.all(all.map(read));
  const left = new Set(Object.keys(keep));
  const patched = docs.map((d) => {
    const r = patchJson(d, keep);
    for (const k of r.used) left.delete(k);
    return r.profile;
  });
  // Keys no profile has: into the process profile ("type": "process", else the last printer profile).
  if (left.size) {
    const idx = docs.findIndex((d, i) => i < printer.profiles.length && d.type === 'process');
    const at = idx >= 0 ? idx : printer.profiles.length - 1;
    for (const k of left) patched[at]![k] = keep[k];
  }
  const files = await Promise.all(
    patched.map(async (d, i) => {
      const f = join(dir, `${out}.${i}.${basename(all[i]!).replace(/[^\w.-]+/g, '_')}`);
      await writeFile(f, JSON.stringify(d, null, 2));
      return f;
    }),
  );
  return { profiles: files.slice(0, printer.profiles.length), filament: printer.filamentProfile ? files.at(-1)! : '' };
}

export async function slice(exe: string, printer: PrinterConfig, input: string, dir: string, out: string, settings: Overrides = {}): Promise<Sliced> {
  const problem = profileProblem(printer, exe);
  if (problem) throw new Error(problem);
  await run(exe, sliceArgs(printer, input, dir, out, await profilesWith(printer, settings, dir, out)));
  if (printer.slicer === 'prusaslicer') {
    const file = join(dir, `${out}.gcode`);
    if (!existsSync(file)) throw new Error('PrusaSlicer wrote no G-code.');
    // Binary G-code starts with "GCDE": named so, as a Prusa printer expects.
    const fh = await open(file, 'r');
    const head = Buffer.alloc(4);
    await fh.read(head, 0, 4, 0);
    await fh.close();
    if (head.toString('latin1') === 'GCDE') {
      const b = join(dir, `${out}.bgcode`);
      await rename(file, b);
      return { file: b };
    }
    const text = await readFile(file, 'latin1');
    const tail = text.slice(-400_000);
    return { file, ...gcodeStats(tail), settings: settingsOfGcode(tail) };
  }
  const project = join(dir, `${out}.gcode.3mf`);
  if (!existsSync(project)) throw new Error('The slicer wrote no .gcode.3mf.');
  const buf = await readFile(project);
  const sliced = slicedProject(buf);
  const used = settingsOfProject(buf);
  if (printer.kind === 'bambu') return { file: project, minutes: sliced.minutes, grams: sliced.grams, settings: used };
  const gcode = join(dir, `${out}.gcode`);
  await writeFile(gcode, sliced.gcode);
  const stats = gcodeStats(sliced.gcode.subarray(-200_000).toString('latin1'));
  return { file: gcode, minutes: sliced.minutes ?? stats.minutes, grams: sliced.grams ?? stats.grams, settings: used };
}
