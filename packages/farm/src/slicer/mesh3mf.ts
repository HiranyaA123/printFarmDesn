// The oriented mesh from an OrcaSlicer .gcode.3mf: object meshes in 3D/Objects/*.model,
// placed by <component transform> and <build><item transform> in 3D/3dmodel.model.
// A 3MF transform is "m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32" (row vectors):
// p' = (x·m00 + y·m10 + z·m20 + m30, x·m01 + y·m11 + z·m21 + m31, ...).
// Used to keep the slicer's auto-orientation for plate building.
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import type { Mesh } from '../mesh/mesh.ts';

type T = number[]; // 12 numbers
const IDENTITY: T = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const parseT = (s?: string): T => (s ? s.trim().split(/\s+/).map(Number) : IDENTITY);
const apply = (t: T, x: number, y: number, z: number): [number, number, number] => [
  x * t[0]! + y * t[3]! + z * t[6]! + t[9]!,
  x * t[1]! + y * t[4]! + z * t[7]! + t[10]!,
  x * t[2]! + y * t[5]! + z * t[8]! + t[11]!,
];
const arr = <X>(v: X | X[] | undefined): X[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

interface XmlObject {
  id: string;
  mesh?: { vertices: { vertex: unknown }; triangles: { triangle: unknown } };
  components?: { component: unknown };
}

export async function readPlacedMesh(bytes: Uint8Array): Promise<Mesh> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    removeNSPrefix: true,
  });
  const load = async (name: string) => {
    const f = zip.file(name.replace(/^\//, ''));
    if (!f) throw new Error(`${name} missing from the sliced file`);
    return xml.parse(await f.async('string')) as {
      model: { resources: { object: XmlObject | XmlObject[] }; build?: { item: unknown } };
    };
  };
  const root = await load('3D/3dmodel.model');
  const out: number[] = [];
  const emit = async (object: XmlObject, transform: T, file: string) => {
    if (object.mesh) {
      const vs = arr(object.mesh.vertices.vertex as Array<{ x: string; y: string; z: string }>).map(
        (v) => apply(transform, Number(v.x), Number(v.y), Number(v.z))
      );
      for (const t of arr(
        object.mesh.triangles.triangle as Array<{ v1: string; v2: string; v3: string }>
      ))
        for (const k of [t.v1, t.v2, t.v3]) out.push(...vs[Number(k)]!);
    }
    for (const c of arr(
      object.components?.component as Array<{ objectid: string; path?: string; transform?: string }>
    )) {
      const path = c.path ?? file;
      const doc = path === file ? null : await load(path);
      const objects = arr((doc ?? root).model.resources.object);
      const child = objects.find((o) => String(o.id) === String(c.objectid));
      if (!child) throw new Error(`object ${c.objectid} not found in ${path}`);
      await emit(child, compose(parseT(c.transform), transform), path);
    }
  };
  const objects = arr(root.model.resources.object);
  for (const item of arr(
    root.model.build?.item as Array<{ objectid: string; transform?: string }>
  )) {
    const o = objects.find((x) => String(x.id) === String(item.objectid));
    if (o) await emit(o, parseT(item.transform), '3D/3dmodel.model');
  }
  if (!out.length) throw new Error('No mesh in the sliced file');
  return { positions: Float32Array.from(out), triangles: out.length / 9 };
}

/** First apply `inner`, then `outer` (both 3MF row-vector transforms). */
function compose(inner: T, outer: T): T {
  const r: T = new Array(12).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r[i * 3 + j] =
        inner[i * 3]! * outer[j]! +
        inner[i * 3 + 1]! * outer[3 + j]! +
        inner[i * 3 + 2]! * outer[6 + j]!;
  for (let j = 0; j < 3; j++)
    r[9 + j] =
      inner[9]! * outer[j]! +
      inner[10]! * outer[3 + j]! +
      inner[11]! * outer[6 + j]! +
      outer[9 + j]!;
  return r;
}
