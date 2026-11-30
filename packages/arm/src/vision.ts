// Plate vision (BUILD_SPEC 6.8, 12.10): homography to a top-down plate view
// (vision.mmPerPx) -> compare with the empty-plate reference -> threshold
// (brightness for white PLA combined with the difference) -> open/close -> remove
// specks -> blobs in mm. isClear: total blob area below minClearAreaMm2.
// Top-view row 0 is the BACK of the plate (y = plate depth); the last row is the front.
import type { Detection } from '@print-farm/shared';
import type { VisionConfig } from './config.ts';
import { blank, toGray, type Image } from './image.ts';
import { solve } from './kinematics.ts';

export type Mat3 = number[][];

export function applyH(H: Mat3, [x, y]: [number, number]): [number, number] {
  const w = H[2]![0]! * x + H[2]![1]! * y + H[2]![2]!;
  return [
    (H[0]![0]! * x + H[0]![1]! * y + H[0]![2]!) / w,
    (H[1]![0]! * x + H[1]![1]! * y + H[1]![2]!) / w,
  ];
}

function invert3(m: Mat3): Mat3 {
  const [a, b, c] = m[0]! as [number, number, number];
  const [d, e, f] = m[1]! as [number, number, number];
  const [g, h, i] = m[2]! as [number, number, number];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) throw new Error('Homography is singular.');
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

/** Hartley-normalised least squares (h33 = 1) from >= 4 point pairs, image px -> plate mm. */
export function fitHomography(px: [number, number][], mm: [number, number][]): Mat3 {
  if (px.length < 4 || px.length !== mm.length) throw new Error('Need at least 4 matching points.');
  const norm = (pts: [number, number][]): Mat3 => {
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const d = pts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / pts.length || 1;
    const k = Math.SQRT2 / d;
    return [
      [k, 0, -k * cx],
      [0, k, -k * cy],
      [0, 0, 1],
    ];
  };
  const Tp = norm(px);
  const Tm = norm(mm);
  const a = px.map((p) => applyH(Tp, p));
  const b = mm.map((p) => applyH(Tm, p));
  const rows: number[][] = [];
  const rhs: number[] = [];
  a.forEach(([x, y], i) => {
    const [u, v] = b[i]!;
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    rhs.push(u);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    rhs.push(v);
  });
  const AtA = rows[0]!.map((_, i) =>
    rows[0]!.map((__, j) => rows.reduce((s, r) => s + r[i]! * r[j]!, 0))
  );
  const Atb = rows[0]!.map((_, i) => rows.reduce((s, r, k) => s + r[i]! * rhs[k]!, 0));
  const h = solve(AtA, Atb);
  const Hn: Mat3 = [
    [h[0]!, h[1]!, h[2]!],
    [h[3]!, h[4]!, h[5]!],
    [h[6]!, h[7]!, 1],
  ];
  const mul = (x: Mat3, y: Mat3): Mat3 =>
    x.map((r) => y[0]!.map((_, j) => r.reduce((s, v, k) => s + v * y[k]![j]!, 0)));
  const H = mul(invert3(Tm), mul(Hn, Tp));
  const s = H[2]![2]!;
  return H.map((r) => r.map((v) => v / s));
}

/** Top-down plate view: each output pixel samples the camera image (bilinear). */
export function warpToPlate(frame: Image, H: Mat3, cfg: VisionConfig): Image {
  const [plateW, plateD] = cfg.plateSizeMm;
  const w = Math.round(plateW / cfg.mmPerPx);
  const h = Math.round(plateD / cfg.mmPerPx);
  const Hinv = invert3(H); // plate mm -> image px
  const out = blank(w, h, frame.channels);
  const ch = frame.channels;
  for (let r = 0; r < h; r++)
    for (let c = 0; c < w; c++) {
      const [x, y] = applyH(Hinv, [(c + 0.5) * cfg.mmPerPx, plateD - (r + 0.5) * cfg.mmPerPx]);
      const x0 = Math.floor(x - 0.5);
      const y0 = Math.floor(y - 0.5);
      const fx = x - 0.5 - x0;
      const fy = y - 0.5 - y0;
      if (x0 < 0 || y0 < 0 || x0 + 1 >= frame.width || y0 + 1 >= frame.height) continue;
      for (let k = 0; k < ch; k++) {
        const at = (xx: number, yy: number) => frame.data[(yy * frame.width + xx) * ch + k]!;
        const v =
          at(x0, y0) * (1 - fx) * (1 - fy) +
          at(x0 + 1, y0) * fx * (1 - fy) +
          at(x0, y0 + 1) * (1 - fx) * fy +
          at(x0 + 1, y0 + 1) * fx * fy;
        out.data[(r * w + c) * ch + k] = Math.round(v);
      }
    }
  return out;
}

function disk(radius: number): [number, number][] {
  const o: [number, number][] = [];
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++)
      if (dx * dx + dy * dy <= radius * radius) o.push([dx, dy]);
  return o;
}
function erode(m: Uint8Array, w: number, h: number, se: [number, number][]) {
  const out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      out[y * w + x] = se.every(([dx, dy]) => {
        const xx = x + dx;
        const yy = y + dy;
        return xx < 0 || yy < 0 || xx >= w || yy >= h || m[yy * w + xx] === 1;
      })
        ? 1
        : 0;
  return out;
}
function dilate(m: Uint8Array, w: number, h: number, se: [number, number][]) {
  const out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      out[y * w + x] = se.some(([dx, dy]) => {
        const xx = x + dx;
        const yy = y + dy;
        return xx >= 0 && yy >= 0 && xx < w && yy < h && m[yy * w + xx] === 1;
      })
        ? 1
        : 0;
  return out;
}

export interface Blob {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  area: number;
  orientationDeg: number;
}

/** 8-connected components; drops blobs smaller than minArea (px) from the mask. */
export function blobs(mask: Uint8Array, w: number, h: number, minArea: number): Blob[] {
  const label = new Int32Array(mask.length);
  const out: Blob[] = [];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || label[start]) continue;
    const id = out.length + 1;
    const pix: number[] = [];
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      pix.push(i);
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = yy * w + xx;
          if (mask[j] && !label[j]) {
            label[j] = id;
            stack.push(j);
          }
        }
    }
    if (pix.length < minArea) {
      for (const i of pix) mask[i] = 0;
      continue;
    }
    let minX = w,
      maxX = 0,
      minY = h,
      maxY = 0,
      sx = 0,
      sy = 0;
    for (const i of pix) {
      const x = i % w;
      const y = (i - x) / w;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      sx += x;
      sy += y;
    }
    const cx = sx / pix.length;
    const cy = sy / pix.length;
    let mxx = 0,
      myy = 0,
      mxy = 0;
    for (const i of pix) {
      const x = (i % w) - cx;
      const y = (i - (i % w)) / w - cy;
      mxx += x * x;
      myy += y * y;
      mxy += x * y;
    }
    // Major-axis angle, degrees counter-clockwise from +x with y up (as regionprops).
    const orientationDeg = (-0.5 * Math.atan2(2 * mxy, mxx - myy) * 180) / Math.PI;
    out.push({ minX, maxX, minY, maxY, area: pix.length, orientationDeg });
  }
  return out;
}

/** Top-view pixel blobs -> plate mm (y flipped: row 0 is the back of the plate). */
export function blobsToParts(list: Blob[], mmPerPx: number, heightPx: number): Detection[] {
  return list.map((b) => ({
    xMm: b.minX * mmPerPx,
    yMm: (heightPx - 1 - b.maxY) * mmPerPx,
    wMm: (b.maxX - b.minX + 1) * mmPerPx,
    hMm: (b.maxY - b.minY + 1) * mmPerPx,
    angleDeg: b.orientationDeg,
    areaMm2: b.area * mmPerPx ** 2,
  }));
}

export function isClear(parts: Pick<Detection, 'areaMm2'>[], minClearAreaMm2: number) {
  return parts.reduce((s, p) => s + p.areaMm2, 0) < minClearAreaMm2;
}

/** Find parts in an already-warped top view, given the warped empty-plate reference. */
export function detectParts(top: Image, reference: Image | null, cfg: VisionConfig) {
  const g = toGray(top);
  const ref = reference ? toGray(reference) : null;
  if (ref && ref.length !== g.length)
    throw new Error('Reference image size does not match the plate view.');
  let mask = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i++)
    mask[i] =
      (!ref || Math.abs(g[i]! - ref[i]!) > cfg.diffThreshold) && g[i]! > cfg.brightThreshold
        ? 1
        : 0;
  if (cfg.openRadiusPx > 0) {
    const se = disk(cfg.openRadiusPx);
    mask = dilate(erode(mask, top.width, top.height, se), top.width, top.height, se); // open
    mask = erode(dilate(mask, top.width, top.height, se), top.width, top.height, se); // close
  }
  const minPx = Math.round(cfg.minBlobAreaMm2 / cfg.mmPerPx ** 2);
  const found = blobs(mask, top.width, top.height, minPx);
  return { parts: blobsToParts(found, cfg.mmPerPx, top.height), mask };
}
