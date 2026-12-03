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

/** STL (z up) -> three.js (y up), matching the rotateX(-90°) in loadStl, and back. */
export const stlToThree = ([x, y, z]: Vec3): Vec3 => [x, z, -y];
export const threeToStl = ([x, y, z]: Vec3): Vec3 => [x, -z, y];
export type Vec3 = [number, number, number];

/** Per-triangle unit normal and plane offset, for finding the flat face under the mouse. */
function planes(geometry: THREE.BufferGeometry) {
  const p = geometry.attributes.position!.array as ArrayLike<number>;
  const n = p.length / 9;
  const normals = new Float32Array(n * 3);
  const offsets = new Float32Array(n);
  const areas = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const i = t * 9;
    const ux = p[i + 3]! - p[i]!;
    const uy = p[i + 4]! - p[i + 1]!;
    const uz = p[i + 5]! - p[i + 2]!;
    const vx = p[i + 6]! - p[i]!;
    const vy = p[i + 7]! - p[i + 1]!;
    const vz = p[i + 8]! - p[i + 2]!;
    let cx = uy * vz - uz * vy;
    let cy = uz * vx - ux * vz;
    let cz = ux * vy - uy * vx;
    const len = Math.hypot(cx, cy, cz);
    areas[t] = len / 2;
    if (len > 0) {
      cx /= len;
      cy /= len;
      cz /= len;
    }
    normals.set([cx, cy, cz], t * 3);
    offsets[t] = cx * p[i]! + cy * p[i + 1]! + cz * p[i + 2]!;
  }
  return { p, n, normals, offsets, areas };
}

/** Triangles in the same flat face as triangle `t` (same plane within 1° and 0.05 mm). */
function coplanar(pl: ReturnType<typeof planes>, t: number) {
  const cos = Math.cos(Math.PI / 180);
  const [nx, ny, nz] = [pl.normals[t * 3]!, pl.normals[t * 3 + 1]!, pl.normals[t * 3 + 2]!];
  const d = pl.offsets[t]!;
  const out: number[] = [];
  let area = 0;
  for (let j = 0; j < pl.n; j++) {
    const dot = nx * pl.normals[j * 3]! + ny * pl.normals[j * 3 + 1]! + nz * pl.normals[j * 3 + 2]!;
    if (dot > cos && Math.abs(pl.offsets[j]! - d) < 0.05) {
      out.push(j);
      area += pl.areas[j]!;
    }
  }
  return { triangles: out, areaMm2: area, normal: [nx, ny, nz] as Vec3 };
}

/**
 * Interactive preview: drag to rotate, scroll or pinch to zoom.
 * With `picking`, hovering lights up a flat face and a click picks it (BUILD_SPEC 12.12);
 * `down` (STL coordinates) turns the model so that face sits on the plate.
 */
export function StlPreview({
  model,
  down = null,
  picking = false,
  onPick,
}: {
  model: LoadedModel;
  down?: Vec3 | null;
  picking?: boolean;
  onPick?: (down: Vec3, areaMm2: number) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const placeRef = useRef<(() => void) | null>(null);
  const pickingRef = useRef(picking);
  const onPickRef = useRef(onPick);
  pickingRef.current = picking;
  onPickRef.current = onPick;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    el.appendChild(renderer.domElement);
    const { s, r } = scene(model.geometry);
    const mesh = s.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh)!;
    meshRef.current = mesh;
    const camera = new THREE.PerspectiveCamera(35, 1, r / 100, r * 50);
    const target = model.geometry.boundingSphere!.center;
    camera.position.set(target.x + r * 2.2, target.y + r * 1.8, target.z + r * 2.6);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(target);
    controls.enableDamping = true;

    // Sit the (possibly turned) model on the grid, centred, and aim the camera at it.
    placeRef.current = () => {
      mesh.position.set(0, 0, 0);
      mesh.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(mesh);
      const c = box.getCenter(new THREE.Vector3());
      mesh.position.set(-c.x, -box.min.y, -c.z);
      controls.target.set(0, (box.max.y - box.min.y) / 2, 0);
    };

    // Face picking: a yellow overlay on the face under the mouse.
    const pl = planes(model.geometry);
    const highlight = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: '#ffe600',
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      })
    );
    mesh.add(highlight);
    let hovered: ReturnType<typeof coplanar> | null = null;
    let hoveredSet = new Set<number>();
    const raycaster = new THREE.Raycaster();
    const hit = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      raycaster.setFromCamera(
        new THREE.Vector2(
          ((e.clientX - rect.left) / rect.width) * 2 - 1,
          -((e.clientY - rect.top) / rect.height) * 2 + 1
        ),
        camera
      );
      return raycaster.intersectObject(mesh, false)[0];
    };
    const show = (face: ReturnType<typeof coplanar> | null) => {
      hovered = face;
      hoveredSet = new Set(face?.triangles ?? []);
      const pos = new Float32Array((face?.triangles.length ?? 0) * 9);
      face?.triangles.forEach((t, k) => {
        for (let q = 0; q < 9; q++) pos[k * 9 + q] = pl.p[t * 9 + q]!;
      });
      highlight.geometry.dispose();
      highlight.geometry = new THREE.BufferGeometry();
      highlight.geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    };
    let pending: PointerEvent | null = null;
    const onMove = (e: PointerEvent) => {
      if (!pickingRef.current) {
        if (hovered) show(null);
        return;
      }
      pending = e;
    };
    let downAt: [number, number] | null = null;
    const onDown = (e: PointerEvent) => (downAt = [e.clientX, e.clientY]);
    const onUp = (e: PointerEvent) => {
      if (!pickingRef.current || !downAt) return;
      const moved = Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]);
      downAt = null;
      if (moved > 5) return; // that was a drag to rotate
      const h = hit(e);
      if (h?.faceIndex == null) return;
      const face = coplanar(pl, h.faceIndex);
      show(null);
      onPickRef.current?.(threeToStl(face.normal), face.areaMm2);
    };
    const el2 = renderer.domElement;
    el2.addEventListener('pointermove', onMove);
    el2.addEventListener('pointerdown', onDown);
    el2.addEventListener('pointerup', onUp);
    el2.addEventListener('pointerleave', () => show(null));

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
      if (pending) {
        const h = hit(pending);
        pending = null;
        if (h?.faceIndex == null) {
          if (hovered) show(null);
        } else if (!hoveredSet.has(h.faceIndex)) show(coplanar(pl, h.faceIndex));
      }
      controls.update();
      renderer.render(s, camera);
      frameId = requestAnimationFrame(loop);
    };
    loop();
    return () => {
      cancelAnimationFrame(frameId);
      observer.disconnect();
      controls.dispose();
      highlight.geometry.dispose();
      renderer.dispose();
      el.removeChild(renderer.domElement);
      meshRef.current = null;
      placeRef.current = null;
    };
  }, [model]);

  // Turn the model so the chosen face is on the plate (or back to as-modelled).
  const key = down ? down.join(',') : '';
  useEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    mesh.quaternion.identity();
    if (down) {
      const from = new THREE.Vector3(...stlToThree(down)).normalize();
      mesh.quaternion.setFromUnitVectors(from, new THREE.Vector3(0, -1, 0));
    }
    placeRef.current?.();
  }, [model, key]);

  return (
    <div
      className={`preview${picking ? ' picking' : ''}`}
      ref={host}
      aria-label={
        picking
          ? 'Click the face of your model that should sit on the plate.'
          : '3D preview of your model. Drag to rotate.'
      }
      role="img"
    />
  );
}
