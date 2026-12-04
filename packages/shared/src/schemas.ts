// Shared records and boundary schemas (BUILD_SPEC 4.2, 4.3, 6.1, 6.5, 12.3–12.5).
// Every value crossing a boundary (HTTP, files, AI output, config) is parsed with these.
import { z } from 'zod';
import { JOB_EVENTS, JOB_STATES } from './job-state.ts';

/** Team codes are a stream number then a team letter, e.g. "4L". The allowed set is config. */
/** "0P" is the practice team for lectures (BUILD_SPEC 12.15); its prints never reach a printer. */
export const teamCodeSchema = z.string().regex(/^(?:[1-9][A-Z]|0P)$/, 'Team codes look like "4L".');
export type TeamCode = z.infer<typeof teamCodeSchema>;

export function teamCodes(streams: number[], letters: string): TeamCode[] {
  return streams.flatMap((s) => [...letters].map((l) => `${s}${l}`));
}

export const pinSchema = z.string().regex(/^\d{6}$/, 'The PIN is six digits.');

export const jobStateSchema = z.enum(JOB_STATES);
export const jobEventSchema = z.enum(JOB_EVENTS);
const isoTime = z.iso.datetime({ offset: true });

export const rotationSchema = z.object({
  xDeg: z.number(),
  yDeg: z.number(),
  zDeg: z.number(),
});

export const candidateSchema = z.object({
  id: z.string().min(1).max(40), // "auto", "face-1", ...
  label: z.string().max(80),
  rotation: z.union([rotationSchema, z.literal('auto')]),
  ok: z.boolean(),
  error: z.string().max(500).optional(),
  printSeconds: z.number().nonnegative().optional(),
  filamentG: z.number().nonnegative().optional(),
  supportG: z.number().nonnegative().optional(),
  supportShare: z.number().min(0).max(1).optional(),
  heightMm: z.number().nonnegative().optional(),
  footprintMm: z.tuple([z.number().nonnegative(), z.number().nonnegative()]).optional(),
  score: z.number().optional(),
});

export const ruleResultSchema = z.object({
  id: z.enum([
    'units',
    'watertight',
    'plate_fit',
    'height',
    'print_time',
    'filament',
    'support_share',
    'copies_fit', // all of a job's copies fit on one plate (BUILD_SPEC 12.15)
  ]),
  pass: z.boolean(),
  value: z.number().optional(),
  limit: z.number().optional(),
  message: z.string().max(500),
  fix: z.string().max(500).optional(),
});

export const aiResultSchema = z.object({
  verdict: z.enum(['ok', 'flag']),
  flags: z
    .array(
      z.object({
        type: z.enum(['printability', 'fragile', 'orientation', 'not_coursework', 'other']),
        detail: z.string().max(400),
      })
    )
    .max(10),
  studentMessage: z.string().max(800), // about 80 words
  demoNote: z.string().max(400), // about 40 words
});
export type AiResult = z.infer<typeof aiResultSchema>;

export const checkReportSchema = z.object({
  mesh: z.object({
    triangles: z.number().int().nonnegative(),
    bboxMm: z.tuple([z.number(), z.number(), z.number()]),
    watertight: z.boolean(),
    badEdges: z.number().int().nonnegative().optional(),
    volumeMm3: z.number(),
    unitsSuspect: z.enum(['too_small', 'too_large']).nullable(),
  }),
  candidates: z.array(candidateSchema).max(12),
  chosenId: z.string().nullable(),
  rules: z.array(ruleResultSchema),
  rulesPass: z.boolean(),
  previews: z.object({
    slicerThumbnail: z.string().optional(),
    views: z.array(z.string()).max(4),
  }),
  ai: aiResultSchema.optional(),
  aiStatus: z.enum(['ok', 'unavailable', 'disabled']).optional(),
});
export type CheckReport = z.infer<typeof checkReportSchema>;

export const stateHistoryEntrySchema = z.object({
  state: jobStateSchema,
  event: z.union([jobEventSchema, z.literal('created')]),
  at: isoTime,
  by: z.string().min(1).max(120),
});

/** Portal-side job record (portal is the source of truth). Team login replaces studentEmail. */
export const jobRecordSchema = z.object({
  id: z.string().min(1),
  teamId: teamCodeSchema,
  title: z.string().min(1).max(80),
  studentNote: z.string().max(300),
  createdAt: isoTime,
  state: jobStateSchema,
  stateHistory: z.array(stateHistoryEntrySchema),
  files: z.object({ stl: z.string(), views: z.array(z.string()).max(4) }),
  previousJobId: z.string().optional(), // resubmission of a needs_changes job
  checkReport: checkReportSchema.optional(),
  chosenCandidateId: z.string().optional(),
  demoDecision: z
    .object({
      by: z.string(),
      at: isoTime,
      decision: z.enum(['approved', 'rejected']),
      message: z.string().max(2000),
    })
    .optional(),
  plateId: z.string().optional(),
  printerId: z.string().optional(),
  photos: z.array(z.string()),
  failureReason: z.string().max(2000).optional(),
});
export type JobRecord = z.infer<typeof jobRecordSchema>;

/** Plate coordinates: origin front-left corner, x to the right, y toward the back, mm. */
export const footprintSchema = z.object({
  xMm: z.number(),
  yMm: z.number(),
  wMm: z.number().positive(),
  hMm: z.number().positive(),
  angleDeg: z.number(),
});
export type Footprint = z.infer<typeof footprintSchema>;
export const detectionSchema = footprintSchema.extend({ areaMm2: z.number().nonnegative() });
export type Detection = z.infer<typeof detectionSchema>;

/** Farm-side printer record (farm is the source of truth). */
export const printerRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  gcodeState: z.string().nullable(), // IDLE, PREPARE, RUNNING, PAUSE, FINISH, FAILED (TODO(verify))
  progressPct: z.number().min(0).max(100).nullable(),
  remainingMin: z.number().nonnegative().nullable(),
  bedTempC: z.number().nullable(),
  nozzleTempC: z.number().nullable(),
  errors: z.array(z.string()),
  currentPlateId: z.string().nullable(),
  /** The arm says the plate is clear and a demo must confirm it (requireDemoConfirm). */
  awaitingConfirm: z.boolean().default(false),
  plateClear: z.boolean(),
  plateClearSetBy: z
    .string()
    .regex(/^(demo:.+|arm:.+)$/)
    .nullable(),
  plateClearSetAt: isoTime.nullable(),
  paused: z.boolean(),
  /** Out of service: no new jobs and no offline alerts until a demo turns it back on. */
  disabled: z.boolean().default(false),
  /** Added from the demo portal (not farm.yaml), so it can also be removed there. */
  removable: z.boolean().default(false),
  armEnabled: z.boolean(),
});
export type PrinterRecord = z.infer<typeof printerRecordSchema>;

/** A printer a demo adds from the portal (BUILD_SPEC 12.12). The access code is a
 *  secret: it goes to the farm once and is never shown or logged afterwards. */
export const newPrinterSchema = z.object({
  name: z.string().trim().min(1, 'Give the printer a name.').max(40),
  host: z
    .string()
    .trim()
    .min(1, "Type the printer's IP address.")
    .max(253)
    .regex(/^[A-Za-z0-9.-]+$/, 'The address should look like 192.168.1.50.'),
  serial: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{6,32}$/, 'The serial number is letters and digits (Settings → Device).'),
  accessCode: z
    .string()
    .trim()
    .min(4, 'Type the LAN access code shown on the printer screen.')
    .max(32),
  armEnabled: z.boolean().default(false),
  useAms: z.boolean().default(false),
  driver: z.enum(['bambu', 'sim']).default('bambu'),
});
export type NewPrinter = z.infer<typeof newPrinterSchema>;

/** One placed part on a shared plate, with its tear-away tag (12.4, 12.5). */
export const platePartSchema = z.object({
  jobId: z.string().min(1),
  teamId: teamCodeSchema,
  part: footprintSchema, // the part's envelope on the plate
  tag: footprintSchema, // the tag plate
  inFlexZone: z.boolean(),
});
export const plateSchema = z.object({
  id: z.string().min(1),
  createdAt: isoTime,
  printerId: z.string().nullable(),
  parts: z.array(platePartSchema).min(1),
  status: z.enum(['planned', 'dispatching', 'printing', 'finished', 'failed', 'cancelled']),
});
export type Plate = z.infer<typeof plateSchema>;
