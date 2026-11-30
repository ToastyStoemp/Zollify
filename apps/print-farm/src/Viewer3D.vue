<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Scene } from '../electron/shared';

/**
 * A plate (or one model) in 3D: the bed with its grid and the margin kept free, and every part
 * where the slicer will get it. Drag to turn, right-drag or Shift-drag to move, wheel to zoom;
 * the pointer over a part names it. Z is up, as on the printer.
 */
const props = defineProps<{ scene: Scene }>();
const host = ref<HTMLDivElement | null>(null);
const hovered = ref('');

/** One colour per model, readable on light and dark. */
const PALETTE = [0x3b82c4, 0xd9822b, 0x3f9e6a, 0xb5487a, 0x7a62c9, 0x2a9d9b, 0xc6512f, 0x8a8f2a];

let renderer: THREE.WebGLRenderer | null = null;
let controls: OrbitControls | null = null;
let resize: ResizeObserver | null = null;
let frame = 0;
const disposables: { dispose(): void }[] = [];

/** A 3MF transform (row vectors, translation last) as a three.js matrix. */
function matrixOf(m: number[]): THREE.Matrix4 {
  return new THREE.Matrix4().set(m[0]!, m[3]!, m[6]!, m[9]!, m[1]!, m[4]!, m[7]!, m[10]!, m[2]!, m[5]!, m[8]!, m[11]!, 0, 0, 0, 1);
}

function build(): void {
  const el = host.value;
  if (!el) return;
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  el.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const { bed, margin } = props.scene;

  // The bed: a plate, a 10 mm grid, the margin kept free as a dashed line.
  const plate = new THREE.Mesh(new THREE.BoxGeometry(bed.x, bed.y, 2), new THREE.MeshStandardMaterial({ color: dark ? 0x2a3038 : 0xdfe4ea, roughness: 0.9 }));
  plate.position.set(bed.x / 2, bed.y / 2, -1.01);
  scene.add(plate);
  const grid = new THREE.GridHelper(Math.max(bed.x, bed.y), Math.round(Math.max(bed.x, bed.y) / 10), dark ? 0x4b5562 : 0xb7c0ca, dark ? 0x39414b : 0xc9d0d8);
  grid.rotation.x = Math.PI / 2;
  grid.position.set(Math.max(bed.x, bed.y) / 2, Math.max(bed.x, bed.y) / 2, 0.01);
  // Only the bed's part of a square grid: clip it to the bed.
  const clip = [new THREE.Plane(new THREE.Vector3(-1, 0, 0), bed.x), new THREE.Plane(new THREE.Vector3(0, -1, 0), bed.y)];
  (grid.material as THREE.Material).clippingPlanes = clip;
  renderer.localClippingEnabled = true;
  scene.add(grid);
  if (margin > 0) {
    const pts = [
      [margin, margin],
      [bed.x - margin, margin],
      [bed.x - margin, bed.y - margin],
      [margin, bed.y - margin],
    ].map(([x, y]) => new THREE.Vector3(x, y, 0.05));
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: dark ? 0x9aa5b1 : 0x5a6472, dashSize: 3, gapSize: 3 }));
    line.computeLineDistances();
    scene.add(line);
  }

  // Each model's mesh once, each part an instance of it.
  const geometries = new Map<string, THREE.BufferGeometry>();
  const materials = new Map<string, THREE.Material>();
  props.scene.meshes.forEach((m, i) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
    g.setIndex(new THREE.BufferAttribute(m.indices, 1));
    g.computeVertexNormals();
    geometries.set(m.id, g);
    materials.set(m.id, new THREE.MeshStandardMaterial({ color: PALETTE[i % PALETTE.length], roughness: 0.55, metalness: 0.05 }));
  });
  const names = new Map(props.scene.meshes.map((m) => [m.id, m.name]));
  const parts: THREE.Mesh[] = [];
  let top = 0;
  for (const p of props.scene.parts) {
    const mesh = new THREE.Mesh(geometries.get(p.modelId)!, materials.get(p.modelId)!);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(matrixOf(p.matrix));
    mesh.userData.name = names.get(p.modelId) ?? '';
    scene.add(mesh);
    parts.push(mesh);
    mesh.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(mesh);
    top = Math.max(top, box.max.z);
  }
  disposables.push(...geometries.values(), ...materials.values(), plate.geometry, plate.material as THREE.Material, grid.geometry, grid.material as THREE.Material);

  scene.add(new THREE.HemisphereLight(0xffffff, dark ? 0x222833 : 0x9aa5b1, 1.4));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(bed.x * 0.2, -bed.y * 0.6, Math.max(bed.x, bed.y));
  scene.add(sun);

  // Looking at the bed from the front, a little above, all of it in view.
  const camera = new THREE.PerspectiveCamera(40, 1, 1, 10_000);
  camera.up.set(0, 0, 1);
  const centre = new THREE.Vector3(bed.x / 2, bed.y / 2, top / 3);
  const reach = Math.max(bed.x, bed.y, top) * 1.45;
  camera.position.set(centre.x, centre.y - reach, centre.z + reach * 0.75);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(centre);
  controls.enableDamping = true;
  controls.update();

  const fit = (): void => {
    const w = el.clientWidth || 600;
    const h = el.clientHeight || 400;
    renderer!.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  fit();
  resize = new ResizeObserver(fit);
  resize.observe(el);

  // The part under the pointer, named.
  const ray = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let lit: THREE.Mesh | null = null;
  renderer.domElement.addEventListener('pointermove', (e) => {
    const r = renderer!.domElement.getBoundingClientRect();
    pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(pointer, camera);
    const hit = (ray.intersectObjects(parts, false)[0]?.object as THREE.Mesh | undefined) ?? null;
    if (hit === lit) return;
    if (lit) lit.material = materials.get(props.scene.parts[parts.indexOf(lit)]!.modelId)!;
    lit = hit;
    if (lit) {
      const bright = (lit.material as THREE.MeshStandardMaterial).clone();
      bright.emissive.setHex(0x333333);
      disposables.push(bright);
      lit.material = bright;
    }
    hovered.value = (lit?.userData.name as string | undefined) ?? '';
  });

  const loop = (): void => {
    frame = requestAnimationFrame(loop);
    controls!.update();
    renderer!.render(scene, camera);
  };
  loop();
}

function teardown(): void {
  cancelAnimationFrame(frame);
  resize?.disconnect();
  controls?.dispose();
  for (const d of disposables.splice(0)) d.dispose();
  renderer?.dispose();
  renderer?.domElement.remove();
  renderer = null;
}

onMounted(build);
onBeforeUnmount(teardown);
watch(
  () => props.scene,
  () => {
    teardown();
    build();
  },
);
</script>

<template>
  <div class="viewer">
    <div ref="host" class="canvas"></div>
    <p class="hint muted">{{ hovered || 'Drag to turn · right-drag to move · wheel to zoom' }}</p>
  </div>
</template>

<style scoped>
.viewer { position: relative; width: 100%; height: 100%; }
.canvas { position: absolute; inset: 0; }
.canvas :deep(canvas) { display: block; }
.hint { position: absolute; left: .8rem; bottom: .5rem; margin: 0; font-size: .82rem; pointer-events: none; }
</style>
