// Filament by feature from G-code (BUILD_SPEC 6.1 Slicer runner).
// Tracks the current feature from ";TYPE:" comments and sums positive E moves,
// handling both relative (M83) and absolute (M82) extrusion and G92 resets.

/** Feature labels OrcaSlicer 2.5.2 writes for support material (seen in real output). */
export const SUPPORT_FEATURES = new Set(['Support', 'Support interface', 'Support transition']);
// "Support transition" wasn't in the captured file; TODO(verify) the label with tree supports.

export interface ExtrusionStats {
  totalMm: number;
  supportMm: number;
  byFeature: Record<string, number>;
}

export function extrusionStats(gcode: string): ExtrusionStats {
  let relative = false;
  let lastE = 0;
  let feature = 'Unknown';
  const byFeature: Record<string, number> = {};
  let total = 0;
  let support = 0;
  for (const raw of gcode.split('\n')) {
    const line = raw.trimStart();
    if (line.startsWith(';TYPE:')) {
      feature = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('M83')) relative = true;
    else if (line.startsWith('M82')) relative = false;
    else if (line.startsWith('G92')) {
      const e = /\bE(-?[\d.]+)/.exec(line);
      if (e) lastE = Number(e[1]);
    } else if (
      line.startsWith('G1') ||
      line.startsWith('G0') ||
      line.startsWith('G2') ||
      line.startsWith('G3')
    ) {
      const code = line.split(';', 1)[0]!;
      const e = /\bE(-?[\d.]+)/.exec(code);
      if (!e) continue;
      const value = Number(e[1]);
      const delta = relative ? value : value - lastE;
      if (!relative) lastE = value;
      // Retract/unretract are E-only moves: the filament goes back and forth without
      // being laid down, so only moves that also travel in X or Y count as printed.
      if (delta > 0 && /\b[XY]-?[\d.]/.test(code)) {
        total += delta;
        byFeature[feature] = (byFeature[feature] ?? 0) + delta;
        if (SUPPORT_FEATURES.has(feature)) support += delta;
      }
    }
  }
  return { totalMm: total, supportMm: support, byFeature };
}

/** grams = length × π × (d/2)² × density / 1000  (mm, mm, g/cm³). */
export function filamentGrams(lengthMm: number, diameterMm = 1.75, densityGcm3 = 1.24): number {
  return (lengthMm * Math.PI * (diameterMm / 2) ** 2 * densityGcm3) / 1000;
}
