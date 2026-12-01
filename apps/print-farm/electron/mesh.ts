import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { readZip } from './zip.js';

/**
 * A model's triangles, read from STL, OBJ or 3MF: what a plate is built from. Units are mm, as
 * all three formats use by default (a 3MF in another unit is scaled to mm).
 */
export interface Mesh {
  /** x, y, z per vertex. */
  positions: Float32Array;
  /** Three vertex indices per triangle. */
  indices: Uint32Array;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

export const MODEL_EXTENSIONS = ['stl', 'obj', '3mf'] as const;
export const isModelFile = (path: string): boolean => (MODEL_EXTENSIONS as readonly string[]).includes(extname(path).slice(1).toLowerCase());

export async function loadMesh(file: string): Promise<Mesh> {
  const buf = await readFile(file);
  const ext = extname(file).slice(1).toLowerCase();
  if (ext === 'stl') return parseStl(buf);
  if (ext === 'obj') return parseObj(buf.toString('utf8'));
  if (ext === '3mf') return parse3mf(buf);
  throw new Error(`Not a model this app reads: ${file} (STL, OBJ or 3MF).`);
}

/** Vertices shared by triangles stored once, so a plate's 3MF stays small. */
class Builder {
  private seen = new Map<string, number>();
  private pos: number[] = [];
  private idx: number[] = [];
  vertex(x: number, y: number, z: number): number {
    const key = `${x},${y},${z}`;
    let i = this.seen.get(key);
    if (i === undefined) {
      i = this.pos.length / 3;
      this.seen.set(key, i);
      this.pos.push(x, y, z);
    }
    return i;
  }
  triangle(a: number, b: number, c: number): void {
    if (a !== b && b !== c && a !== c) this.idx.push(a, b, c);
  }
  mesh(): Mesh {
    if (!this.idx.length) throw new Error('The model has no triangles.');
    return { positions: Float32Array.from(this.pos), indices: Uint32Array.from(this.idx) };
  }
}

export function parseStl(buf: Buffer): Mesh {
  const b = new Builder();
  // Binary: an 80-byte header, a count, 50 bytes per triangle. Some binary files start with
  // "solid" too, so the size decides.
  const count = buf.length >= 84 ? buf.readUInt32LE(80) : -1;
  if (count >= 0 && 84 + count * 50 === buf.length) {
    for (let t = 0; t < count; t++) {
      const at = 84 + t * 50 + 12;
      const v = [0, 1, 2].map((k) => b.vertex(buf.readFloatLE(at + k * 12), buf.readFloatLE(at + k * 12 + 4), buf.readFloatLE(at + k * 12 + 8)));
      b.triangle(v[0]!, v[1]!, v[2]!);
    }
    return b.mesh();
  }
  const text = buf.toString('utf8');
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
  let tri: number[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    tri.push(b.vertex(Number(m[1]), Number(m[2]), Number(m[3])));
    if (tri.length === 3) {
      b.triangle(tri[0]!, tri[1]!, tri[2]!);
      tri = [];
    }
  }
  return b.mesh();
}

export function parseObj(text: string): Mesh {
  const b = new Builder();
  const verts: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'v') verts.push(b.vertex(Number(parts[1]), Number(parts[2]), Number(parts[3])));
    else if (parts[0] === 'f') {
      // "f 1/2/3 4/5/6 ...": the vertex index before the first slash, negative counting back; a polygon as a fan.
      const ids = parts.slice(1).map((p) => {
        const n = parseInt(p.split('/')[0]!, 10);
        return verts[n < 0 ? verts.length + n : n - 1]!;
      });
      for (let i = 1; i + 1 < ids.length; i++) b.triangle(ids[0]!, ids[i]!, ids[i + 1]!);
    }
  }
  return b.mesh();
}

// ── 3MF ──
type Matrix = number[]; // 12 numbers, as 3MF writes a transform: row vectors, translation last
const IDENTITY: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const attrs = (s: string): Record<string, string> => Object.fromEntries([...s.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
const matrix = (s: string | undefined): Matrix => {
  const n = (s ?? '').trim().split(/\s+/).map(Number);
  return n.length === 12 && n.every(Number.isFinite) ? n : IDENTITY;
};
/** a then b. */
export function compose(a: Matrix, b: Matrix): Matrix {
  const r = new Array<number>(12).fill(0);
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      let v = row === 3 ? b[9 + col]! : 0;
      for (let k = 0; k < 3; k++) v += a[row * 3 + k]! * b[k * 3 + col]!;
      r[row * 3 + col] = v;
    }
  }
  return r;
}
const apply = (m: Matrix, x: number, y: number, z: number): [number, number, number] => [
  x * m[0]! + y * m[3]! + z * m[6]! + m[9]!,
  x * m[1]! + y * m[4]! + z * m[7]! + m[10]!,
  x * m[2]! + y * m[5]! + z * m[8]! + m[11]!,
];
const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

interface ObjectEntry {
  mesh?: { verts: number[]; tris: number[] };
  components: { id: string; path?: string; m: Matrix }[];
}
interface ModelPart {
  objects: Map<string, ObjectEntry>;
  items: { id: string; m: Matrix }[];
  scale: number;
}
function parseModelXml(xml: string): ModelPart {
  const unit = /<model\b[^>]*\bunit="([^"]+)"/.exec(xml)?.[1] ?? 'millimeter';
  const objects: ModelPart['objects'] = new Map();
  for (const o of xml.matchAll(/<object\b([^>]*?)(?:\/>|>([\s\S]*?)<\/object>)/g)) {
    const id = attrs(o[1]!).id ?? '';
    const body = o[2] ?? '';
    const entry: ObjectEntry = { components: [] };
    const vs = /<vertices>([\s\S]*?)<\/vertices>/.exec(body);
    if (vs) {
      const verts: number[] = [];
      for (const v of vs[1]!.matchAll(/<vertex\b([^>]*)\/?>/g)) {
        const a = attrs(v[1]!);
        verts.push(Number(a.x), Number(a.y), Number(a.z));
      }
      const tris: number[] = [];
      for (const t of body.matchAll(/<triangle\b([^>]*)\/?>/g)) {
        const a = attrs(t[1]!);
        tris.push(Number(a.v1), Number(a.v2), Number(a.v3));
      }
      entry.mesh = { verts, tris };
    }
    for (const c of body.matchAll(/<component\b([^>]*)\/?>/g)) {
      const a = attrs(c[1]!);
      entry.components.push({ id: a.objectid ?? '', path: a['p:path'], m: matrix(a.transform) });
    }
    objects.set(id, entry);
  }
  const items = [...xml.matchAll(/<item\b([^>]*)\/?>/g)].map((i) => {
    const a = attrs(i[1]!);
    return { id: a.objectid ?? '', m: matrix(a.transform) };
  });
  return { objects, items, scale: UNITS[unit] ?? 1 };
}

/**
 * Every object the build places, as one mesh: components followed into other model files (the
 * production extension, as Bambu Studio and OrcaSlicer save), transforms applied.
 */
export function parse3mf(buf: Buffer): Mesh {
  const zip = readZip(buf);
  const norm = (p: string): string => p.replace(/^\//, '');
  const rels = zip.get('_rels/.rels')?.toString('utf8') ?? '';
  const rootPath = norm(/Target="([^"]+\.model)"/i.exec(rels)?.[1] ?? '3D/3dmodel.model');
  const parts = new Map<string, ModelPart>();
  const part = (path: string): ModelPart => {
    let p = parts.get(path);
    if (!p) {
      const xml = zip.get(path)?.toString('utf8');
      if (xml === undefined) throw new Error(`The 3MF names ${path}, which is not in it.`);
      p = parseModelXml(xml);
      parts.set(path, p);
    }
    return p;
  };
  const b = new Builder();
  const root = part(rootPath);
  const place = (path: string, id: string, m: Matrix, depth: number): void => {
    if (depth > 16) throw new Error('The 3MF nests its components too deep.');
    const o = part(path).objects.get(id);
    if (!o) return;
    const s = part(path).scale;
    if (o.mesh) {
      const map: number[] = [];
      for (let i = 0; i < o.mesh.verts.length; i += 3) {
        const [x, y, z] = apply(m, o.mesh.verts[i]! * s, o.mesh.verts[i + 1]! * s, o.mesh.verts[i + 2]! * s);
        map.push(b.vertex(x, y, z));
      }
      for (let i = 0; i < o.mesh.tris.length; i += 3) b.triangle(map[o.mesh.tris[i]!]!, map[o.mesh.tris[i + 1]!]!, map[o.mesh.tris[i + 2]!]!);
    }
    // A component's translation is in its file's unit; the matrix applies before the parent's.
    for (const c of o.components) place(c.path ? norm(c.path) : path, c.id, compose(c.m.map((v, i) => (i >= 9 ? v * s : v)), m), depth + 1);
  };
  const items = root.items.length ? root.items : [...root.objects.keys()].map((id) => ({ id, m: IDENTITY }));
  for (const it of items) place(rootPath, it.id, it.m.map((v, i) => (i >= 9 ? v * root.scale : v)), 0);
  return b.mesh();
}

export function bounds(mesh: Mesh): Bounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (p[i + k]! < min[k]!) min[k] = p[i + k]!;
      if (p[i + k]! > max[k]!) max[k] = p[i + k]!;
    }
  }
  return { min, max };
}

/** The enclosed volume in mm³ (signed tetrahedra; a mesh that isn't closed gives a rough figure). */
export function volume(mesh: Mesh): number {
  const p = mesh.positions;
  const ix = mesh.indices;
  let v = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t]! * 3;
    const b = ix[t + 1]! * 3;
    const c = ix[t + 2]! * 3;
    v += p[a]! * (p[b + 1]! * p[c + 2]! - p[b + 2]! * p[c + 1]!) - p[a + 1]! * (p[b]! * p[c + 2]! - p[b + 2]! * p[c]!) + p[a + 2]! * (p[b]! * p[c + 1]! - p[b + 1]! * p[c]!);
  }
  return Math.abs(v / 6);
}

/** What the library keeps of a model: its size on the bed and its volume. */
export interface ModelInfo {
  size: { x: number; y: number; z: number };
  /** mm³ */
  volume: number;
  triangles: number;
}
export function modelInfo(mesh: Mesh): ModelInfo {
  const { min, max } = bounds(mesh);
  const r = (n: number): number => Math.round(n * 100) / 100;
  return { size: { x: r(max[0] - min[0]), y: r(max[1] - min[1]), z: r(max[2] - min[2]) }, volume: Math.round(volume(mesh)), triangles: mesh.indices.length / 3 };
}

/** A cube of `size` mm from (0,0,0), for test slices. */
export function cubeMesh(size: number): Mesh {
  const v: number[] = [];
  for (const z of [0, size]) for (const y of [0, size]) for (const x of [0, size]) v.push(x, y, z);
  // Outward faces, counter-clockwise seen from outside.
  const f = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];
  return { positions: Float32Array.from(v), indices: Uint32Array.from(f) };
}
