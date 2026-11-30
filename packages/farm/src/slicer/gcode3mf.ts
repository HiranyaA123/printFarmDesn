// Read an OrcaSlicer .gcode.3mf (a zip). Keys confirmed against OrcaSlicer 2.5.2
// output (fixtures/gcode3mf/overhang-probe-orca-2.5.2.gcode.3mf):
//   Metadata/slice_info.config  <metadata key="prediction"> seconds, key="weight" grams
//   Metadata/plate_1.gcode      G-code with ";TYPE:<feature>" comments
//   Metadata/plate_1.png        plate thumbnail
//   Metadata/plate_1.json       bbox_objects (plate coordinates, mm)
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { extrusionStats, filamentGrams, type ExtrusionStats } from './gcode-stats.ts';

export interface SlicedPlate {
  printSeconds: number;
  weightG: number;
  supportUsed: boolean;
  gcode: string;
  thumbnail: Uint8Array | null;
  /** [minX, minY, maxX, maxY] of all objects on the plate, mm. */
  objectsBbox: [number, number, number, number] | null;
  maxZMm: number | null;
  filamentDiameterMm: number;
  filamentDensity: number;
  stats: ExtrusionStats;
  /** Settings the slicer actually used ("; key = value" between CONFIG_BLOCK_START/END). */
  settings: Record<string, string>;
}

const plateJsonSchema = z.object({
  bbox_objects: z
    .array(z.object({ bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]) }))
    .default([]),
});

export class SliceOutputError extends Error {}

export async function readGcode3mf(bytes: Uint8Array): Promise<SlicedPlate> {
  const zip = await JSZip.loadAsync(bytes);
  const text = async (name: string) => {
    const f = zip.file(name);
    if (!f) throw new SliceOutputError(`${name} is missing from the sliced file.`);
    return f.async('string');
  };
  const info = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(
    await text('Metadata/slice_info.config')
  );
  const plate = [info?.config?.plate].flat()[0];
  const meta = Object.fromEntries(
    [plate?.metadata ?? []].flat().map((m: { key: string; value: string }) => [m.key, m.value])
  ) as Record<string, string | undefined>;
  const printSeconds = Number(meta.prediction);
  const weightG = Number(meta.weight);
  if (!Number.isFinite(printSeconds) || !Number.isFinite(weightG))
    throw new SliceOutputError('slice_info.config has no prediction/weight.');

  const gcode = await text('Metadata/plate_1.gcode');
  const header = (key: string) => {
    const m = new RegExp(`^; ${key}: ([\\d.]+)`, 'm').exec(gcode.slice(0, 4000));
    return m ? Number(m[1]) : null;
  };
  let objectsBbox: SlicedPlate['objectsBbox'] = null;
  const plateJson = zip.file('Metadata/plate_1.json');
  if (plateJson) {
    const parsed = plateJsonSchema.safeParse(JSON.parse(await plateJson.async('string')));
    const boxes = parsed.success ? parsed.data.bbox_objects.map((o) => o.bbox) : [];
    if (boxes.length)
      objectsBbox = [
        Math.min(...boxes.map((b) => b[0])),
        Math.min(...boxes.map((b) => b[1])),
        Math.max(...boxes.map((b) => b[2])),
        Math.max(...boxes.map((b) => b[3])),
      ];
  }
  const thumb = zip.file('Metadata/plate_1.png');
  return {
    printSeconds,
    weightG,
    supportUsed: meta.support_used === 'true',
    gcode,
    thumbnail: thumb ? await thumb.async('uint8array') : null,
    objectsBbox,
    maxZMm: header('max_z_height'),
    filamentDiameterMm: header('filament_diameter') ?? 1.75,
    filamentDensity: header('filament_density') ?? 1.24,
    stats: extrusionStats(gcode),
    settings: configBlock(gcode),
  };
}

/** Support grams and a cross-check of total extrusion against the slicer's weight. */
export function materialSummary(p: SlicedPlate) {
  const totalG = filamentGrams(p.stats.totalMm, p.filamentDiameterMm, p.filamentDensity);
  const supportG = filamentGrams(p.stats.supportMm, p.filamentDiameterMm, p.filamentDensity);
  const mismatch = p.weightG > 0 ? Math.abs(totalG - p.weightG) / p.weightG : 0;
  return { totalG, supportG, mismatch };
}

export function configBlock(gcode: string): Record<string, string> {
  const start = gcode.lastIndexOf('; CONFIG_BLOCK_START');
  const end = gcode.lastIndexOf('; CONFIG_BLOCK_END');
  if (start < 0 || end < start) return {};
  const out: Record<string, string> = {};
  for (const m of gcode.slice(start, end).matchAll(/^; ([a-z0-9_]+) = (.*)$/gm))
    out[m[1]!] = m[2]!.trim();
  return out;
}

/** Keys whose value in the sliced file differs from what was asked for. */
export function unappliedSettings(
  asked: Record<string, string>,
  used: Record<string, string>
): string[] {
  return Object.entries(asked)
    .filter(([key, want]) => {
      const got = used[key];
      if (got === undefined) return true;
      const a = Number(want.replace('%', ''));
      const b = Number(got.replace('%', ''));
      return Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) > 1e-6 : got !== want;
    })
    .map(([key]) => key);
}
