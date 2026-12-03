// Print settings a team chooses at upload (BUILD_SPEC 12.8). Only these settings
// are student-controlled; everything else (temperatures, speeds, cooling, machine
// G-code) stays as the lab's profile. The lab sets the allowed values in rules.yaml.
//
// OrcaSlicer silently ignores values it doesn't know (checked on 2.5.2: an unknown
// infill pattern falls back to the default), so every value is checked here, and the
// farm checks the sliced file to confirm each one was applied.
import { z } from 'zod';
import {
  INFILL_PATTERNS,
  SUPPORT_CHOICES,
  type InfillPattern,
  type SupportChoice,
} from './settings-labels.ts';

export * from './settings-labels.ts';

export const printSettingsSchema = z.object({
  layerHeightMm: z.number().positive(),
  wallLoops: z.number().int(),
  infillPercent: z.number().int(),
  infillPattern: z.enum(Object.keys(INFILL_PATTERNS) as [InfillPattern, ...InfillPattern[]]),
  topLayers: z.number().int(),
  bottomLayers: z.number().int(),
  supports: z.enum(Object.keys(SUPPORT_CHOICES) as [SupportChoice, ...SupportChoice[]]),
  ironing: z.boolean(),
});
export type PrintSettings = z.infer<typeof printSettingsSchema>;

/**
 * Which way up the team wants the part (BUILD_SPEC 12.12). Absent or null means the
 * farm chooses. `down` is the outward normal of the face that should sit on the
 * plate, in the STL's own coordinates (z up), as picked on the 3D preview.
 */
export const orientationChoiceSchema = z.object({
  down: z
    .tuple([z.number(), z.number(), z.number()])
    .refine((v) => v.every(Number.isFinite) && Math.abs(Math.hypot(...v) - 1) < 0.01, {
      message: 'must be a unit vector',
    }),
});
export type OrientationChoice = z.infer<typeof orientationChoiceSchema>;
/** The candidate id used for the team's own orientation. */
export const PICKED_CANDIDATE = 'picked';

const range = z
  .object({ min: z.number().int().min(0), max: z.number().int() })
  .refine((r) => r.min <= r.max, 'min must be at most max');

/** The lab's limits for student choices (rules.yaml → studentSettings). */
export const studentSettingsLimitsSchema = z
  .object({
    layerHeightsMm: z.array(z.number().min(0.04).max(0.32)).min(1), // 0.4 mm nozzle
    wallLoops: range,
    infillPercent: range.and(z.object({ step: z.number().int().min(1).default(5) })),
    infillPatterns: z
      .array(z.enum(Object.keys(INFILL_PATTERNS) as [InfillPattern, ...InfillPattern[]]))
      .min(1),
    topLayers: range,
    bottomLayers: range,
    supports: z
      .array(z.enum(Object.keys(SUPPORT_CHOICES) as [SupportChoice, ...SupportChoice[]]))
      .min(1),
    ironingAllowed: z.boolean(),
    defaults: printSettingsSchema,
  })
  .superRefine((limits, ctx) => {
    if (limits.infillPercent.max > 100)
      ctx.addIssue({ code: 'custom', path: ['infillPercent', 'max'], message: 'at most 100' });
    for (const problem of settingsProblems(limits.defaults, limits))
      ctx.addIssue({ code: 'custom', path: ['defaults'], message: problem });
  });
export type StudentSettingsLimits = z.infer<typeof studentSettingsLimitsSchema>;

/** Why a choice is outside the lab's limits, in words a student understands. */
export function settingsProblems(
  s: PrintSettings,
  limits: Omit<StudentSettingsLimits, 'defaults'>
): string[] {
  const out: string[] = [];
  const within = (v: number, r: { min: number; max: number }, what: string) => {
    if (v < r.min || v > r.max) out.push(`${what} must be between ${r.min} and ${r.max}.`);
  };
  if (!limits.layerHeightsMm.some((h) => Math.abs(h - s.layerHeightMm) < 1e-6))
    out.push(`Layer height must be one of ${limits.layerHeightsMm.join(', ')} mm.`);
  within(s.wallLoops, limits.wallLoops, 'Walls');
  within(s.infillPercent, limits.infillPercent, 'Infill');
  if (s.infillPercent % limits.infillPercent.step !== 0)
    out.push(`Infill must be a multiple of ${limits.infillPercent.step}%.`);
  if (!limits.infillPatterns.includes(s.infillPattern))
    out.push(`The ${s.infillPattern} infill pattern isn't available.`);
  within(s.topLayers, limits.topLayers, 'Top layers');
  within(s.bottomLayers, limits.bottomLayers, 'Bottom layers');
  if (!limits.supports.includes(s.supports))
    out.push(`"${SUPPORT_CHOICES[s.supports]}" isn't available.`);
  if (s.ironing && !limits.ironingAllowed) out.push('Ironing is not available.');
  return out;
}

/** OrcaSlicer setting keys and values (as OrcaSlicer writes them) for a choice. */
export function orcaOverrides(s: PrintSettings): Record<string, string> {
  return {
    layer_height: String(s.layerHeightMm),
    wall_loops: String(s.wallLoops),
    sparse_infill_density: `${s.infillPercent}%`,
    sparse_infill_pattern: s.infillPattern,
    top_shell_layers: String(s.topLayers),
    bottom_shell_layers: String(s.bottomLayers),
    enable_support: s.supports === 'off' ? '0' : '1',
    ...(s.supports === 'off'
      ? {}
      : { support_type: s.supports === 'tree' ? 'tree(auto)' : 'normal(auto)' }),
    ironing_type: s.ironing ? 'top' : 'no ironing',
  };
}
