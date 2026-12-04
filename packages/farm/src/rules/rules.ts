// Pass/fail rules (BUILD_SPEC 6.1 Rules). Pure functions of (mesh, candidate, config).
// Messages are written for first-year students; every failure says how to fix it.
import type { CheckReport, RulesConfig } from '@print-farm/shared';
import type { MeshReport } from '../mesh/mesh.ts';
import { planPlate, type PlatePart } from '../plates/planner.ts';

type Rule = CheckReport['rules'][number];
type Candidate = CheckReport['candidates'][number];
const mm = (n: number) => `${Math.round(n * 10) / 10} mm`;

export function meshRules(mesh: MeshReport, cfg: RulesConfig): Rule[] {
  const longest = Math.max(...mesh.bboxMm);
  const units: Rule =
    mesh.unitsSuspect === 'too_small'
      ? {
          id: 'units',
          pass: false,
          value: longest,
          limit: cfg.units.minLongestSideMm,
          message: `Your part is only ${mm(longest)} long, which is smaller than anything we can print.`,
          fix: 'It was probably exported in inches or metres. Export it again in millimetres (or scale it by 25.4 if it was in inches).',
        }
      : mesh.unitsSuspect === 'too_large'
        ? {
            id: 'units',
            pass: false,
            value: longest,
            limit: cfg.units.maxLongestSideMm,
            message: `Your part is ${mm(longest)} long, which looks wrong for a millimetre model.`,
            fix: 'Check the units your CAD program exported in, and export again in millimetres.',
          }
        : {
            id: 'units',
            pass: true,
            value: longest,
            message: 'The size looks right for millimetres.',
          };
  const watertight: Rule =
    mesh.watertight || !cfg.mesh.requireWatertight
      ? { id: 'watertight', pass: true, message: 'The model is a closed solid.' }
      : {
          id: 'watertight',
          pass: false,
          value: mesh.badEdges,
          limit: 0,
          message: `The model has holes or loose surfaces (${mesh.badEdges} open edges), so the slicer can't tell what is solid.`,
          fix: 'Export it as a single solid body. In Onshape or SolidWorks, check there are no surfaces or overlapping bodies, then export the STL again.',
        };
  return [units, watertight];
}

export function candidateRules(c: Candidate, cfg: RulesConfig): Rule[] {
  const [w, d] = cfg.plate.sizeMm;
  const room = [w - 2 * cfg.plate.marginMm, d - 2 * cfg.plate.marginMm] as const;
  const [fx, fy] = c.footprintMm ?? [0, 0];
  const fits = (fx <= room[0] && fy <= room[1]) || (fy <= room[0] && fx <= room[1]);
  const minutes = (c.printSeconds ?? 0) / 60;
  const filament = c.filamentG ?? 0;
  const share = c.supportShare ?? 0;
  const height = c.heightMm ?? 0;
  return [
    fits
      ? {
          id: 'plate_fit',
          pass: true,
          value: Math.max(fx, fy),
          limit: Math.max(...room),
          message: 'It fits on the build plate.',
        }
      : {
          id: 'plate_fit',
          pass: false,
          value: Math.max(fx, fy),
          limit: Math.max(...room),
          message: `Laid out for printing it takes ${mm(fx)} × ${mm(fy)}, but the plate only has ${mm(room[0])} × ${mm(room[1])}.`,
          fix: 'Make the part smaller, or split it into pieces that you glue together after printing.',
        },
    height <= cfg.maxHeightMm
      ? {
          id: 'height',
          pass: true,
          value: height,
          limit: cfg.maxHeightMm,
          message: `It is ${mm(height)} tall, within the ${mm(cfg.maxHeightMm)} limit.`,
        }
      : {
          id: 'height',
          pass: false,
          value: height,
          limit: cfg.maxHeightMm,
          message: `Printed this way it is ${mm(height)} tall; the limit is ${mm(cfg.maxHeightMm)}.`,
          fix: 'Lay the part on a larger flat side, or split it into shorter pieces.',
        },
    minutes <= cfg.maxPrintMinutes
      ? {
          id: 'print_time',
          pass: true,
          value: Math.round(minutes),
          limit: cfg.maxPrintMinutes,
          message: `About ${Math.round(minutes)} minutes to print.`,
        }
      : {
          id: 'print_time',
          pass: false,
          value: Math.round(minutes),
          limit: cfg.maxPrintMinutes,
          message: `It would take about ${Math.round(minutes)} minutes to print; the limit is ${cfg.maxPrintMinutes}.`,
          fix: 'Make the part smaller or thinner, or remove solid sections that don’t need to be solid.',
        },
    filament <= cfg.maxFilamentG
      ? {
          id: 'filament',
          pass: true,
          value: Math.round(filament * 10) / 10,
          limit: cfg.maxFilamentG,
          message: `It uses about ${Math.round(filament)} g of PLA.`,
        }
      : {
          id: 'filament',
          pass: false,
          value: Math.round(filament * 10) / 10,
          limit: cfg.maxFilamentG,
          message: `It would use about ${Math.round(filament)} g of PLA; the limit is ${cfg.maxFilamentG} g.`,
          fix: 'Make the part smaller, thinner or more open.',
        },
    share <= cfg.maxSupportShare
      ? {
          id: 'support_share',
          pass: true,
          value: Math.round(share * 100) / 100,
          limit: cfg.maxSupportShare,
          message: `Support material is ${Math.round(share * 100)}% of the print.`,
        }
      : {
          id: 'support_share',
          pass: false,
          value: Math.round(share * 100) / 100,
          limit: cfg.maxSupportShare,
          message: `${Math.round(share * 100)}% of the plastic would be support material that gets thrown away (limit ${Math.round(cfg.maxSupportShare * 100)}%).`,
          fix: 'Redesign overhangs to 45° or less, or split the part so each piece has a flat side to print on.',
        },
  ];
}

/** score = print time + k × support grams (BUILD_SPEC 6.1 Scoring). Lower is better. */
export const score = (c: Candidate, k: number) =>
  (c.printSeconds ?? Infinity) + k * (c.supportG ?? 0);

/**
 * The lowest-scoring candidate that passes every rule wins. If none pass, choose the
 * lowest score overall, so the team sees the best attempt's problems.
 */
/**
 * All of a job's copies go on one plate together (BUILD_SPEC 12.15), each with its
 * team tag, so check they fit. One copy needs no extra rule.
 */
export function copiesRules(c: Candidate, copies: number, cfg: RulesConfig): Rule[] {
  if (copies <= 1) return [];
  const [fx, fy] = c.footprintMm ?? [0, 0];
  const part: PlatePart = {
    jobId: 'copy',
    teamId: '9Z', // tags are two characters for every team
    size: [fx, fy, c.heightMm ?? 0],
    attach: [fx / 2, 0],
  };
  const placed = planPlate(
    Array.from({ length: copies }, (_, i) => ({ ...part, jobId: `copy-${i}` })),
    cfg
  ).placements.length;
  return [
    placed >= copies
      ? {
          id: 'copies_fit',
          pass: true,
          value: copies,
          limit: placed,
          message: `All ${copies} copies fit on one plate.`,
        }
      : {
          id: 'copies_fit',
          pass: false,
          value: copies,
          limit: placed,
          message: `Only ${placed} of your ${copies} copies fit on one plate.`,
          fix:
            placed > 0
              ? `Ask for ${placed} copies or fewer, and upload the rest as another print.`
              : 'Make the part smaller, or ask for one copy.',
        },
  ];
}

export function chooseCandidate(candidates: Candidate[], cfg: RulesConfig): Candidate | null {
  const ok = candidates.filter((c) => c.ok && c.score !== undefined);
  if (!ok.length) return null;
  const byScore = [...ok].sort((a, b) => a.score! - b.score!);
  return byScore.find((c) => candidateRules(c, cfg).every((r) => r.pass)) ?? byScore[0]!;
}
