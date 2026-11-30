// Annotates the top-down plate view for the TV and writes it atomically to
// <framesDir>/<printerId>.png. Colours: detections green, expected footprints
// blue, push paths orange.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Footprint } from '@print-farm/shared';
import { PRINTER_ID } from './config.ts';
import { encodePng, toRgb, type Image } from './image.ts';
import type { Stroke } from './planner.ts';

type Rgb = [number, number, number];
const GREEN: Rgb = [40, 220, 90];
const BLUE: Rgb = [60, 140, 255];
const ORANGE: Rgb = [255, 150, 30];

function paint(img: Image, x: number, y: number, rgb: Rgb) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  img.data.set(rgb, (y * img.width + x) * 3);
}

/** r in plate mm (y up); image row 0 is the plate's back edge. 2 px thick. */
function box(img: Image, r: Footprint, mmPerPx: number, rgb: Rgb) {
  const c1 = Math.round(r.xMm / mmPerPx);
  const c2 = Math.round((r.xMm + r.wMm) / mmPerPx) - 1;
  const r1 = img.height - Math.round((r.yMm + r.hMm) / mmPerPx);
  const r2 = img.height - 1 - Math.round(r.yMm / mmPerPx);
  for (let y = r1; y <= r2; y++) for (const x of [c1, c1 + 1, c2 - 1, c2]) paint(img, x, y, rgb);
  for (let x = c1; x <= c2; x++) for (const y of [r1, r1 + 1, r2 - 1, r2]) paint(img, x, y, rgb);
}

function line(img: Image, a: [number, number], b: [number, number], mmPerPx: number, rgb: Rgb) {
  const n = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / mmPerPx));
  for (let i = 0; i <= n; i++) {
    const x = Math.round((a[0] + ((b[0] - a[0]) * i) / n) / mmPerPx);
    const y = img.height - 1 - Math.round((a[1] + ((b[1] - a[1]) * i) / n) / mmPerPx);
    for (const [dx, dy] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const)
      paint(img, x + dx, y + dy, rgb);
  }
}

export function drawOverlay(
  top: Image,
  parts: Footprint[],
  expected: Footprint[],
  strokes: Stroke[],
  mmPerPx: number
): Image {
  const img = toRgb(top);
  for (const e of expected) box(img, e, mmPerPx, BLUE);
  for (const p of parts) box(img, p, mmPerPx, GREEN);
  for (const s of strokes) {
    const [, from, to] = s.waypoints;
    line(img, [from[0], from[1]], [to[0], to[1]], mmPerPx, ORANGE);
  }
  return img;
}

/** Write a temp file then rename it, so the TV never reads half an image. */
export async function writeFrameAtomic(img: Image, framesDir: string, printerId: string) {
  if (!PRINTER_ID.test(printerId))
    throw new Error(`Printer id "${printerId}" is not a safe file name.`);
  await mkdir(framesDir, { recursive: true });
  const tmp = path.join(framesDir, `${printerId}.tmp.png`);
  await writeFile(tmp, encodePng(img));
  await rename(tmp, path.join(framesDir, `${printerId}.png`));
}
