import { bounds, type Mesh } from './mesh.js';
import type { PlatePart } from './shared.js';
import { readZip, writeZip } from './zip.js';

/**
 * A plate as a 3MF for the slicer: each model once as an object, each part a build item placed
 * where the planner put it (turned, lying on the bed). The slicer is told not to arrange, so the
 * plate prints as planned.
 */

const num = (n: number): string => String(Math.round(n * 10000) / 10000);
const esc = (s: string): string => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

/** The 3MF transform placing a part: turned 90° when `rot`, its footprint's corner at (x, y), its bottom at z = 0. */
export function partTransform(mesh: Mesh, part: Pick<PlatePart, 'x' | 'y' | 'rot'>): number[] {
  const { min, max } = bounds(mesh);
  // Turned: (x, y) → (-y, x), so x now runs from -max.y and y from min.x.
  const tx = part.x - (part.rot ? -max[1] : min[0]);
  const ty = part.y - (part.rot ? min[0] : min[1]);
  const tz = -min[2];
  return part.rot ? [0, 1, 0, -1, 0, 0, 0, 0, 1, tx, ty, tz] : [1, 0, 0, 0, 1, 0, 0, 0, 1, tx, ty, tz];
}

export function plate3mf(parts: PlatePart[], meshes: Map<string, { name: string; mesh: Mesh }>): Buffer {
  const ids = new Map<string, number>();
  const objects: string[] = [];
  for (const p of parts) {
    if (ids.has(p.modelId)) continue;
    const m = meshes.get(p.modelId);
    if (!m) throw new Error(`No mesh for model ${p.modelId}.`);
    const id = ids.size + 1;
    ids.set(p.modelId, id);
    const pos = m.mesh.positions;
    const ix = m.mesh.indices;
    const v: string[] = [];
    for (let i = 0; i < pos.length; i += 3) v.push(`<vertex x="${num(pos[i]!)}" y="${num(pos[i + 1]!)}" z="${num(pos[i + 2]!)}"/>`);
    const t: string[] = [];
    for (let i = 0; i < ix.length; i += 3) t.push(`<triangle v1="${ix[i]}" v2="${ix[i + 1]}" v3="${ix[i + 2]}"/>`);
    objects.push(`<object id="${id}" name="${esc(m.name)}" type="model"><mesh><vertices>${v.join('')}</vertices><triangles>${t.join('')}</triangles></mesh></object>`);
  }
  const items = parts.map((p) => `<item objectid="${ids.get(p.modelId)}" transform="${partTransform(meshes.get(p.modelId)!.mesh, p).map(num).join(' ')}"/>`);
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
<metadata name="Application">Zollify Print Farm</metadata>
<resources>${objects.join('\n')}</resources>
<build>${items.join('')}</build>
</model>`;
  return writeZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>' },
    { name: '3D/3dmodel.model', data: model },
  ]);
}

/** What a sliced .gcode.3mf (OrcaSlicer, Bambu Studio) holds: its plate's G-code, and the slicer's time and weight. */
export function slicedProject(buf: Buffer): { gcodeName: string; gcode: Buffer; minutes?: number; grams?: number } {
  const zip = readZip(buf);
  const gcodeName = [...zip.keys()].find((k) => /^Metadata\/plate_\d+\.gcode$/.test(k));
  if (!gcodeName) throw new Error('The slicer wrote a 3MF without G-code in it: was it sliced?');
  const info = zip.get('Metadata/slice_info.config')?.toString('utf8') ?? '';
  const meta = (key: string): number | undefined => {
    const v = Number(new RegExp(`key="${key}"\\s+value="([^"]*)"`).exec(info)?.[1]);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const seconds = meta('prediction');
  return { gcodeName, gcode: zip.get(gcodeName)!, minutes: seconds ? Math.round(seconds / 60) : undefined, grams: meta('weight') };
}

/** The settings a sliced .gcode.3mf was made with (OrcaSlicer and Bambu Studio keep them in it). */
export function settingsOfProject(buf: Buffer): Record<string, string> {
  const raw = readZip(buf).get('Metadata/project_settings.config')?.toString('utf8');
  if (!raw) return {};
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, Array.isArray(v) ? String(v[0] ?? '') : String(v)]));
  } catch {
    return {};
  }
}

