// Config loading (BUILD_SPEC 5 and 12). YAML files are parsed, then `${VAR}` in any
// string value is replaced from the environment (.env), then validated with zod.
// Errors name the setting and the problem, never the value, so secrets can't leak.
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { studentSettingsLimitsSchema } from './print-settings.ts';

// ${NAME} must be set; ${NAME:-fallback} uses the fallback (possibly empty) when unset.
const VAR = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Replace ${VAR} inside string values of an already-parsed document. */
export function substituteEnv(
  value: unknown,
  env: Record<string, string | undefined>,
  at = ''
): unknown {
  if (typeof value === 'string')
    return value.replace(VAR, (_, name: string, fallback: string | undefined) => {
      const found = env[name];
      if ((found === undefined || found === '') && fallback !== undefined) return fallback;
      if (found === undefined || found === '')
        throw new ConfigError(
          `${at || 'config'}: environment variable ${name} is not set (add it to .env).`
        );
      return found;
    });
  if (Array.isArray(value)) return value.map((v, i) => substituteEnv(v, env, `${at}[${i}]`));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substituteEnv(v, env, at ? `${at}.${k}` : k)])
    );
  return value;
}

export function parseConfig<S extends z.ZodType>(
  text: string,
  schema: S,
  env: Record<string, string | undefined>,
  source = 'config'
): z.infer<S> {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    throw new ConfigError(
      `${source}: not valid YAML (${(error as Error).message.split('\n')[0]}).`
    );
  }
  const result = schema.safeParse(substituteEnv(doc ?? {}, env));
  if (!result.success)
    throw new ConfigError(
      `${source} is invalid:\n` +
        result.error.issues
          .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('\n')
    );
  return result.data;
}

export async function loadConfig<S extends z.ZodType>(
  path: string,
  schema: S,
  env: Record<string, string | undefined> = process.env
): Promise<z.infer<S>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new ConfigError(`Config file not found: ${path} (copy the matching .example.yaml).`);
  }
  return parseConfig(text, schema, env, path);
}

const positive = z.number().positive();
const port = z.number().int().min(1).max(65535);
const secret = (min: number) => z.string().min(min, `must be at least ${min} characters`);

// ---------- farm.yaml ----------
/** The slicer section alone, so "farm check" works without printer secrets. */
export const slicerConfigSchema = z.object({
  executable: z.string().min(1),
  datadir: z.string().min(1),
  profiles: z.object({ machine: z.string(), process: z.string(), filament: z.string() }),
  timeoutSeconds: positive.default(300),
  concurrency: z.number().int().min(1).max(4).default(1),
  lowPriority: z.boolean().default(true),
  orientationCandidates: z.number().int().min(1).max(8).default(4),
  minFaceAreaMm2: positive.default(25),
  supportPenaltySecondsPerGram: z.number().nonnegative(),
});
export type SlicerConfig = z.infer<typeof slicerConfigSchema>;

export const farmConfigSchema = z
  .object({
    portal: z.object({
      baseUrl: z.url(),
      farmToken: secret(24),
      pollSeconds: positive.default(5),
    }),
    slicer: slicerConfigSchema,
    /** Read by the supervisor (tools/supervisor.ts); BUILD_SPEC 12.13. */
    backup: z
      .object({
        keep: z.number().int().min(1).max(365).default(14),
        /** Second copy on another disk, share or synced folder; null = none. */
        mirror: z.string().min(1).nullable().default(null),
      })
      .default({ keep: 14, mirror: null }),
    ai: z.object({
      enabled: z.boolean().default(false),
      provider: z.enum(['anthropic', 'mock']).default('anthropic'),
      model: z.string().default('claude-haiku-5-5'),
      apiKey: z.string().optional(),
      timeoutSeconds: positive.default(30),
      maxRetries: z.number().int().min(0).max(3).default(1),
    }),
    printers: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]+$/),
          name: z.string().min(1),
          host: z.string().min(1),
          serial: z.string().min(1),
          accessCode: z.string().min(1),
          armEnabled: z.boolean().default(false),
          useAms: z.boolean().default(false),
          /** "sim" runs a simulated printer (demos, testing without hardware). */
          driver: z.enum(['bambu', 'sim']).default('bambu'),
        })
      )
      .refine(
        (list) => new Set(list.map((p) => p.id)).size === list.length,
        'printer ids must be unique'
      ),
    cycle: z.object({
      coolBedC: positive,
      maxAttempts: z.number().int().min(1).max(5).default(3),
      requireDemoConfirm: z.boolean().default(true),
    }),
    arm: z.object({
      bridgeHost: z.string().default('127.0.0.1'),
      bridgePort: port.default(7071),
      heartbeatTimeoutSeconds: positive.default(3),
      /** advisory (Phase 2): the camera only looks; active (Phase 3+): the arm clears plates. */
      mode: z.enum(['advisory', 'active']).default('advisory'),
    }),
    dispatch: z
      .object({
        startTimeoutSeconds: positive.default(90), // PREPARE/RUNNING must appear within this
        simPrintSeconds: positive.default(20), // only for driver: sim
      })
      .default({ startTimeoutSeconds: 90, simPrintSeconds: 20 }),
    tv: z.object({
      port: port.default(8090),
      host: z.string().default('0.0.0.0'), // the TV is a screen on the lab network
      framesDir: z.string(),
    }),
    paths: z.object({ data: z.string(), runtime: z.string() }),
  })
  .refine((c) => !(c.ai.enabled && c.ai.provider === 'anthropic' && !c.ai.apiKey), {
    message: 'set ANTHROPIC_API_KEY in .env, or turn ai.enabled off',
    path: ['ai', 'apiKey'],
  });
export type FarmConfig = z.infer<typeof farmConfigSchema>;

// ---------- portal.yaml ----------
export const portalConfigSchema = z
  .object({
    port: port.default(8080),
    publicBaseUrl: z.url(),
    authMode: z.enum(['dev', 'pin']),
    teams: z.object({
      streams: z.array(z.number().int().min(1).max(9)).min(1),
      letters: z.string().regex(/^[A-Z]+$/),
    }),
    pin: z.object({
      maxFailedAttempts: z.number().int().min(3).default(20),
      windowMinutes: positive.default(15),
    }),
    demo: z.object({
      username: z.string().min(1).default('demo'),
      password: secret(14),
    }),
    sessionSecret: secret(32),
    farmToken: secret(24),
    uploadLimitMb: positive.max(200).default(50),
    retentionDays: z.number().min(0).default(0), // 0 = keep every model
    // No emails: teams see their updates on the website when they sign in (BUILD_SPEC 12.3).
    paths: z.object({ data: z.string() }),
  })
  .refine((c) => c.farmToken !== c.sessionSecret, {
    message: 'farmToken and sessionSecret must differ',
    path: ['farmToken'],
  });
export type PortalConfig = z.infer<typeof portalConfigSchema>;

/** The dev login is never allowed in production (BUILD_SPEC 6.2). */
export function assertSafeAuthMode(
  config: Pick<PortalConfig, 'authMode'>,
  nodeEnv = process.env.NODE_ENV
) {
  if (config.authMode === 'dev' && nodeEnv === 'production')
    throw new ConfigError('authMode "dev" is refused when NODE_ENV=production.');
}

// ---------- rules.yaml (limits, plate layout, flexer zone, tags) ----------
const corner = z.enum(['front-left', 'front-right', 'back-left', 'back-right']);
const rect = z.object({
  xMm: z.number().min(0),
  yMm: z.number().min(0),
  wMm: positive,
  hMm: positive,
});

export const rulesConfigSchema = z
  .object({
    plate: z.object({
      sizeMm: z.tuple([positive, positive]),
      marginMm: z.number().min(0),
      partSpacingMm: z.number().min(0), // room for brim/supports between neighbours
      exclusions: z.array(rect).default([]), // e.g. the P1S front-left zone
      flexZone: z.object({
        enabled: z.boolean(),
        corner,
        widthMm: positive,
        depthMm: positive,
        maxPartFootprintMm: z.tuple([positive, positive]),
        maxPartHeightMm: positive,
      }),
    }),
    tag: z.object({
      layerHeightMm: positive,
      layers: z.number().int().min(1).max(6),
      charHeightMm: positive,
      strokeMm: positive,
      borderMm: positive,
      gapMm: positive, // tag edge to part
      bridgeWidthMm: positive,
      bridgeLayers: z.number().int().min(1).max(6),
      notchWidthMm: positive,
      notchLayers: z.number().int().min(1).max(6),
      overlapMm: z.number().min(0).max(1),
    }),
    studentSettings: studentSettingsLimitsSchema,
    maxHeightMm: positive,
    maxPrintMinutes: positive,
    maxFilamentG: positive,
    maxSupportShare: z.number().min(0).max(1),
    units: z.object({ minLongestSideMm: positive, maxLongestSideMm: positive }),
    mesh: z.object({ requireWatertight: z.boolean() }),
  })
  .superRefine((r, ctx) => {
    const [w, d] = r.plate.sizeMm;
    const fz = r.plate.flexZone;
    if (fz.widthMm > w || fz.depthMm > d)
      ctx.addIssue({
        code: 'custom',
        path: ['plate', 'flexZone'],
        message: 'zone is larger than the plate',
      });
    if (r.tag.notchWidthMm > r.tag.bridgeWidthMm)
      ctx.addIssue({
        code: 'custom',
        path: ['tag', 'notchWidthMm'],
        message: 'notch must be narrower than the bridge',
      });
    if (r.tag.notchLayers > r.tag.bridgeLayers || r.tag.bridgeLayers > r.tag.layers)
      ctx.addIssue({
        code: 'custom',
        path: ['tag'],
        message: 'layers must satisfy notchLayers <= bridgeLayers <= layers',
      });
    if (r.tag.strokeMm < 0.8)
      ctx.addIssue({
        code: 'custom',
        path: ['tag', 'strokeMm'],
        message: 'strokes under 0.8 mm (two lines) print poorly',
      });
    if (r.units.minLongestSideMm >= r.units.maxLongestSideMm)
      ctx.addIssue({ code: 'custom', path: ['units'], message: 'min must be below max' });
  });
export type RulesConfig = z.infer<typeof rulesConfigSchema>;
