// Forward and inverse kinematics from the AM-ARM200 URDF
// (github.com/liyiteng/AM-ARM, am-arm200/urdf/urdf/am-arm200.urdf, Apache-2.0).
// Positions are in mm in the arm base frame. IK is damped least squares with
// numerical Jacobians: the pusher tip must reach the point with the tool's
// "down axis" pointing straight down (rotation about the vertical is free).
// Joint angles are clamped to the measured safe ranges at every iteration.
import { XMLParser } from 'fast-xml-parser';

export type Vec3 = [number, number, number];
export type Mat4 = number[][]; // 4x4, rows

export interface UrdfJoint {
  name: string;
  type: 'revolute' | 'continuous' | 'fixed' | 'prismatic';
  parent: string;
  child: string;
  xyz: Vec3; // metres
  rpy: Vec3;
  axis: Vec3;
}

const nums = (s: unknown, fallback: Vec3): Vec3 => {
  if (typeof s !== 'string') return fallback;
  const v = s.trim().split(/\s+/).map(Number);
  return v.length === 3 && v.every(Number.isFinite) ? (v as Vec3) : fallback;
};

export function parseUrdf(xml: string): UrdfJoint[] {
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml) as {
    robot?: { joint?: unknown };
  };
  const raw = doc.robot?.joint;
  const list = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Record<string, any>[];
  return list.map((j) => ({
    name: String(j.name),
    type: j.type,
    parent: String(j.parent?.link),
    child: String(j.child?.link),
    xyz: nums(j.origin?.xyz, [0, 0, 0]),
    rpy: nums(j.origin?.rpy, [0, 0, 0]),
    axis: nums(j.axis?.xyz, [1, 0, 0]),
  }));
}

// ---- small matrix helpers ----
export const identity = (): Mat4 => [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];
export function mul(a: Mat4, b: Mat4): Mat4 {
  return a.map((row) => b[0]!.map((_, j) => row.reduce((s, v, k) => s + v * b[k]![j]!, 0)));
}
function rot(axis: Vec3, angle: number): Mat4 {
  const n = Math.hypot(...axis) || 1;
  const [x, y, z] = axis.map((v) => v / n) as Vec3;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y, 0],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x, 0],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c, 0],
    [0, 0, 0, 1],
  ];
}
export function translate([x, y, z]: Vec3): Mat4 {
  return [
    [1, 0, 0, x],
    [0, 1, 0, y],
    [0, 0, 1, z],
    [0, 0, 0, 1],
  ];
}
/** URDF fixed-axis roll, pitch, yaw: R = Rz(yaw) Ry(pitch) Rx(roll). */
function rpyMatrix([r, p, y]: Vec3): Mat4 {
  return mul(rot([0, 0, 1], y), mul(rot([0, 1, 0], p), rot([1, 0, 0], r)));
}
export function apply(T: Mat4, p: Vec3): Vec3 {
  return [0, 1, 2].map(
    (i) => T[i]![0]! * p[0] + T[i]![1]! * p[1] + T[i]![2]! * p[2] + T[i]![3]!
  ) as Vec3;
}
function rotate(T: Mat4, v: Vec3): Vec3 {
  return [0, 1, 2].map((i) => T[i]![0]! * v[0] + T[i]![1]! * v[1] + T[i]![2]! * v[2]) as Vec3;
}
export function invertRigid(T: Mat4): Mat4 {
  const R = [0, 1, 2].map((i) => [0, 1, 2].map((j) => T[j]![i]!));
  const t = [0, 1, 2].map(
    (i) => -(R[i]![0]! * T[0]![3]! + R[i]![1]! * T[1]![3]! + R[i]![2]! * T[2]![3]!)
  );
  return [...R.map((r, i) => [...r, t[i]!]), [0, 0, 0, 1]];
}

/** Solve A x = b (small, dense) by Gaussian elimination with partial pivoting. */
export function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) throw new Error('Singular matrix.');
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((r, i) => r[n]! / r[i]!);
}

export interface ToolConfig {
  parentLink: string;
  offsetMm: Vec3;
  downAxis: Vec3;
  gripperRad: number;
}

export interface IkResult {
  q: number[];
  ok: boolean;
  positionErrorMm: number;
  axisError: number;
}

export class ArmModel {
  readonly chain: UrdfJoint[]; // base -> tool parent link
  /** For each chain joint, its index in the config's joint order (-1 when fixed). */
  readonly chainIndex: number[];
  readonly jointCount: number;
  readonly tool: ToolConfig;
  readonly #toolT: Mat4;

  /** jointNames: the config's urdfJoint names, in the config's order. */
  constructor(joints: UrdfJoint[], jointNames: string[], tool: ToolConfig) {
    const byChild = new Map(joints.map((j) => [j.child, j]));
    const chain: UrdfJoint[] = [];
    for (let j = byChild.get(tool.parentLink); j; j = byChild.get(j.parent)) chain.unshift(j);
    if (!chain.length) throw new Error(`Link "${tool.parentLink}" is not in the URDF.`);
    const movable = joints.filter((j) => j.type !== 'fixed').map((j) => j.name);
    const unknown = jointNames.filter((n) => !movable.includes(n));
    if (unknown.length) throw new Error(`Joints not in the URDF: ${unknown.join(', ')}.`);
    for (const j of chain)
      if (j.type === 'prismatic') throw new Error(`Prismatic joint ${j.name} is not supported.`);
    this.chain = chain;
    this.chainIndex = chain.map((j) => (j.type === 'fixed' ? -1 : jointNames.indexOf(j.name)));
    const missing = chain.filter((j, i) => j.type !== 'fixed' && this.chainIndex[i]! < 0);
    if (missing.length)
      throw new Error(`Config is missing joints: ${missing.map((j) => j.name).join(', ')}.`);
    this.jointCount = jointNames.length;
    this.tool = tool;
    this.#toolT = translate(tool.offsetMm.map((v) => v / 1000) as Vec3);
  }

  /** Pose of the pusher tip in the base frame (translation in mm). */
  fkPose(q: number[]): Mat4 {
    let T = identity();
    this.chain.forEach((j, i) => {
      T = mul(T, mul(translate(j.xyz), rpyMatrix(j.rpy)));
      const k = this.chainIndex[i]!;
      if (k >= 0) T = mul(T, rot(j.axis, q[k]!));
    });
    T = mul(T, this.#toolT);
    return T.map((row, r) => (r < 3 ? row.map((v, c) => (c === 3 ? v * 1000 : v)) : row));
  }

  fk(q: number[]): Vec3 {
    const T = this.fkPose(q);
    return [T[0]![3]!, T[1]![3]!, T[2]![3]!];
  }

  #error(q: number[], target: Vec3): number[] {
    const T = this.fkPose(q);
    const a = rotate(T, this.tool.downAxis);
    const n = Math.hypot(...a) || 1;
    const W = 100; // 1 unit of axis error weighs like 100 mm
    return [
      target[0] - T[0]![3]!,
      target[1] - T[1]![3]!,
      target[2] - T[2]![3]!,
      W * (0 - a[0] / n),
      W * (0 - a[1] / n),
      W * (-1 - a[2] / n),
    ];
  }

  ik(target: Vec3, seed: number[], limits: [number, number][]): IkResult {
    const vars = [...new Set(this.chainIndex.filter((k) => k >= 0))];
    const clamp = (q: number[]) =>
      q.map((v, k) => {
        const [lo, hi] = limits[k]!;
        const m = 1e-3;
        return Math.min(hi - m, Math.max(lo + m, v));
      });
    const holdOthers = (q: number[]) =>
      q.map((v, k) => (vars.includes(k) ? v : this.tool.gripperRad));
    const starts: number[][] = [seed, limits.map(([lo, hi]) => (lo + hi) / 2)];
    let s = 12345; // deterministic restarts
    const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let k = 0; k < 6; k++) starts.push(limits.map(([lo, hi]) => lo + rand() * (hi - lo)));

    let best: IkResult = { q: seed, ok: false, positionErrorMm: Infinity, axisError: Infinity };
    for (const start of starts) {
      let q = clamp(holdOthers([...start]));
      for (let it = 0; it < 200; it++) {
        const e = this.#error(q, target);
        const pos = Math.hypot(e[0]!, e[1]!, e[2]!);
        const ax = Math.hypot(e[3]!, e[4]!, e[5]!) / 100;
        if (pos + ax * 100 < best.positionErrorMm + best.axisError * 100)
          best = { q, ok: false, positionErrorMm: pos, axisError: ax };
        if (pos < 0.5 && ax < 0.02) return { q, ok: true, positionErrorMm: pos, axisError: ax };
        // Numerical Jacobian (6 x vars) of the error.
        const h = 1e-5;
        const J = vars.map((k) => {
          const qh = [...q];
          qh[k]! += h;
          const eh = this.#error(qh, target);
          return e.map((v, r) => (v - eh[r]!) / h); // d(position)/dq = -d(error)/dq
        }); // J[var][row]
        const lambda = 2;
        const JJt = e.map((_, r) =>
          e.map(
            (__, c) =>
              vars.reduce((sum, _v, i) => sum + J[i]![r]! * J[i]![c]!, 0) +
              (r === c ? lambda ** 2 : 0)
          )
        );
        let y: number[];
        try {
          y = solve(JJt, e);
        } catch {
          break;
        }
        const dq = vars.map((_, i) => J[i]!.reduce((sum, v, r) => sum + v * y[r]!, 0));
        const big = Math.max(...dq.map(Math.abs));
        const scale = big > 0.2 ? 0.2 / big : 1;
        const next = [...q];
        vars.forEach((k, i) => (next[k]! += dq[i]! * scale));
        q = clamp(next);
      }
    }
    return best;
  }
}

/** Plate frame -> arm base frame with the 4x4 transform from calibratePlateFrame. */
export const toArm = (T: Mat4, pPlate: Vec3) => apply(T, pPlate);

/** Three touched points (arm frame, mm) -> plate->arm transform. Origin at the
 *  front-left touch, x toward front-right, y toward back-left, z up from the plate
 *  surface (Gram-Schmidt so the axes are exactly orthonormal). */
export function fitPlateFrame(frontLeft: Vec3, frontRight: Vec3, backLeft: Vec3): Mat4 {
  const sub = (a: Vec3, b: Vec3) => a.map((v, i) => v - b[i]!) as Vec3;
  const norm = (a: Vec3) => a.map((v) => v / Math.hypot(...a)) as Vec3;
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const x = norm(sub(frontRight, frontLeft));
  let y = sub(backLeft, frontLeft);
  y = norm(y.map((v, i) => v - dot(x, y) * x[i]!) as Vec3);
  const z: Vec3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  return [
    [x[0], y[0], z[0], frontLeft[0]],
    [x[1], y[1], z[1], frontLeft[1]],
    [x[2], y[2], z[2], frontLeft[2]],
    [0, 0, 0, 1],
  ];
}
