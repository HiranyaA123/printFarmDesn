// Arm configuration (config/arm.json) and calibration files (data/arm/), all
// validated with zod. Paths in the config are relative to the repo root.
import { readFileSync, existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const positive = z.number().positive();
const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export const jointSchema = z
  .object({
    name: z.string().min(1),
    urdfJoint: z.string().min(1),
    id: z.number().int().min(0).max(253),
    zeroCount: z.number().int(),
    direction: z.union([z.literal(1), z.literal(-1)]),
    minCount: z.number().int().min(0),
    maxCount: z.number().int(),
  })
  .refine((j) => j.minCount < j.maxCount, 'minCount must be below maxCount');
export type JointConfig = z.infer<typeof jointSchema>;

export const pushSchema = z.object({
  pusherWidthMm: positive,
  safeMarginMm: z.number().nonnegative(),
  startMarginMm: z.number().nonnegative(),
  pushClearanceMm: z.number().nonnegative(),
  overshootMm: z.number().nonnegative(),
  dryRunLiftMm: z.number().nonnegative(),
  retractZMm: positive,
  pushSpeedMmS: positive,
  moveSpeedMmS: positive,
});
export type PushConfig = z.infer<typeof pushSchema>;

export const workspaceSchema = z.object({
  xMinMm: z.number(),
  xMaxMm: z.number(),
  yMinMm: z.number(),
  yMaxMm: z.number(),
  zMaxMm: z.number(),
});
export type Workspace = z.infer<typeof workspaceSchema>;

export const visionSchema = z.object({
  mmPerPx: positive,
  plateSizeMm: z.tuple([positive, positive]),
  diffThreshold: z.number().min(0).max(1),
  brightThreshold: z.number().min(0).max(1),
  openRadiusPx: z.number().int().min(0).max(10),
  minBlobAreaMm2: z.number().nonnegative(),
  minClearAreaMm2: z.number().nonnegative(),
});
export type VisionConfig = z.infer<typeof visionSchema>;

export const servoSchema = z.object({
  enabled: z.boolean(),
  port: z.string(),
  baud: z.number().int().positive(),
  model: z.string(),
  timeoutMs: positive,
  countsPerRev: z.number().int().positive(),
  stepMm: positive,
  stepSpeedRaw: z.number().int().positive(),
  poseSpeedRaw: z.number().int().positive(),
  accRaw: z.number().int().min(0).max(254),
  liftSpeedMmS: positive,
  toleranceCounts: z.number().int().positive(),
  stepTimeoutSeconds: positive,
  poseTimeoutSeconds: positive,
  pollMs: positive,
  healthEverySeconds: positive,
  maxTempC: positive,
});
export type ServoConfig = z.infer<typeof servoSchema>;

export const armConfigSchema = z.object({
  farm: z.object({
    host: z.string(),
    port: z.number().int().positive(),
    heartbeatSeconds: positive,
    reconnectSeconds: positive,
  }),
  paths: z.object({ data: z.string(), frames: z.string(), cycles: z.string(), urdf: z.string() }),
  camera: z.object({
    ffmpeg: z.string(),
    format: z.enum(['dshow', 'v4l2', 'avfoundation']),
    device: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    timeoutSeconds: positive,
  }),
  vision: visionSchema,
  push: pushSchema,
  workspace: workspaceSchema,
  maxAttempts: z.number().int().min(1).max(5),
  servo: servoSchema,
  joints: z.array(jointSchema).min(1),
  tool: z.object({
    parentLink: z.string(),
    offsetMm: vec3,
    downAxis: vec3, // the tool-frame axis that must point straight down
    gripperRad: z.number(),
  }),
});
export type ArmConfig = z.infer<typeof armConfigSchema>;

export function loadArmConfig(file = path.join('config', 'arm.json')): ArmConfig {
  if (!existsSync(file))
    throw new Error(`${file} is missing: copy config/arm.example.json to config/arm.json.`);
  const parsed = armConfigSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success)
    throw new Error(
      `${file} is invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`
    );
  return parsed.data;
}

// ---- calibration files (data/arm/) ----

/** data/arm/arm.json: poses that belong to the arm, not to a printer. Raw servo
 *  counts, so a later change to the joint zeros or directions can't corrupt them. */
export const armCalibrationSchema = z.object({ parkCounts: z.array(z.number().int()) });
export type ArmCalibration = z.infer<typeof armCalibrationSchema>;

const matrix = (rows: number, cols: number) =>
  z.array(z.array(z.number()).length(cols)).length(rows);

/** data/arm/printers/<id>.json. The empty-plate reference is <id>-reference.png next to it. */
export const printerCalibrationSchema = z.object({
  H: matrix(3, 3).optional(), // camera image px -> plate mm
  photoCounts: z.array(z.number().int()).optional(),
  plateToArm: matrix(4, 4).optional(), // plate frame -> arm base frame, mm
  updatedAt: z.string().optional(),
});
export type PrinterCalibration = z.infer<typeof printerCalibrationSchema>;

export const PRINTER_ID = /^[a-z0-9-]+$/;

export function printerFile(dataDir: string, printerId: string, suffix = '.json') {
  if (!PRINTER_ID.test(printerId)) throw new Error(`"${printerId}" is not a valid printer id.`);
  return path.join(dataDir, 'printers', `${printerId}${suffix}`);
}

export async function readJson<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
  if (!existsSync(file)) return null;
  return schema.parse(JSON.parse(await readFile(file, 'utf8')));
}

/** Write via a temp file and rename, so a crash never leaves half a file. */
export async function writeJsonAtomic(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, file);
}

export async function updatePrinterCalibration(
  dataDir: string,
  printerId: string,
  patch: Partial<PrinterCalibration>
) {
  const file = printerFile(dataDir, printerId);
  const current = (await readJson(file, printerCalibrationSchema)) ?? {};
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  await writeJsonAtomic(file, printerCalibrationSchema.parse(next));
  return next;
}
