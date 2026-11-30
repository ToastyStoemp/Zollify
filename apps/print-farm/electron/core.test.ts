import { describe, expect, it } from 'vitest';
import { bounds, compose, modelInfo, parse3mf, parseObj, parseStl, type Mesh } from './mesh';
import { Bin, fits, planPlates, plateLabel } from './plan';
import { newPrinter, type Model, type PlatePart, type PrinterConfig } from './shared';
import { partTransform, plate3mf, slicedProject } from './threemf';
import { readZip, writeZip } from './zip';

/** A w×d×h box from (0,0,0), 12 triangles. */
function box(w: number, d: number, h: number, at: [number, number, number] = [0, 0, 0]): Mesh {
  const v: number[] = [];
  for (const z of [0, h]) for (const y of [0, d]) for (const x of [0, w]) v.push(x + at[0], y + at[1], z + at[2]);
  const f = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];
  return { positions: Float32Array.from(v), indices: Uint32Array.from(f) };
}
function binaryStl(mesh: Mesh): Buffer {
  const n = mesh.indices.length / 3;
  const buf = Buffer.alloc(84 + n * 50);
  buf.writeUInt32LE(n, 80);
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 3; k++) {
      const i = mesh.indices[t * 3 + k]! * 3;
      for (let c = 0; c < 3; c++) buf.writeFloatLE(mesh.positions[i + c]!, 84 + t * 50 + 12 + k * 12 + c * 4);
    }
  }
  return buf;
}

describe('zip', () => {
  it('reads back what it writes', () => {
    const zip = readZip(writeZip([{ name: 'a.txt', data: 'hello' }, { name: 'dir/b.bin', data: Buffer.from([1, 2, 3]) }]));
    expect(zip.get('a.txt')?.toString()).toBe('hello');
    expect([...zip.get('dir/b.bin')!]).toEqual([1, 2, 3]);
  });
  it('says when a file is not a zip', () => {
    expect(() => readZip(Buffer.from('not a zip at all, sorry'))).toThrow(/Not a ZIP/);
  });
});

describe('meshes', () => {
  it('reads a binary STL, sharing vertices', () => {
    const mesh = parseStl(binaryStl(box(20, 10, 5)));
    expect(mesh.positions.length / 3).toBe(8);
    expect(modelInfo(mesh)).toEqual({ size: { x: 20, y: 10, z: 5 }, volume: 1000, triangles: 12 });
  });
  it('reads an ASCII STL', () => {
    const text = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 4 0 0\nvertex 0 3 0\nendloop\nendfacet\nendsolid t\n';
    expect(bounds(parseStl(Buffer.from(text))).max).toEqual([4, 3, 0]);
  });
  it('reads an OBJ, fanning polygons and counting back with negative indices', () => {
    const mesh = parseObj('v 0 0 0\nv 2 0 0\nv 2 2 0\nv 0 2 0\nf 1/1 2/2 3/3 -1\n');
    expect(mesh.indices.length).toBe(6);
  });
  it('reads a 3MF with components in another model file, in centimetres, transforms applied', () => {
    const cube = box(1, 1, 1);
    const verts = Array.from({ length: 8 }, (_, i) => `<vertex x="${cube.positions[i * 3]}" y="${cube.positions[i * 3 + 1]}" z="${cube.positions[i * 3 + 2]}"/>`).join('');
    const tris = Array.from({ length: 12 }, (_, i) => `<triangle v1="${cube.indices[i * 3]}" v2="${cube.indices[i * 3 + 1]}" v3="${cube.indices[i * 3 + 2]}"/>`).join('');
    const part = `<model unit="centimeter"><resources><object id="1"><mesh><vertices>${verts}</vertices><triangles>${tris}</triangles></mesh></object></resources></model>`;
    const root = `<model unit="centimeter" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources><object id="2"><components><component p:path="/3D/Objects/part.model" objectid="1" transform="2 0 0 0 1 0 0 0 1 0 0 0"/></components></object></resources><build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 10 0 0"/></build></model>`;
    const buf = writeZip([
      { name: '_rels/.rels', data: '<Relationships><Relationship Target="/3D/3dmodel.model" Id="r" Type="x"/></Relationships>' },
      { name: '3D/3dmodel.model', data: root },
      { name: '3D/Objects/part.model', data: part },
    ]);
    const b = bounds(parse3mf(buf));
    expect(b.min).toEqual([100, 0, 0]);
    expect(b.max).toEqual([120, 10, 10]);
  });
  it('composes transforms: the first, then the second', () => {
    const turn = [0, 1, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0];
    const move = [1, 0, 0, 0, 1, 0, 0, 0, 1, 5, 0, 0];
    expect(compose(turn, move).slice(9)).toEqual([5, 0, 0]);
    expect(compose(move, turn).slice(9)).toEqual([0, 5, 0]);
  });
});

const printer = (id: string, extra: Partial<PrinterConfig> = {}): PrinterConfig => ({ ...newPrinter(id), name: id, bed: { x: 200, y: 200 }, height: 200, margin: 5, ...extra });
const model = (id: string, x: number, y: number, extra: Partial<Model> = {}): Model => ({ id, name: id, file: `${id}.stl`, item: `${id}:`, filament: '', yield: 1, size: { x, y, z: 10 }, volume: 1000, rotate: true, ...extra });
const overlap = (a: PlatePart, b: PlatePart): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('packing', () => {
  it('fills a bin without overlaps, turning a part when that is the only way in', () => {
    const bin = new Bin(100, 50);
    expect(bin.insert(60, 50, false)).toMatchObject({ x: 0, y: 0 });
    expect(bin.insert(50, 40, true)).toMatchObject({ x: 60, rot: true, w: 40, h: 50 });
    expect(bin.insert(10, 10, true)).toBeNull();
  });
  it('plans plates that stay on the bed, keep their spacing and never overlap', () => {
    const { plates, unplaced } = planPlates({ models: [model('a', 40, 30), model('b', 25, 25)], counts: { 'a:': 13, 'b:': 9 }, printers: [printer('p1')], spacing: 4, groupBy: 'filament', order: [] });
    expect(unplaced).toEqual([]);
    const parts = plates.flatMap((p) => p.parts);
    expect(parts).toHaveLength(22);
    for (const p of plates) {
      for (const [i, a] of p.parts.entries()) {
        expect(a.x).toBeGreaterThanOrEqual(5);
        expect(a.y).toBeGreaterThanOrEqual(5);
        expect(a.x + a.w).toBeLessThanOrEqual(195);
        expect(a.y + a.h).toBeLessThanOrEqual(195);
        for (const b of p.parts.slice(i + 1)) {
          expect(overlap({ ...a, w: a.w + 4, h: a.h + 4 }, b) && overlap(a, { ...b, w: b.w + 4, h: b.h + 4 })).toBe(false);
        }
      }
    }
    expect(plates.reduce((n, p) => n + (p.items['a:'] ?? 0), 0)).toBe(13);
  });
  it('counts copies by yield, and prints enough', () => {
    const { plates } = planPlates({ models: [model('set', 30, 30, { yield: 4 })], counts: { 'set:': 9 }, printers: [printer('p1')], spacing: 2, groupBy: 'filament', order: [] });
    expect(plates[0]!.parts).toHaveLength(3);
    expect(plates[0]!.items).toEqual({ 'set:': 12 });
  });
  it('keeps filaments apart, sends each to the printer that has it loaded', () => {
    const { plates } = planPlates({
      models: [model('red', 20, 20, { filament: 'PLA Red' }), model('black', 20, 20, { filament: 'pla black' })],
      counts: { 'red:': 2, 'black:': 2 },
      printers: [printer('p1', { filament: 'PLA Black' }), printer('p2', { filament: 'PLA Red' })],
      spacing: 2,
      groupBy: 'filament',
      order: [],
    });
    expect(plates.map((p) => [p.printerId, Object.keys(p.items)])).toEqual(
      expect.arrayContaining([
        ['p2', ['red:']],
        ['p1', ['black:']],
      ]),
    );
  });
  it('spreads plates over printers by the work they have, and puts the first items first', () => {
    const { plates } = planPlates({ models: [model('a', 180, 180), model('b', 180, 180)], counts: { 'a:': 2, 'b:': 2 }, printers: [printer('p1'), printer('p2')], spacing: 0, groupBy: 'filament', order: ['b:'], load: { p1: 20 } });
    expect(plates.map((p) => p.printerId)).toEqual(['p2', 'p2', 'p1', 'p2']);
    expect(Object.keys(plates[0]!.items)).toEqual(['b:']);
    expect(plates.map((p) => p.n)).toEqual([1, 2, 3, 4]);
  });
  it('fills the last plate of a model with more of it: 8 wanted, a plate fits 9, 9 printed', () => {
    // 50 mm squares with 6 mm spacing on a 200 mm bed (5 mm margins): 3 × 3 fit.
    const { plates } = planPlates({ models: [model('dragon', 50, 50)], counts: { 'dragon:': 8 }, printers: [printer('p1')], spacing: 6, groupBy: 'model', order: [], fill: true });
    expect(plates).toHaveLength(1);
    expect(plates[0]!.items).toEqual({ 'dragon:': 9 });
    expect(plates[0]!.extra).toEqual({ 'dragon:': 1 });
    // 11 wanted: one full plate, the second filled up too.
    const two = planPlates({ models: [model('dragon', 50, 50)], counts: { 'dragon:': 11 }, printers: [printer('p1')], spacing: 6, groupBy: 'model', order: [], fill: true }).plates;
    expect(two.map((p) => [p.items['dragon:'], p.extra?.['dragon:']])).toEqual([[9, undefined], [9, 7]]);
  });
  it('fills by prints, counting copies by yield; a mixed plate with the model it holds most of', () => {
    const set = planPlates({ models: [model('set', 50, 50, { yield: 4 })], counts: { 'set:': 5 }, printers: [printer('p1')], spacing: 6, groupBy: 'model', order: [], fill: true }).plates[0]!;
    expect(set.parts).toHaveLength(9);
    expect(set.items).toEqual({ 'set:': 36 });
    expect(set.extra).toEqual({ 'set:': 28 });
    const mixed = planPlates({ models: [model('a', 50, 50), model('b', 50, 50)], counts: { 'a:': 1, 'b:': 2 }, printers: [printer('p1')], spacing: 6, groupBy: 'filament', order: [], fill: true }).plates;
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.items).toEqual({ 'a:': 1, 'b:': 8 });
    expect(mixed[0]!.extra).toEqual({ 'b:': 6 });
  });
  describe('auto', () => {
    // 50 mm squares: 9 to a 200 mm bed. Time goes by volume: 1000 mm³ ≈ 7 min, 10000 ≈ 43 min.
    const quick = (id: string, extra: Partial<Model> = {}): Model => model(id, 50, 50, { volume: 1000, ...extra });
    const slow = (id: string): Model => model(id, 50, 50, { volume: 10_000 });
    const auto = (models: Model[], counts: Record<string, number>, extra: Partial<Parameters<typeof planPlates>[0]> = {}) =>
      planPlates({ models, counts, printers: [printer('p1')], spacing: 6, groupBy: 'auto', order: [], ...extra }).plates.map((p) => p.items);
    it('gives a model that fills plates plates of its own, and puts the leftovers of similar models together', () => {
      expect(auto([quick('dragon'), quick('frog')], { 'dragon:': 12, 'frog:': 4 })).toEqual([{ 'dragon:': 9 }, { 'dragon:': 3, 'frog:': 4 }]);
    });
    it('keeps prints that take much longer apart', () => {
      expect(auto([quick('dragon'), slow('vase')], { 'dragon:': 3, 'vase:': 2 })).toEqual([{ 'dragon:': 3 }, { 'vase:': 2 }]);
      // Within 10×, they may share.
      expect(auto([quick('dragon'), slow('vase')], { 'dragon:': 3, 'vase:': 2 }, { mixWithin: 10 })).toEqual([{ 'dragon:': 3, 'vase:': 2 }]);
    });
    it('never mixes filaments', () => {
      expect(auto([quick('red', { filament: 'PLA Red' }), quick('black', { filament: 'PLA Black' })], { 'red:': 2, 'black:': 2 })).toEqual([{ 'black:': 2 }, { 'red:': 2 }]);
    });
    it('fills a shared plate with the model it holds most of', () => {
      const plates = planPlates({ models: [quick('dragon'), quick('frog')], counts: { 'dragon:': 3, 'frog:': 1 }, printers: [printer('p1')], spacing: 6, groupBy: 'auto', order: [], fill: true }).plates;
      expect(plates.map((p) => [p.items, p.extra])).toEqual([[{ 'dragon:': 8, 'frog:': 1 }, { 'dragon:': 5 }]]);
    });
    it('counts an exactly full plate as full, not a leftover', () => {
      expect(auto([quick('dragon'), quick('frog')], { 'dragon:': 9, 'frog:': 1 })).toEqual([{ 'dragon:': 9 }, { 'frog:': 1 }]);
    });
  });
  it('without fill, prints only what is wanted', () => {
    const { plates } = planPlates({ models: [model('dragon', 50, 50)], counts: { 'dragon:': 8 }, printers: [printer('p1')], spacing: 6, groupBy: 'model', order: [] });
    expect(plates[0]!.items).toEqual({ 'dragon:': 8 });
  });
  it('one model per plate when asked', () => {
    const { plates } = planPlates({ models: [model('a', 20, 20), model('b', 20, 20)], counts: { 'a:': 2, 'b:': 2 }, printers: [printer('p1')], spacing: 2, groupBy: 'model', order: [] });
    expect(plates.map((p) => Object.keys(p.items))).toEqual([['a:'], ['b:']]);
  });
  it('names what fits no printer', () => {
    const res = planPlates({ models: [model('tall', 20, 20, { size: { x: 20, y: 20, z: 300 } }), model('wide', 300, 20)], counts: { 'tall:': 1, 'wide:': 2 }, printers: [printer('p1')], spacing: 2, groupBy: 'filament', order: [] });
    expect(res.plates).toEqual([]);
    expect(res.unplaced).toEqual([
      { modelId: 'tall', prints: 1, reason: 'Taller than every printer can print.' },
      { modelId: 'wide', prints: 2, reason: 'Bigger than every bed.' },
    ]);
  });
  it('fits a long part turned when the model may turn, not otherwise', () => {
    expect(fits(model('l', 20, 250), printer('p'), 0)).toBe(false);
    expect(fits(model('l', 250, 20, { rotate: true }), printer('p', { bed: { x: 100, y: 300 } }), 0)).toBe(true);
    expect(fits(model('l', 250, 20, { rotate: false }), printer('p', { bed: { x: 100, y: 300 } }), 0)).toBe(false);
  });
  it('labels a plate', () => {
    expect(plateLabel({ n: 3, filament: 'PLA Black', parts: [{} as PlatePart, {} as PlatePart] })).toBe('Plate 3 · PLA Black · 2 parts');
  });
});

describe('plate 3MF', () => {
  it('places each part where the planner put it, turned and on the bed', () => {
    const mesh = box(20, 10, 5, [-50, 7, 3]);
    const flat = partTransform(mesh, { x: 30, y: 40, rot: false });
    expect(flat.slice(9)).toEqual([80, 33, -3]);
    // Turned, x spans what was y (10 mm) and starts at the part's x.
    const t = partTransform(mesh, { x: 30, y: 40, rot: true });
    const corner = (x: number, y: number): [number, number] => [x * t[0]! + y * t[3]! + t[9]!, x * t[1]! + y * t[4]! + t[10]!];
    const xs = [corner(-50, 7), corner(-30, 17), corner(-50, 17), corner(-30, 7)];
    expect(Math.min(...xs.map((c) => c[0]))).toBe(30);
    expect(Math.max(...xs.map((c) => c[0]))).toBe(40);
    expect(Math.min(...xs.map((c) => c[1]))).toBe(40);
    expect(Math.max(...xs.map((c) => c[1]))).toBe(60);
  });
  it('writes a 3MF that reads back with every part where it belongs', () => {
    const meshes = new Map([['m', { name: 'Cube <1>', mesh: box(10, 10, 10) }]]);
    const parts: PlatePart[] = [
      { modelId: 'm', x: 5, y: 5, rot: false, w: 10, h: 10 },
      { modelId: 'm', x: 50, y: 60, rot: true, w: 10, h: 10 },
    ];
    const buf = plate3mf(parts, meshes);
    const xml = readZip(buf).get('3D/3dmodel.model')!.toString();
    expect(xml.match(/<object /g)).toHaveLength(1);
    expect(xml.match(/<item /g)).toHaveLength(2);
    expect(xml).toContain('name="Cube &lt;1&gt;"');
    const b = bounds(parse3mf(buf));
    expect(b.min).toEqual([5, 5, 0]);
    expect(b.max).toEqual([60, 70, 10]);
  });
  it("reads a sliced project's G-code, time and weight", () => {
    const buf = writeZip([
      { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
      { name: 'Metadata/slice_info.config', data: '<config><plate><metadata key="prediction" value="5430"/><metadata key="weight" value="41.27"/></plate></config>' },
    ]);
    expect(slicedProject(buf)).toMatchObject({ gcodeName: 'Metadata/plate_1.gcode', minutes: 91, grams: 41.27 });
    expect(() => slicedProject(writeZip([{ name: '3D/3dmodel.model', data: '' }]))).toThrow(/without G-code/);
  });
});
