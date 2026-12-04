// Course settings demos change on the Settings page (BUILD_SPEC 12.15), the fair print
// queue, and the "ready by about…" estimate. Pure functions; the portal stores the
// settings in its database and both the website and the server use these.
import { z } from 'zod';

/** The practice team for lectures: its prints are checked but never printed. */
export const PRACTICE_TEAM = '0P';

const text = (max: number) => z.string().trim().max(max);
const isoTime = z.iso.datetime({ offset: true });

export const deadlineSchema = z.object({
  id: z.string().min(1).max(40),
  title: text(100).min(1, 'Give the deadline a name.'),
  dueAt: isoTime,
});
export type Deadline = z.infer<typeof deadlineSchema>;

/** Pictures a tip can have on the design tips page (drawn in the website, BUILD_SPEC 12.16). */
export const TIP_ICONS = [
  'size',
  'layers',
  'walls',
  'fit',
  'overhang',
  'copies',
  'wing',
  'printer',
  'idea',
] as const;
export type TipIcon = (typeof TIP_ICONS)[number];
export const TIP_ICON_LABELS: Record<TipIcon, string> = {
  size: 'Ruler and part',
  layers: 'Layers and a load',
  walls: 'Thin wall',
  fit: 'Peg and hole',
  overhang: 'Overhang with supports',
  copies: 'Several copies',
  wing: 'Morphing wing',
  printer: '3D printer',
  idea: 'Light bulb',
};

/** Starter tips saved before tips had pictures keep the picture they were written with. */
const STARTER_ICONS: Record<string, TipIcon> = {
  size: 'size',
  strength: 'layers',
  walls: 'walls',
  fit: 'fit',
  overhangs: 'overhang',
  copies: 'copies',
};

export const tipSchema = z.preprocess(
  (v) =>
    v && typeof v === 'object' && !('icon' in v) && 'id' in v
      ? { ...v, icon: STARTER_ICONS[String(v.id)] ?? 'idea' }
      : v,
  z.object({
    id: z.string().min(1).max(40),
    title: text(120).min(1, 'Give the tip a heading.'),
    body: text(4000),
    icon: z.enum(TIP_ICONS).default('idea'),
  })
);
export type Tip = z.infer<typeof tipSchema>;

export const DEFAULT_TIPS: Tip[] = [
  {
    id: 'size',
    icon: 'size',
    title: 'Check the size and units',
    body: 'Export your part in millimetres. The plate is 256 × 256 mm and parts can be up to 150 mm tall. A part that looks tiny or huge in the preview was probably exported in the wrong units.',
  },
  {
    id: 'strength',
    icon: 'layers',
    title: 'Lay the part so the load runs along the layers',
    body: 'A print is weakest between its layers. If a part will be bent or pulled, choose the face on the plate so the force runs along the layers, not across them.',
  },
  {
    id: 'walls',
    icon: 'walls',
    title: 'Keep walls and pins thick enough',
    body: 'Walls thinner than about 1 mm may not print. Small pins and thin tabs snap easily: make them thicker or add a fillet where they join.',
  },
  {
    id: 'fit',
    icon: 'fit',
    title: 'Leave a gap for parts that fit together',
    body: 'Holes print slightly small and pegs slightly large. Leave about 0.2–0.3 mm of clearance on each side for parts that slide together.',
  },
  {
    id: 'overhangs',
    icon: 'overhang',
    title: 'Overhangs need supports',
    body: 'Faces that hang out past about 45° need supports, which use more plastic and leave marks. Turning the part so it has fewer overhangs is often better.',
  },
  {
    id: 'copies',
    icon: 'copies',
    title: 'Need several of the same part?',
    body: 'Upload it once and set how many copies you need. They print together on one plate, each with your team tag.',
  },
];

export const courseSettingsSchema = z.object({
  collection: z
    .object({
      /** Where teams pick up their parts, e.g. "Shelf by the door of the Makerspace (J17 G05)". */
      location: text(300).default(''),
      /** Parts waiting longer than this are overdue. */
      windowHours: z
        .number()
        .int()
        .min(1)
        .max(24 * 14)
        .default(48),
      /** Anything else teams should know, e.g. opening hours. */
      note: text(500).default(''),
    })
    .default({ location: '', windowHours: 48, note: '' }),
  deadlines: z.array(deadlineSchema).max(30).default([]),
  tips: z.array(tipSchema).max(30).default(DEFAULT_TIPS),
  /** The most copies of one part a team can ask for in one upload. */
  maxCopies: z.number().int().min(1).max(20).default(10),
  /** Show the practice team (0P) in the team list, for lectures. */
  practiceTeam: z.boolean().default(true),
});
export type CourseSettings = z.infer<typeof courseSettingsSchema>;
export const defaultCourseSettings = (): CourseSettings => courseSettingsSchema.parse({});

/** The next deadline after `now`, if any. */
export function nextDeadline(deadlines: Deadline[], now: Date): Deadline | null {
  return (
    [...deadlines]
      .filter((d) => Date.parse(d.dueAt) > now.getTime())
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0] ?? null
  );
}

// ---------- fair queue ----------

export interface QueueEntry {
  id: string;
  teamId: string;
  approvedAt: string | null;
}

/**
 * Teams take turns (BUILD_SPEC 12.15): every team's oldest approved print comes before
 * any team's second, and so on; within a round, the earlier approval goes first. So a
 * team that uploads fifteen parts can't hold up everyone who uploaded one.
 */
export function fairOrder<T extends QueueEntry>(jobs: T[]): T[] {
  // Ties (same approval time) keep the order they came in, i.e. the database's.
  const items = jobs.map((job, index) => ({ job, index, time: job.approvedAt ?? '' }));
  const earlier = (a: (typeof items)[number], b: (typeof items)[number]) =>
    a.time.localeCompare(b.time) || a.index - b.index;
  const byTeam = new Map<string, typeof items>();
  for (const it of [...items].sort(earlier))
    byTeam.set(it.job.teamId, [...(byTeam.get(it.job.teamId) ?? []), it]);
  return [...byTeam.values()]
    .flatMap((list) => list.map((it, round) => ({ ...it, round })))
    .sort((a, b) => a.round - b.round || earlier(a, b))
    .map((r) => r.job);
}

// ---------- ready-by estimate ----------

/** Minutes between a plate finishing and its parts reaching the shelf (cooling and removal). */
export const CLEAR_MINUTES = 20;
/** Minutes to send a plate and heat up before printing starts. */
export const START_MINUTES = 5;

export interface ForecastPrinter {
  /** Minutes until this printer can start a new plate. */
  freeInMin: number;
}
export interface ForecastJob {
  id: string;
  /** Printing minutes for all of the job's copies. */
  minutes: number;
}
export interface JobForecast {
  /** 1 = next to print. */
  position: number;
  readyAt: string;
}

/**
 * Rough "ready by" times for the queue, in fair order: each job goes to the printer
 * that is free first. Plates hold several parts, so real times are usually sooner;
 * this errs late on purpose. No usable printers → no estimate.
 */
export function forecastQueue(
  queue: ForecastJob[],
  printers: ForecastPrinter[],
  now: Date
): Map<string, JobForecast> {
  const out = new Map<string, JobForecast>();
  if (!printers.length) return out;
  const free = printers.map((p) => Math.max(0, p.freeInMin));
  queue.forEach((job, i) => {
    let k = 0;
    for (let n = 1; n < free.length; n++) if (free[n]! < free[k]!) k = n;
    const done = free[k]! + START_MINUTES + Math.max(0, job.minutes);
    free[k] = done + CLEAR_MINUTES;
    out.set(job.id, {
      position: i + 1,
      readyAt: new Date(now.getTime() + (done + CLEAR_MINUTES) * 60_000).toISOString(),
    });
  });
  return out;
}

/** What the farm reports about a printer, as far as the estimate needs it. */
export interface PrinterTimes {
  gcodeState: string | null;
  remainingMin: number | null;
  currentPlateId: string | null;
  plateClear: boolean;
  paused: boolean;
}

/** Minutes until a printer can take its next plate. */
export function farmPrinterFreeIn(p: PrinterTimes): number {
  const busy = ['PREPARE', 'RUNNING', 'PAUSE'].includes(p.gcodeState ?? '');
  if (busy) return (p.remainingMin ?? 0) + CLEAR_MINUTES;
  if (p.currentPlateId || !p.plateClear) return CLEAR_MINUTES;
  return 0;
}

/** Printing minutes for a job: the chosen orientation's slicer time × copies. */
export function jobMinutes(printSeconds: number | undefined, copies: number): number {
  return ((printSeconds ?? 0) / 60) * Math.max(1, copies);
}
