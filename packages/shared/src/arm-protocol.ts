// Farm ↔ MATLAB arm protocol (BUILD_SPEC 6.5): UTF-8 JSON, one object per line, over
// a local TCP connection. Every message has type, id (uuid) and ts (ISO time).
import { z } from 'zod';
import { detectionSchema, footprintSchema } from './schemas.ts';

const envelope = { id: z.string().min(1).max(64), ts: z.iso.datetime({ offset: true }) };

export const ARM_STATES = [
  'IDLE',
  'MOVING',
  'DETECTING',
  'PUSHING',
  'VERIFYING',
  'FAULT',
  'ESTOP',
] as const;

// ---- farm → arm ----
export const helloAckSchema = z.object({
  type: z.literal('hello_ack'),
  ...envelope,
  mode: z.enum(['advisory', 'active']),
});
export const observeRequestSchema = z.object({
  type: z.literal('observe_request'),
  ...envelope,
  requestId: z.string(),
  printerId: z.string(),
  expect: z.enum(['part', 'empty']),
  expected: z.array(footprintSchema).optional(),
});
export const cycleRequestSchema = z.object({
  type: z.literal('cycle_request'),
  ...envelope,
  cycleId: z.string(),
  printerId: z.string(),
  expected: z.array(footprintSchema),
  maxPartHeightMm: z.number().positive(),
  maxAttempts: z.number().int().min(1).max(5),
  flex: z.boolean(),
});
export const abortSchema = z.object({
  type: z.literal('abort'),
  ...envelope,
  cycleId: z.string(),
  reason: z.string().max(500),
});
export const pingSchema = z.object({ type: z.literal('ping'), ...envelope });
export const farmToArmSchema = z.discriminatedUnion('type', [
  helloAckSchema,
  observeRequestSchema,
  cycleRequestSchema,
  abortSchema,
  pingSchema,
]);
export type FarmToArm = z.infer<typeof farmToArmSchema>;

// ---- arm → farm ----
export const helloSchema = z.object({
  type: z.literal('hello'),
  ...envelope,
  version: z.string().max(40),
  calibratedPrinters: z.array(z.string()),
  capabilities: z.array(z.string()),
});
export const heartbeatSchema = z.object({
  type: z.literal('heartbeat'),
  ...envelope,
  state: z.enum(ARM_STATES),
  cycleId: z.string().optional(),
});
export const observeResultSchema = z.object({
  type: z.literal('observe_result'),
  ...envelope,
  requestId: z.string(),
  parts: z.array(detectionSchema),
  clear: z.boolean(),
  framePath: z.string().max(500),
});
export const detectionMessageSchema = z.object({
  type: z.literal('detection'),
  ...envelope,
  cycleId: z.string(),
  attempt: z.number().int().min(1),
  parts: z.array(detectionSchema),
  framePath: z.string().max(500),
});
export const cycleResultSchema = z.object({
  type: z.literal('cycle_result'),
  ...envelope,
  cycleId: z.string(),
  result: z.enum(['cleared', 'needs_demo', 'aborted', 'fault']),
  attempts: z.number().int().min(0),
  reason: z.string().max(500).optional(),
  photoPath: z.string().max(500),
});
export const faultSchema = z.object({
  type: z.literal('fault'),
  ...envelope,
  code: z.string().max(40),
  message: z.string().max(500),
});
export const armToFarmSchema = z.discriminatedUnion('type', [
  helloSchema,
  heartbeatSchema,
  observeResultSchema,
  detectionMessageSchema,
  cycleResultSchema,
  faultSchema,
]);
export type ArmToFarm = z.infer<typeof armToFarmSchema>;

/** Build a farm → arm message with a fresh envelope. */
export function farmMessage<T extends FarmToArm['type']>(
  type: T,
  body: Omit<Extract<FarmToArm, { type: T }>, 'type' | 'id' | 'ts'>,
  now = new Date()
): Extract<FarmToArm, { type: T }> {
  return farmToArmSchema.parse({
    type,
    id: crypto.randomUUID(),
    ts: now.toISOString(),
    ...body,
  }) as Extract<FarmToArm, { type: T }>;
}
