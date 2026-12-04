// The check pipeline: mesh -> orientation candidates -> slice each -> rules -> report
// (BUILD_SPEC 6.1). The AI note step is added in M2.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkReportSchema,
  orcaOverrides,
  PICKED_CANDIDATE,
  type CheckReport,
  type OrientationChoice,
  type Logger,
  type PrintSettings,
  type RulesConfig,
} from '@print-farm/shared';
import { analyzeMesh, parseStl, StlError, type MeshReport } from '../mesh/mesh.ts';
import {
  eulerDegrees,
  orientationCandidates,
  pickedRotation,
  writeRotatedStl,
  type Candidate,
} from '../orient/orient.ts';
import { materialSummary, readGcode3mf, unappliedSettings } from '../slicer/gcode3mf.ts';
import { readPlacedMesh } from '../slicer/mesh3mf.ts';
import { normalize } from '../plates/build.ts';
import { toBinaryStl } from '../mesh/mesh.ts';
import type { Slicer } from '../slicer/runner.ts';
import { candidateRules, chooseCandidate, copiesRules, meshRules, score } from '../rules/rules.ts';

export interface CheckOptions {
  rules: RulesConfig;
  slicer: Slicer;
  workDir: string; // per-job scratch folder for candidate STLs, outputs and logs
  orientationCandidates: number;
  minFaceAreaMm2: number;
  supportPenaltySecondsPerGram: number;
  log: Logger;
  /** The team's choices (BUILD_SPEC 12.8); the lab defaults when absent. */
  printSettings?: PrintSettings | undefined;
  /** The face the team wants on the plate (BUILD_SPEC 12.12); absent = the farm chooses. */
  orientation?: OrientationChoice | null | undefined;
  /** How many copies the team wants, all on one plate (BUILD_SPEC 12.15). */
  copies?: number | undefined;
}

export interface CheckOutput {
  report: CheckReport;
  thumbnail: Uint8Array | null; // chosen candidate's slicer thumbnail
  /** The part as OrcaSlicer auto-oriented it (binary STL), kept for building plates. */
  autoOriented: Uint8Array | null;
  chosenFile: string | null; // chosen candidate's .gcode.3mf on disk
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export async function checkModel(stlPath: string, opts: CheckOptions): Promise<CheckOutput> {
  await mkdir(opts.workDir, { recursive: true });
  const bytes = new Uint8Array(await readFile(stlPath));
  let mesh;
  try {
    mesh = parseStl(bytes);
  } catch (error) {
    if (!(error instanceof StlError)) throw error;
    return failedMesh(
      {
        triangles: 0,
        bboxMm: [0, 0, 0],
        watertight: false,
        badEdges: 0,
        volumeMm3: 0,
        unitsSuspect: null,
      },
      [
        {
          id: 'watertight',
          pass: false,
          message: `We couldn't read this STL: ${error.message}`,
          fix: 'Export the part from your CAD program as an STL again.',
        },
      ]
    );
  }
  const meshReport = analyzeMesh(mesh, opts.rules.units);
  const meshResults = meshRules(meshReport, opts.rules);
  if (meshResults.some((r) => !r.pass)) return failedMesh(meshReport, meshResults);

  const overrides = orcaOverrides(opts.printSettings ?? opts.rules.studentSettings.defaults);
  const candidates: CheckReport['candidates'] = [];
  const files = new Map<string, string>();
  const thumbs = new Map<string, Uint8Array | null>();
  let autoOriented: Uint8Array | null = null;
  // The team's own orientation comes first; the farm's usual candidates are still
  // sliced so a demo can compare them (and choose another if the team's is a bad idea).
  const list: Candidate[] = [
    ...(opts.orientation
      ? [
          {
            id: PICKED_CANDIDATE,
            label: "Team's choice (picked face down)",
            rotation: pickedRotation(opts.orientation.down),
          },
        ]
      : []),
    ...orientationCandidates(mesh, {
      max: opts.orientationCandidates,
      minFaceAreaMm2: opts.minFaceAreaMm2,
    }),
  ];
  for (const c of list) {
    const input = c.rotation === 'auto' ? stlPath : path.join(opts.workDir, `${c.id}.stl`);
    if (c.rotation !== 'auto') await writeFile(input, writeRotatedStl(mesh, c.rotation));
    const result = await opts.slicer.slice(input, {
      autoOrient: c.rotation === 'auto',
      workDir: path.join(opts.workDir, c.id),
      logFile: path.join(opts.workDir, `${c.id}.log`),
      overrides,
    });
    const base = {
      id: c.id,
      label: c.label,
      rotation: c.rotation === 'auto' ? ('auto' as const) : eulerDegrees(c.rotation),
    };
    if (!result.ok || !result.bytes) {
      candidates.push({ ...base, ok: false, error: result.error ?? 'Slicing failed.' });
      continue;
    }
    try {
      const plate = await readGcode3mf(result.bytes);
      // OrcaSlicer ignores values it doesn't understand, so confirm each one was used.
      const missed = unappliedSettings(overrides, plate.settings);
      if (missed.length) {
        candidates.push({
          ...base,
          ok: false,
          error: `The slicer did not apply these settings: ${missed.join(', ')}.`,
        });
        continue;
      }
      const material = materialSummary(plate);
      if (material.mismatch > 0.05)
        opts.log.warn(
          { candidate: c.id, extrudedG: round(material.totalG), slicerG: plate.weightG },
          'extrusion total differs from slicer weight by more than 5%'
        );
      const footprint: [number, number] | undefined = plate.objectsBbox
        ? [
            round(plate.objectsBbox[2] - plate.objectsBbox[0], 1),
            round(plate.objectsBbox[3] - plate.objectsBbox[1], 1),
          ]
        : undefined;
      const candidate = {
        ...base,
        ok: true,
        printSeconds: Math.round(plate.printSeconds),
        filamentG: round(plate.weightG),
        supportG: round(material.supportG),
        supportShare:
          plate.weightG > 0 ? round(Math.min(1, material.supportG / plate.weightG), 3) : 0,
        ...(plate.maxZMm !== null ? { heightMm: round(plate.maxZMm, 1) } : {}),
        ...(footprint ? { footprintMm: footprint } : {}),
      };
      candidates.push({
        ...candidate,
        score: Math.round(score(candidate, opts.supportPenaltySecondsPerGram)),
      });
      files.set(c.id, path.join(opts.workDir, c.id, `${path.basename(input, '.stl')}.gcode.3mf`));
      thumbs.set(c.id, plate.thumbnail);
      if (c.rotation === 'auto')
        try {
          autoOriented = toBinaryStl(normalize(await readPlacedMesh(result.bytes)));
        } catch (error) {
          opts.log.warn({ err: (error as Error).message }, 'could not read the auto-oriented part');
        }
    } catch (error) {
      candidates.push({
        ...base,
        ok: false,
        error: `Could not read the slicer output: ${(error as Error).message}`,
      });
    }
  }

  // A team that picked its orientation gets it, or is told why it can't be printed
  // that way; the farm never quietly swaps in a different one.
  const picked = opts.orientation ? candidates.find((c) => c.id === PICKED_CANDIDATE) : undefined;
  const chosen = picked ? (picked.ok ? picked : null) : chooseCandidate(candidates, opts.rules);
  // OrcaSlicer 2.5.2 says "No object is fully inside the print volume" when nothing fits.
  const tooBig =
    candidates.length > 0 &&
    candidates.every((c) => !c.ok && /print volume|printable area/i.test(c.error ?? ''));
  const [plateW, plateD] = opts.rules.plate.sizeMm;
  const size = meshReport.bboxMm.map((n) => Math.round(n)).join(' × ');
  const rules = chosen
    ? [
        ...meshResults,
        ...candidateRules(chosen, opts.rules),
        ...copiesRules(chosen, opts.copies ?? 1, opts.rules),
      ]
    : [
        ...meshResults,
        picked && !picked.ok
          ? {
              id: 'plate_fit' as const,
              pass: false,
              message: `The slicer couldn't prepare your part with the face you picked on the plate: ${picked.error ?? 'slicing failed'}`,
              fix: 'Pick a different flat face for the plate, or choose "Let the farm choose".',
            }
          : tooBig
            ? {
                id: 'plate_fit' as const,
                pass: false,
                value: Math.max(...meshReport.bboxMm),
                limit: Math.max(plateW, plateD),
                message: `Your part is ${size} mm and doesn't fit on the ${plateW} × ${plateD} mm plate in any orientation.`,
                fix: 'Make the part smaller, or split it into pieces that you glue together after printing.',
              }
            : {
                id: 'plate_fit' as const,
                pass: false,
                message: "The slicer couldn't prepare this model in any orientation.",
                fix: 'Check the model is a single solid that fits on a 256 mm plate, then export it again. A demo can look at the slicer logs.',
              },
      ];
  const report = checkReportSchema.parse({
    mesh: meshReport,
    candidates,
    chosenId: chosen?.id ?? null,
    rules,
    rulesPass: rules.every((r) => r.pass),
    previews: { views: [] },
    aiStatus: 'disabled',
  });
  return {
    report,
    thumbnail: chosen ? (thumbs.get(chosen.id) ?? null) : null,
    autoOriented,
    chosenFile: chosen ? (files.get(chosen.id) ?? null) : null,
  };
}

function failedMesh(mesh: MeshReport, rules: CheckReport['rules']): CheckOutput {
  return {
    report: checkReportSchema.parse({
      mesh,
      candidates: [],
      chosenId: null,
      rules,
      rulesPass: false,
      previews: { views: [] },
      aiStatus: 'disabled',
    }),
    thumbnail: null,
    autoOriented: null,
    chosenFile: null,
  };
}
