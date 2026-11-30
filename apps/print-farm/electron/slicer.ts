import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { splitArgs, type PrinterConfig, type SlicerKind } from './shared.js';
import { slicedProject } from './threemf.js';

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
}

/** The usual install places, for the Browse box to start from. */
export const DEFAULT_PATHS: Record<SlicerKind, string[]> = {
  orca: ['C:\\Program Files\\OrcaSlicer\\orca-slicer.exe', '/Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer', '/usr/bin/orca-slicer'],
  'bambu-studio': ['C:\\Program Files\\Bambu Studio\\bambu-studio.exe', '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio', '/usr/bin/bambu-studio'],
  prusaslicer: ['C:\\Program Files\\Prusa3D\\PrusaSlicer\\prusa-slicer-console.exe', '/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer', '/usr/bin/prusa-slicer'],
};
export const findSlicer = (kind: SlicerKind): string => DEFAULT_PATHS[kind].find((p) => existsSync(p)) ?? '';

/** The command line for a plate. `out` is the file name without extension, in the plate's folder. */
export function sliceArgs(printer: PrinterConfig, input: string, dir: string, out: string): string[] {
  const extra = splitArgs(printer.extraArgs);
  if (printer.slicer === 'prusaslicer') {
    return ['--export-gcode', '--dont-arrange', ...printer.profiles.flatMap((p) => ['--load', p]), ...(printer.filamentProfile ? ['--load', printer.filamentProfile] : []), '--output', join(dir, `${out}.gcode`), ...extra, input];
  }
  return [
    input,
    ...(printer.profiles.length ? ['--load-settings', printer.profiles.join(';')] : []),
    ...(printer.filamentProfile ? ['--load-filaments', printer.filamentProfile] : []),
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

export async function slice(exe: string, printer: PrinterConfig, input: string, dir: string, out: string): Promise<Sliced> {
  const problem = profileProblem(printer, exe);
  if (problem) throw new Error(problem);
  await run(exe, sliceArgs(printer, input, dir, out));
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
    return { file, ...gcodeStats(text.slice(-200_000)) };
  }
  const project = join(dir, `${out}.gcode.3mf`);
  if (!existsSync(project)) throw new Error('The slicer wrote no .gcode.3mf.');
  const sliced = slicedProject(await readFile(project));
  if (printer.kind === 'bambu') return { file: project, minutes: sliced.minutes, grams: sliced.grams };
  const gcode = join(dir, `${out}.gcode`);
  await writeFile(gcode, sliced.gcode);
  const stats = gcodeStats(sliced.gcode.subarray(-200_000).toString('latin1'));
  return { file: gcode, minutes: sliced.minutes ?? stats.minutes, grams: sliced.grams ?? stats.grams };
}
