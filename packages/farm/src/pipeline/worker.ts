// Check worker: polls the portal for uploaded jobs, checks up to slicer.concurrency at
// once, oldest first, and posts the results (BUILD_SPEC 6.1 + 6.2, 12.13). Slicing problems become rule results the team
// can act on; crashes of the pipeline itself are retried, then handed to a demo.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkReportSchema,
  type Logger,
  type OrientationChoice,
  type PrintSettings,
  type RulesConfig,
} from '@print-farm/shared';
import type { Slicer } from '../slicer/runner.ts';
import type { PortalClient } from '../portal-client/client.ts';
import { checkModel } from './check.ts';
import { runAiCheck, type AiProvider } from '../ai/ai.ts';

export const MAX_CHECK_ATTEMPTS = 3;

/** Run fn over items, oldest first, with at most `limit` running at once. */
export async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
}

export interface WorkerOptions {
  portal: PortalClient;
  slicer: Slicer;
  rules: RulesConfig;
  runtimeDir: string;
  orientationCandidates: number;
  minFaceAreaMm2: number;
  supportPenaltySecondsPerGram: number;
  log: Logger;
  keepFiles?: boolean;
  /** AI notes for demos (M2); null or absent = AI check disabled. */
  ai?: AiProvider | null;
  /** Jobs checked at the same time (slicer.concurrency); default 1. */
  concurrency?: number;
}

export class CheckWorker {
  readonly opts: WorkerOptions;
  readonly #attempts = new Map<string, number>();
  #recovered = false;
  constructor(opts: WorkerOptions) {
    this.opts = opts;
  }

  /** Check every job waiting right now, oldest first. Returns how many were checked. */
  async runOnce(): Promise<number> {
    const work = await this.opts.portal.work();
    let done = 0;
    // On start-up, anything still "checking" was interrupted by a farm restart
    // (there is one farm). Put it back in the queue; it is picked up next poll.
    if (!this.#recovered) {
      this.#recovered = true;
      for (const job of work.checking)
        await this.opts.portal
          .event(job.id, 'check_retry', { reason: 'The farm restarted; checking again.' })
          .then(() => this.opts.log.warn({ jobId: job.id }, 'requeued an interrupted check'))
          .catch((e: Error) =>
            this.opts.log.warn({ jobId: job.id, err: e.message }, 'could not requeue')
          );
    }
    await eachLimited(work.check, this.opts.concurrency ?? 1, async (job) => {
      try {
        await this.checkJob(
          job.id,
          job.number,
          job.files.filter((f) => /^view-\d\.png$/.test(f)),
          job.printSettings ?? undefined,
          { title: job.title, studentNote: job.studentNote },
          job.orientation ?? null,
          job.copies
        );
        done++;
      } catch (error) {
        // e.g. the team cancelled it meanwhile (409/404): skip it, keep checking the rest.
        this.opts.log.warn({ jobId: job.id, err: (error as Error).message }, 'skipped job');
      }
    });
    return done;
  }

  async checkJob(
    jobId: string,
    number: number,
    views: string[],
    printSettings?: PrintSettings,
    text: { title: string; studentNote: string } = { title: '', studentNote: '' },
    orientation: OrientationChoice | null = null,
    copies = 1
  ) {
    const { portal, log } = this.opts;
    const jobLog = log.child({ jobId, number });
    const dir = path.join(this.opts.runtimeDir, 'checks', jobId);
    await portal.event(jobId, 'check_started');
    const attempt = (this.#attempts.get(jobId) ?? 0) + 1;
    this.#attempts.set(jobId, attempt);
    try {
      await mkdir(dir, { recursive: true });
      const stl = path.join(dir, 'model.stl');
      await writeFile(stl, await portal.download(jobId, 'model.stl'));
      const started = Date.now();
      const { report, thumbnail, autoOriented } = await checkModel(stl, {
        rules: this.opts.rules,
        slicer: this.opts.slicer,
        workDir: path.join(dir, 'work'),
        orientationCandidates: this.opts.orientationCandidates,
        minFaceAreaMm2: this.opts.minFaceAreaMm2,
        supportPenaltySecondsPerGram: this.opts.supportPenaltySecondsPerGram,
        printSettings,
        orientation,
        copies,
        log: jobLog,
      });
      report.previews.views = views;
      // AI notes only for models that passed the rules: a failed model goes back to
      // the team anyway, so asking the AI would only cost money.
      if (report.rulesPass && this.opts.ai) {
        const viewBytes = await Promise.all(
          views.map((v) => portal.download(jobId, v).catch(() => null))
        );
        const outcome = await runAiCheck(
          this.opts.ai,
          {
            ...text,
            printSettings: printSettings ?? null,
            chosen: report.candidates.find((c) => c.id === report.chosenId) ?? null,
            rules: report.rules,
            mesh: report.mesh,
            slicerThumbnail: thumbnail,
            views: viewBytes.filter((b): b is Uint8Array => !!b),
          },
          jobLog
        );
        report.aiStatus = outcome.aiStatus;
        if ('ai' in outcome) report.ai = outcome.ai;
      }
      await portal.checkResult(jobId, report, thumbnail, autoOriented);
      this.#attempts.delete(jobId);
      jobLog.info(
        {
          rulesPass: report.rulesPass,
          chosen: report.chosenId,
          seconds: (Date.now() - started) / 1000,
        },
        'checked'
      );
    } catch (error) {
      jobLog.error({ err: (error as Error).message, attempt }, 'check crashed');
      if (attempt < MAX_CHECK_ATTEMPTS) {
        await portal
          .event(jobId, 'check_retry', {
            reason: `Check interrupted (attempt ${attempt}); retrying.`,
          })
          .catch(() => undefined);
      } else {
        this.#attempts.delete(jobId);
        // Not the team's fault: say so, and keep the farm's error for the demos.
        const report = checkReportSchema.parse({
          mesh: {
            triangles: 0,
            bboxMm: [0, 0, 0],
            watertight: false,
            volumeMm3: 0,
            unitsSuspect: null,
          },
          candidates: [],
          chosenId: null,
          rules: [
            {
              id: 'plate_fit',
              pass: false,
              message:
                "The farm couldn't check this model because of a problem on the farm computer.",
              fix: 'This is probably not your fault. Ask a demo, or upload the model again.',
            },
          ],
          rulesPass: false,
          previews: { views },
          aiStatus: 'disabled',
        });
        await portal
          .checkResult(jobId, report, null)
          .catch((e: Error) => jobLog.error({ err: e.message }, 'could not report failure'));
      }
    } finally {
      if (!this.opts.keepFiles) await rm(dir, { recursive: true, force: true });
    }
  }
}
