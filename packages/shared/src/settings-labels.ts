// Display names for print settings. No zod here, so the website can use this
// without shipping the validation library to every phone.
import type { PrintSettings } from './print-settings.ts';

/** Infill patterns OrcaSlicer 2.5.2 accepted (each confirmed by slicing). */
export const INFILL_PATTERNS = {
  grid: 'Grid',
  gyroid: 'Gyroid',
  cubic: 'Cubic',
  honeycomb: 'Honeycomb',
  triangles: 'Triangles',
  lightning: 'Lightning (least plastic)',
  line: 'Line',
  rectilinear: 'Rectilinear',
  crosshatch: 'Cross hatch',
  adaptivecubic: 'Adaptive cubic',
} as const;
export type InfillPattern = keyof typeof INFILL_PATTERNS;
export const SUPPORT_CHOICES = {
  off: 'No supports',
  normal: 'Normal supports',
  tree: 'Tree supports',
} as const;
export type SupportChoice = keyof typeof SUPPORT_CHOICES;

/** Settings shown to people, e.g. on the job page and the approval card. */
export function describeSettings(s: PrintSettings): Array<[string, string]> {
  return [
    ['Layer height', `${s.layerHeightMm} mm`],
    ['Walls', String(s.wallLoops)],
    [
      'Infill',
      `${s.infillPercent}% ${INFILL_PATTERNS[s.infillPattern].replace(/ \(.*\)/, '').toLowerCase()}`,
    ],
    ['Top / bottom layers', `${s.topLayers} / ${s.bottomLayers}`],
    ['Supports', SUPPORT_CHOICES[s.supports]],
    ['Ironing', s.ironing ? 'Yes' : 'No'],
  ];
}
