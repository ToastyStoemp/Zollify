import type { Scene } from '../electron/shared';

/**
 * A model's picture when its product has none: drawn once with three.js (loaded only then) from
 * the front and a little above, in the app's blue, on a transparent ground, as a small WebP.
 */
export async function renderThumb(scene: Scene, size = 160): Promise<string> {
  const THREE = await import('three');
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(size, size);
  const world = new THREE.Scene();
  const box = new THREE.Box3();
  const disposables: { dispose(): void }[] = [renderer];
  try {
    const material = new THREE.MeshStandardMaterial({ color: 0x3b82c4, roughness: 0.55 });
    disposables.push(material);
    for (const m of scene.meshes) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
      g.setIndex(new THREE.BufferAttribute(m.indices, 1));
      g.computeVertexNormals();
      disposables.push(g);
      const mesh = new THREE.Mesh(g, material);
      world.add(mesh);
      box.expandByObject(mesh);
    }
    world.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.5));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(0.4, -1, 1.2);
    world.add(sun);
    const centre = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2 || 10;
    const camera = new THREE.PerspectiveCamera(30, 1, radius / 100, radius * 100);
    camera.up.set(0, 0, 1);
    // Far enough that the bounding sphere fills the frame.
    const dist = radius / Math.sin((30 / 2) * (Math.PI / 180));
    camera.position.set(centre.x + dist * 0.35, centre.y - dist * 0.8, centre.z + dist * 0.5);
    camera.lookAt(centre);
    renderer.render(world, camera);
    return renderer.domElement.toDataURL('image/webp', 0.8);
  } finally {
    for (const d of disposables) d.dispose();
  }
}
