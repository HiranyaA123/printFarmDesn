// Saves every look to runtime/cycles/<id>/ (BUILD_SPEC 6.8 "Saving data"): raw
// frame, warped plate view, mask and the detections as JSON. This builds a
// recorded test dataset over time (and could later train a learned detector).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Detection } from '@print-farm/shared';
import { encodePng, fromMask, type Image } from './image.ts';

export async function recordLook(
  cyclesDir: string,
  id: string,
  attempt: number,
  look: { raw?: Image; top?: Image; mask?: Uint8Array; parts: Detection[] }
): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Id "${id}" is not a safe folder name.`);
  const dir = path.join(cyclesDir, id);
  await mkdir(dir, { recursive: true });
  const stem = path.join(dir, `look-${attempt}`);
  if (look.raw) await writeFile(`${stem}-raw.png`, encodePng(look.raw));
  if (look.top) await writeFile(`${stem}-top.png`, encodePng(look.top));
  if (look.mask && look.top)
    await writeFile(
      `${stem}-mask.png`,
      encodePng(fromMask(look.mask, look.top.width, look.top.height))
    );
  await writeFile(
    `${stem}-detections.json`,
    JSON.stringify({ id, attempt, parts: look.parts }, null, 2) + '\n'
  );
  return dir;
}
