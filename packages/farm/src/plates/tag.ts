// Tear-away team tags (BUILD_SPEC 12.5). A thin plate with the team code cut
// through it (stencil), joined to the part's first layer by a bridge whose last
// stretch is a thinner notch, so it snaps off at the part's edge.
import type { RulesConfig } from '@print-farm/shared';

type TagConfig = RulesConfig['tag'];

// 5 × 7 pixel font, row 0 at the top.
const FONT: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
};

export function tagPixel(cfg: TagConfig) {
  return Math.max(cfg.charHeightMm / 7, cfg.strokeMm);
}

/**
 * The text as a grid of hole pixels (true = cut through), row 0 at the top,
 * with islands of plate material inside letters reconnected so nothing falls out.
 */
export function stencil(text: string): boolean[][] {
  const chars = [...text.toUpperCase()].map((c) => {
    const g = FONT[c];
    if (!g) throw new Error(`No tag glyph for "${c}"`);
    return g;
  });
  const cols = chars.length * 6 - 1;
  // One pixel of plate around the text so every island test has an outside.
  const W = cols + 2;
  const H = 9;
  const hole = Array.from({ length: H }, () => Array<boolean>(W).fill(false));
  chars.forEach((g, i) =>
    g.forEach((row, r) => [...row].forEach((bit, c) => (hole[r + 1]![i * 6 + c + 1] = bit === '1')))
  );
  // Repeatedly: find material not connected to the border; open one hole pixel
  // between it and connected material (a stencil "bridge").
  for (let guard = 0; guard < 50; guard++) {
    const reach = Array.from({ length: H }, () => Array<boolean>(W).fill(false));
    const stack: Array<[number, number]> = [];
    for (let r = 0; r < H; r++)
      for (let c = 0; c < W; c++)
        if ((r === 0 || c === 0 || r === H - 1 || c === W - 1) && !hole[r]![c]) stack.push([r, c]);
    while (stack.length) {
      const [r, c] = stack.pop()!;
      if (r < 0 || c < 0 || r >= H || c >= W || reach[r]![c] || hole[r]![c]) continue;
      reach[r]![c] = true;
      stack.push([r + 1, c], [r - 1, c], [r, c + 1], [r, c - 1]);
    }
    let fixed = false;
    search: for (let r = 1; r < H - 1; r++)
      for (let c = 1; c < W - 1; c++) {
        if (!hole[r]![c]) continue;
        const n = [
          [r + 1, c],
          [r - 1, c],
          [r, c + 1],
          [r, c - 1],
        ] as const;
        const touchesIsland = n.some(([a, b]) => !hole[a]![b] && !reach[a]![b]);
        const touchesMain = n.some(([a, b]) => !hole[a]![b] && reach[a]![b]);
        if (touchesIsland && touchesMain) {
          hole[r]![c] = false;
          fixed = true;
          break search;
        }
      }
    if (!fixed) break;
  }
  return hole.slice(1, H - 1).map((row) => row.slice(1, W - 1));
}

export interface TagGeometry {
  /** Tag plate rectangle (plate mm). */
  tag: { x: number; y: number; w: number; h: number };
  /** Bridge then notch, from the tag's back edge to the part. */
  bridge: { x: number; y: number; w: number; h: number };
  notch: { x: number; y: number; w: number; h: number };
}

export function tagSize(text: string, cfg: TagConfig): { w: number; h: number } {
  const px = tagPixel(cfg);
  return { w: (text.length * 6 - 1) * px + 2 * cfg.borderMm, h: 7 * px + 2 * cfg.borderMm };
}

/**
 * Lay out a tag whose front-left corner is at (x, y), joined to the part at
 * plate point `attach` (the front of the part's first layer, behind the tag).
 */
export function tagGeometry(
  text: string,
  cfg: TagConfig,
  x: number,
  y: number,
  attach: [number, number]
): TagGeometry {
  const { w, h } = tagSize(text, cfg);
  const tag = { x, y, w, h };
  const end = attach[1] + cfg.overlapMm; // the notch fuses this far into the part's wall
  const notchLen = Math.min(0.8, Math.max(0.3, (attach[1] - (y + h)) / 2)) + cfg.overlapMm;
  const cx = Math.min(
    Math.max(attach[0], x + cfg.bridgeWidthMm / 2),
    x + w - cfg.bridgeWidthMm / 2
  );
  return {
    tag,
    bridge: {
      x: cx - cfg.bridgeWidthMm / 2,
      y: y + h,
      w: cfg.bridgeWidthMm,
      h: end - notchLen - (y + h),
    },
    notch: { x: cx - cfg.notchWidthMm / 2, y: end - notchLen, w: cfg.notchWidthMm, h: notchLen },
  };
}

/** Closed triangle mesh of the tag, bridge and notch (plate coordinates, mm). */
export function tagMesh(text: string, cfg: TagConfig, g: TagGeometry): Float32Array {
  const px = tagPixel(cfg);
  const holes = stencil(text);
  const inset = 0.05; // hole pixels slightly smaller than the grid, so material never touches only at a corner
  const pixels: Array<{ x: number; y: number; w: number; h: number }> = [];
  holes.forEach((row, r) =>
    row.forEach((isHole, c) => {
      if (isHole)
        pixels.push({
          x: g.tag.x + cfg.borderMm + c * px + inset,
          y: g.tag.y + cfg.borderMm + (6 - r) * px + inset,
          w: px - 2 * inset,
          h: px - 2 * inset,
        });
    })
  );
  const rects = [g.tag, g.bridge, g.notch];
  const xs = [
    ...new Set([
      ...rects.flatMap((q) => [q.x, q.x + q.w]),
      ...pixels.flatMap((q) => [q.x, q.x + q.w]),
    ]),
  ].sort((a, b) => a - b);
  const ys = [
    ...new Set([
      ...rects.flatMap((q) => [q.y, q.y + q.h]),
      ...pixels.flatMap((q) => [q.y, q.y + q.h]),
    ]),
  ].sort((a, b) => a - b);
  const inside = (q: { x: number; y: number; w: number; h: number }, cx: number, cy: number) =>
    cx > q.x && cx < q.x + q.w && cy > q.y && cy < q.y + q.h;
  const heights = xs.slice(0, -1).map((x0, i) =>
    ys.slice(0, -1).map((y0, j) => {
      const cx = (x0 + xs[i + 1]!) / 2;
      const cy = (y0 + ys[j + 1]!) / 2;
      if (inside(g.tag, cx, cy)) return pixels.some((q) => inside(q, cx, cy)) ? 0 : cfg.layers;
      if (inside(g.notch, cx, cy)) return cfg.notchLayers;
      if (inside(g.bridge, cx, cy)) return cfg.bridgeLayers;
      return 0;
    })
  );
  return extrude(xs, ys, heights, cfg.layerHeightMm);
}

/** Extrude a stepped height field (whole layers) on a rectilinear grid into a closed mesh. */
export function extrude(xs: number[], ys: number[], heights: number[][], dz: number): Float32Array {
  const out: number[] = [];
  const faces = [
    [0, 3, 2, 1], // bottom
    [4, 5, 6, 7], // top
    [0, 1, 5, 4], // -y
    [1, 2, 6, 5], // +x
    [2, 3, 7, 6], // +y
    [3, 0, 4, 7], // -x
  ];
  const dirs = [
    [0, 0, -1],
    [0, 0, 1],
    [0, -1, 0],
    [1, 0, 0],
    [0, 1, 0],
    [-1, 0, 0],
  ];
  for (let i = 0; i < xs.length - 1; i++)
    for (let j = 0; j < ys.length - 1; j++)
      for (let k = 0; k < (heights[i]![j] ?? 0); k++) {
        const v = [
          [xs[i]!, ys[j]!, k * dz],
          [xs[i + 1]!, ys[j]!, k * dz],
          [xs[i + 1]!, ys[j + 1]!, k * dz],
          [xs[i]!, ys[j + 1]!, k * dz],
          [xs[i]!, ys[j]!, (k + 1) * dz],
          [xs[i + 1]!, ys[j]!, (k + 1) * dz],
          [xs[i + 1]!, ys[j + 1]!, (k + 1) * dz],
          [xs[i]!, ys[j + 1]!, (k + 1) * dz],
        ];
        dirs.forEach(([di, dj, dk], f) => {
          const nk = k + dk!;
          if (nk >= 0 && nk < (heights[i + di!]?.[j + dj!] ?? 0)) return; // neighbour is solid: no face
          const q = faces[f]!;
          for (const n of [q[0], q[1], q[2], q[0], q[2], q[3]]) out.push(...v[n!]!);
        });
      }
  return Float32Array.from(out);
}
