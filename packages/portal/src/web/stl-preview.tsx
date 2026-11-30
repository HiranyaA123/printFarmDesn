// three.js preview of an STL in the browser, plus the four 512 × 512 PNG views
// (top, front, side, isometric) uploaded with the model (BUILD_SPEC 6.2 Upload).
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export interface LoadedModel {
  geometry: THREE.BufferGeometry;
  sizeMm: [number, number, number]; // x, y, z of the STL as exported (z up)
  triangles: number;
}

/** Parse an STL. STL is z-up; three.js is y-up, so rotate once here. */
export function loadStl(buffer: ArrayBuffer): LoadedModel {
  const geometry = new STLLoader().parse(buffer);
  if (!geometry.attributes.position?.count) throw new Error('This STL has no triangles.');
  geometry.computeBoundingBox();
  const b = geometry.boundingBox!;
  const sizeMm: [number, number, number] = [
    b.max.x - b.min.x,
    b.max.y - b.min.y,
    b.max.z - b.min.z,
  ];
  geometry.rotateX(-Math.PI / 2);
  geometry.computeBoundingBox();
  const c = geometry.boundingBox!.getCenter(new THREE.Vector3());
  geometry.translate(-c.x, -geometry.boundingBox!.min.y, -c.z); // sit on the "bed", centred
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return { geometry, sizeMm, triangles: geometry.attributes.position!.count / 3 };
}

function scene(geometry: THREE.BufferGeometry) {
  const s = new THREE.Scene();
  s.background = new THREE.Color('#f3f5f7');
  s.add(new THREE.HemisphereLight('#ffffff', '#8a97a3', 1.6));
  const sun = new THREE.DirectionalLight('#ffffff', 1.8);
  sun.position.set(1, 2, 1.5);
  s.add(sun);
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({ color: '#8e9aa6', roughness: 0.55, metalness: 0.05 })
  );
  s.add(mesh);
  const r = geometry.boundingSphere!.radius;
  const grid = new THREE.GridHelper(
    Math.max(50, Math.ceil((r * 3) / 10) * 10),
    10,
    '#b8c1c9',
    '#d5dbe0'
  );
  s.add(grid);
  return { s, r, sun };
}

function frame(
  camera: THREE.OrthographicCamera,
  geometry: THREE.BufferGeometry,
  direction: THREE.Vector3
) {
  const r = geometry.boundingSphere!.radius * 1.15;
  const target = geometry.boundingSphere!.center.clone();
  camera.left = -r;
  camera.right = r;
  camera.top = r;
  camera.bottom = -r;
  camera.near = 0.1;
  camera.far = r * 20;
  camera.position.copy(target).addScaledVector(direction.normalize(), r * 5);
  camera.up.set(0, 1, 0);
  if (Math.abs(direction.y) > 0.99) camera.up.set(0, 0, -1);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
}

export const VIEW_NAMES = ['top', 'front', 'side', 'isometric'] as const;

/** Render the four standard views as PNG blobs. */
export async function renderViews(model: LoadedModel, size = 512): Promise<Blob[]> {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(size, size, false);
  const { s, sun } = scene(model.geometry);
  const camera = new THREE.OrthographicCamera();
  const directions = [
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(1, 0.8, 1),
  ];
  const blobs: Blob[] = [];
  try {
    for (const d of directions) {
      frame(camera, model.geometry, d.clone());
      sun.position.copy(camera.position);
      renderer.render(s, camera);
      blobs.push(
        await new Promise<Blob>((resolve, reject) =>
          renderer.domElement.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('Could not render a preview.'))),
            'image/png'
          )
        )
      );
    }
  } finally {
    renderer.dispose();
  }
  return blobs;
}

/** Interactive preview: drag to rotate, scroll or pinch to zoom. */
export function StlPreview({ model }: { model: LoadedModel }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    el.appendChild(renderer.domElement);
    const { s, r } = scene(model.geometry);
    const camera = new THREE.PerspectiveCamera(35, 1, r / 100, r * 50);
    const target = model.geometry.boundingSphere!.center;
    camera.position.set(target.x + r * 2.2, target.y + r * 1.8, target.z + r * 2.6);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(target);
    controls.enableDamping = true;
    let frameId = 0;
    const resize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    const loop = () => {
      controls.update();
      renderer.render(s, camera);
      frameId = requestAnimationFrame(loop);
    };
    loop();
    return () => {
      cancelAnimationFrame(frameId);
      observer.disconnect();
      controls.dispose();
      renderer.dispose();
      el.removeChild(renderer.domElement);
    };
  }, [model]);
  return (
    <div
      className="preview"
      ref={host}
      aria-label="3D preview of your model. Drag to rotate."
      role="img"
    />
  );
}
