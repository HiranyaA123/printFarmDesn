// Plate vision on synthetic frames, PNG round trips, the overlay and the recorder.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { blank, decodePng, encodePng, type Image } from '../src/image.ts';
import { drawOverlay, writeFrameAtomic } from '../src/overlay.ts';
import { recordLook } from '../src/recorder.ts';
import {
  applyH,
  blobs,
  blobsToParts,
  detectParts,
  fitHomography,
  isClear,
  warpToPlate,
  type Mat3,
} from '../src/vision.ts';
import { CFG, part } from './helpers.ts';

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

/** A 640x480 camera frame of a dark plate; the plate (256 mm) fills a 512 px square. */
function frameWith(parts: { x: number; y: number; w: number; h: number }[]): {
  img: Image;
  H: Mat3;
} {
  const img = blank(640, 480, 3, 20);
  // plate px origin (64, 0) top-left = back-left; 2 px per mm; y flipped
  for (let y = 0; y < 480; y++)
    for (let x = 64; x < 576; x++) img.data.fill(70, (y * 640 + x) * 3, (y * 640 + x) * 3 + 3);
  for (const p of parts)
    for (let y = 480 - Math.round((p.y + p.h) * 2) + 0; y < 480 - Math.round(p.y * 2); y++)
      for (let x = 64 + Math.round(p.x * 2); x < 64 + Math.round((p.x + p.w) * 2); x++)
        img.data.fill(240, (y * 640 + x) * 3, (y * 640 + x) * 3 + 3);
  const H = fitHomography(
    [
      [64, 480],
      [576, 480],
      [576, -32],
      [64, -32],
    ],
    [
      [0, 0],
      [256, 0],
      [256, 256],
      [0, 256],
    ]
  );
  return { img, H };
}

describe('plate vision', () => {
  it('fits a homography and maps points back exactly', () => {
    const Htrue: Mat3 = [
      [0.21, 0.02, -12],
      [-0.01, -0.23, 240],
      [1e-5, 2e-5, 1],
    ];
    const px: [number, number][] = [
      [100, 80],
      [1800, 90],
      [1750, 1000],
      [120, 1020],
      [900, 500],
    ];
    const mm = px.map((p) => applyH(Htrue, p));
    const H = fitHomography(px, mm);
    px.forEach((p, i) => applyH(H, p).forEach((v, k) => expect(v).toBeCloseTo(mm[i]![k]!, 6)));
  });

  it('turns blobs into plate mm with the front of the plate at y = 0', () => {
    const [p] = blobsToParts(
      [{ minX: 20, maxX: 59, minY: 400, maxY: 439, area: 1600, orientationDeg: 0 }],
      0.5,
      512
    );
    expect(p).toMatchObject({ xMm: 10, wMm: 20, hMm: 20, yMm: (511 - 439) * 0.5, areaMm2: 400 });
  });

  it('finds a white part on the plate, in mm, and says empty when it is gone', () => {
    const empty = frameWith([]);
    const ref = warpToPlate(empty.img, empty.H, CFG.vision);
    expect(ref.width).toBe(512);
    const withPart = frameWith([{ x: 40, y: 30, w: 30, h: 20 }]);
    const { parts } = detectParts(
      warpToPlate(withPart.img, withPart.H, CFG.vision),
      ref,
      CFG.vision
    );
    expect(parts).toHaveLength(1);
    expect(parts[0]!.xMm).toBeCloseTo(40, -0.5);
    expect(parts[0]!.yMm).toBeCloseTo(30, -0.5);
    expect(parts[0]!.wMm).toBeCloseTo(30, -0.5);
    expect(parts[0]!.hMm).toBeCloseTo(20, -0.5);
    expect(isClear(parts, CFG.vision.minClearAreaMm2)).toBe(false);
    expect(detectParts(ref, ref, CFG.vision).parts).toHaveLength(0);
  });

  it('ignores specks below the minimum blob area', () => {
    const mask = new Uint8Array(100 * 100);
    mask[505] = 1; // one stray pixel
    for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) mask[y * 100 + x] = 1;
    const found = blobs(mask, 100, 100, 5);
    expect(found).toHaveLength(1);
    expect(mask[505]).toBe(0);
  });

  it('counts small residue as clear', () => {
    expect(isClear([], 25)).toBe(true);
    expect(isClear([part(0, 0, 1, 1, 10), part(0, 0, 1, 1, 14)], 25)).toBe(true);
    expect(isClear([part(0, 0, 1, 1, 10), part(0, 0, 1, 1, 15)], 25)).toBe(false);
  });
});

describe('images on disk', () => {
  it('PNG round trip, gray and RGB', () => {
    for (const ch of [1, 3] as const) {
      const img = blank(37, 11, ch);
      img.data.forEach((_, i) => (img.data[i] = (i * 37) & 0xff));
      const back = decodePng(encodePng(img));
      expect(back).toMatchObject({ width: 37, height: 11, channels: ch });
      expect(Buffer.from(back.data).equals(Buffer.from(img.data))).toBe(true);
    }
  });

  it('draws boxes in plate coordinates and writes the TV frame atomically', async () => {
    const img = drawOverlay(blank(512, 512, 1), [part(10, 10, 20, 20)], [], [], 0.5);
    const px = (x: number, y: number) =>
      Array.from(img.data.subarray((y * 512 + x) * 3, (y * 512 + x) * 3 + 3));
    expect(px(40, 512 - 60)).toEqual([40, 220, 90]); // top edge of the box (back side)
    expect(px(40, 512 - 21)).toEqual([40, 220, 90]); // bottom edge (front side)
    expect(px(40, 470)).toEqual([0, 0, 0]); // inside stays clear
    dir = await mkdtemp(path.join(os.tmpdir(), 'arm-frames-'));
    await writeFrameAtomic(img, dir, 'p1');
    expect(existsSync(path.join(dir, 'p1.png'))).toBe(true);
    expect(existsSync(path.join(dir, 'p1.tmp.png'))).toBe(false);
    await expect(writeFrameAtomic(img, dir, '../evil')).rejects.toThrow('safe');
  });

  it('records a look as a small dataset', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'arm-cycles-'));
    const top = blank(8, 8, 1);
    const d = await recordLook(dir, 'cycle-1', 2, {
      raw: blank(8, 8, 3),
      top,
      mask: new Uint8Array(64),
      parts: [part(1, 2, 3, 4)],
    });
    for (const f of ['raw.png', 'top.png', 'mask.png'])
      expect(existsSync(path.join(d, `look-2-${f}`))).toBe(true);
    expect(
      JSON.parse(await readFile(path.join(d, 'look-2-detections.json'), 'utf8')).parts[0].areaMm2
    ).toBe(12);
    await expect(recordLook(dir, '..\\x', 1, { parts: [] })).rejects.toThrow('safe');
  });
});
