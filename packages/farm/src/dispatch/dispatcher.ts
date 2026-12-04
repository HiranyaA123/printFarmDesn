// Dispatcher and plate-clear interlock (BUILD_SPEC 6.4, 10, 12.4).
//
// Safety invariants enforced here:
//  1. A print never starts on a printer whose plateClear is false.
//  2. plateClear becomes false before the upload, and stays false after FINISH or
//     FAILED (the farm never sets it back to true by itself).
//  3. plateClear becomes true only from a demo's "Plate cleared" command (recorded
//     with the demo's name) or, later, a confirmed arm clear.
//  5. No new print and no "plate cleared" while a printer is PREPARE/RUNNING/PAUSE.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  newPrinterSchema,
  orcaOverrides,
  type Logger,
  type PrintSettings,
  type PrinterRecord,
  type RulesConfig,
} from '@print-farm/shared';
import { parseStl, type Mesh } from '../mesh/mesh.ts';
import type { PortalClient, Work } from '../portal-client/client.ts';
import { BUSY_STATES, READY_STATES, type PrinterDriver } from '../printers/driver.ts';
import { attachPoint, planWholeJobs, type PlatePart } from '../plates/planner.ts';
import { buildPlateStl, orientedMesh } from '../plates/build.ts';
import type { Slicer } from '../slicer/runner.ts';
import { readGcode3mf, unappliedSettings } from '../slicer/gcode3mf.ts';
import { boundingBox } from '../mesh/mesh.ts';
import type { AddedPrinter, FarmStore, PlateRow } from './store.ts';
import type { CycleCoordinator } from '../cycle/coordinator.ts';

export interface PrinterInfo {
  id: string;
  name: string;
  armEnabled: boolean;
  useAms: boolean;
  /** Added from the demo portal, so a demo may remove it again. */
  removable?: boolean;
}

export interface DispatcherDeps {
  portal: PortalClient;
  printers: PrinterInfo[];
  drivers: Map<string, PrinterDriver>;
  store: FarmStore;
  rules: RulesConfig;
  slicer: Slicer;
  orient: { max: number; minFaceAreaMm2: number };
  runtimeDir: string;
  log: Logger;
  startTimeoutMs: number;
  now?: () => Date;
  /** How many queued jobs to consider for one plate (keeps planning time bounded). */
  maxJobsPerPlate?: number;
  /** The arm (M6); absent = every plate is cleared by a demo. */
  coordinator?: CycleCoordinator | null;
  /** Creates the driver for a printer a demo adds from the portal; absent = adding is refused. */
  makeDriver?: (p: AddedPrinter) => PrinterDriver;
}

type Queued = Work['queued'][number];

/** A queued job whose plate would not slice (BUILD_SPEC 12.13). */
interface Held {
  number: number;
  /** Plates with only this job on them that failed. */
  failures: number;
  /** Not before this time (ms). */
  until: number;
  error: string;
}
/** After this many failures on its own plate, demos are told (the job stays queued). */
export const HELD_ALERT_AFTER = 3;
/** Wait before retrying a job that failed on its own plate: 1, 2, 4 … capped at 30 minutes. */
export const heldDelayMs = (failures: number) =>
  Math.min(60_000 * 2 ** Math.max(0, failures - 1), 30 * 60_000);
const settingsKey = (s: PrintSettings | null | undefined, fallback: PrintSettings) => {
  const v = s ?? fallback;
  return JSON.stringify(
    Object.keys(v)
      .sort()
      .map((k) => [k, v[k as keyof PrintSettings]])
  );
};

export class Dispatcher {
  readonly d: DispatcherDeps;
  /** Job numbers waiting to print, for the TV (numbers only, never names). */
  lastQueued: number[] = [];
  /** Jobs held back because their plate would not slice, so they can't block the queue. */
  readonly held = new Map<string, Held>();
  /** Plate size limit per settings group after a shared plate failed; halves each time. */
  readonly #groupLimit = new Map<string, number>();
  constructor(deps: DispatcherDeps) {
    // Our own list: demos add and remove printers at run time.
    this.d = { ...deps, printers: [...deps.printers] };
  }
  #now() {
    return this.d.now ? this.d.now() : new Date();
  }
  #driver(id: string) {
    const drv = this.d.drivers.get(id);
    if (!drv) throw new Error(`No driver for printer ${id}`);
    return drv;
  }

  /**
   * On start-up: a plate whose state can't be confirmed is not clear. That covers a
   * printer we can't reach and a printer that still has a plate on record.
   */
  init() {
    for (const p of this.d.printers) {
      const online = this.#driver(p.id).state().online;
      if (!online || this.d.store.activePlate(p.id)) {
        if (this.d.store.flags(p.id).plateClear)
          this.d.log.warn(
            { printerId: p.id },
            'plate state unconfirmed at start-up; marked not clear'
          );
        this.d.store.setPlateClear(p.id, false, null, this.#now());
      }
    }
  }

  async tick(): Promise<void> {
    const work = await this.d.portal.work();
    this.lastQueued = work.queued.map((j) => j.number);
    for (const cmd of work.commands) await this.#command(cmd);
    for (const p of this.d.printers) await this.#follow(p);
    await this.#dispatch(work.queued);
    await this.#report();
  }

  // ---------- demo commands ----------
  async #command(cmd: Work['commands'][number]) {
    const { store, portal, log } = this.d;
    const printer = this.d.printers.find((p) => p.id === cmd.printerId);
    const ack = (ok: boolean, message?: string) =>
      portal
        .ack(cmd.id, ok, message)
        .catch((e: Error) => log.warn({ err: e.message }, 'ack failed'));
    if (cmd.type === 'add_printer') {
      if (printer) return ack(false, `A printer called ${cmd.printerId} already exists.`);
      const r = await this.#addPrinter(cmd.printerId, cmd.payload, cmd.by);
      return ack(r.ok, r.message);
    }
    if (!printer) return ack(false, 'Unknown printer.');
    const state = this.#driver(printer.id).state();
    if (cmd.type === 'pause' || cmd.type === 'resume') {
      store.setPaused(printer.id, cmd.type === 'pause');
      return ack(true);
    }
    if (cmd.type === 'disable' || cmd.type === 'enable') {
      store.setDisabled(printer.id, cmd.type === 'disable');
      log.info({ printerId: printer.id, by: cmd.by }, `printer ${cmd.type}d`);
      return ack(
        true,
        cmd.type === 'disable' && store.activePlate(printer.id)
          ? 'Out of service. The plate already on it is still followed until it is cleared.'
          : undefined
      );
    }
    if (cmd.type === 'remove_printer') {
      if (!printer.removable)
        return ack(false, 'This printer is set in farm.yaml. Turn it off here, or edit farm.yaml.');
      if (store.activePlate(printer.id))
        return ack(false, 'This printer still has a plate on record. Clear it first.');
      if (BUSY_STATES.has(state.gcodeState ?? '')) return ack(false, 'The printer is busy.');
      await this.#driver(printer.id)
        .disconnect()
        .catch(() => undefined);
      this.d.drivers.delete(printer.id);
      this.d.printers.splice(this.d.printers.indexOf(printer), 1);
      store.removePrinter(printer.id);
      log.info({ printerId: printer.id, by: cmd.by }, 'printer removed');
      return ack(true);
    }
    if (cmd.type === 'confirm_clear') {
      const r = this.d.coordinator
        ? await this.d.coordinator.confirm(printer.id, cmd.by)
        : { ok: false, message: 'No arm clear is waiting for confirmation.' };
      return ack(r.ok, r.message);
    }
    if (cmd.type !== 'plate_cleared') return ack(false, `Unknown command ${cmd.type}.`);
    if (!state.online) return ack(false, 'The printer is offline; check it before clearing.');
    if (BUSY_STATES.has(state.gcodeState ?? ''))
      return ack(false, 'The printer is still printing.');
    let plate = store.activePlate(printer.id);
    // A demo removed the parts while the arm was due to (or about to confirm): hand the
    // jobs to the demo first, stopping any arm cycle.
    if (
      plate &&
      ['cooling', 'clearing', 'awaiting_confirm'].includes(plate.status) &&
      this.d.coordinator
    ) {
      await this.d.coordinator.toManual(
        plate,
        plate.status === 'cooling' ? 'manual_removal_required' : 'arm_needs_demo',
        `Removed by ${cmd.by.replace(/^demo:/, '')}.`
      );
      plate = store.activePlate(printer.id);
    }
    if (plate?.status === 'needs_demo')
      for (const jobId of plate.jobIds)
        await portal
          .event(jobId, 'plate_cleared', { by: cmd.by })
          .catch((e: Error) =>
            log.warn({ jobId, printerId: printer.id, err: e.message }, 'plate_cleared event failed')
          );
    else if (plate) {
      // The farm never saw this print finish (e.g. the printer was reset). The parts'
      // fate is unknown, so record them as failed for a demo to follow up.
      for (const jobId of plate.jobIds)
        await portal
          .event(jobId, plate.status === 'dispatching' ? 'dispatch_failed' : 'print_failed', {
            reason: 'The plate was cleared before the farm saw the print finish.',
          })
          .catch(() => undefined);
    }
    if (plate)
      store.updatePlate(plate.id, {
        status: plate.status === 'needs_demo' ? 'finished' : 'failed',
      });
    store.setPlateClear(printer.id, true, cmd.by, this.#now()); // invariant 3: demo provenance
    log.info({ printerId: printer.id, by: cmd.by }, 'plate cleared');
    this.d.coordinator?.observe(printer, 'empty', state); // advisory: does the camera agree?
    return ack(true);
  }

  async #addPrinter(
    id: string,
    payload: unknown,
    by: string
  ): Promise<{ ok: boolean; message?: string }> {
    if (!this.d.makeDriver) return { ok: false, message: 'This farm cannot add printers.' };
    if (!/^[a-z0-9-]{1,40}$/.test(id)) return { ok: false, message: 'Bad printer id.' };
    const parsed = newPrinterSchema.safeParse(payload);
    if (!parsed.success)
      return { ok: false, message: parsed.error.issues[0]?.message ?? 'Bad printer details.' };
    const added: AddedPrinter = {
      id,
      ...parsed.data,
      addedBy: by,
      addedAt: this.#now().toISOString(),
    };
    const driver = this.d.makeDriver(added);
    this.d.store.addPrinter(added); // starts NOT clear (invariant 3)
    this.d.drivers.set(id, driver);
    this.d.printers.push({
      id,
      name: added.name,
      armEnabled: added.armEnabled,
      useAms: added.useAms,
      removable: true,
    });
    // Never log the access code.
    this.d.log.info({ printerId: id, by, driver: added.driver }, 'printer added');
    driver
      .connect()
      .catch((e: Error) =>
        this.d.log.warn({ printerId: id, err: e.message }, 'new printer did not connect yet')
      );
    return {
      ok: true,
      message: 'Added. It shows "Plate not clear" until a demo checks the plate.',
    };
  }

  // ---------- follow printing plates ----------
  async #follow(p: PrinterInfo) {
    const { store, portal, log } = this.d;
    const plate = store.activePlate(p.id);
    if (!plate) return;
    const s = this.#driver(p.id).state();
    const all = async (event: Parameters<PortalClient['event']>[1], reason?: string) => {
      for (const jobId of plate.jobIds)
        await portal
          .event(jobId, event, reason ? { reason } : {})
          .catch((e: Error) =>
            log.warn({ jobId, printerId: p.id, event, err: e.message }, 'event failed')
          );
    };
    if (plate.status === 'dispatching') {
      if (s.gcodeState === 'PREPARE' || s.gcodeState === 'RUNNING') {
        await all('print_started');
        store.updatePlate(plate.id, { status: 'printing' });
        log.info({ printerId: p.id, plateId: plate.id }, 'print started');
      } else if (
        this.#now().getTime() - new Date(plate.startedAt ?? plate.createdAt).getTime() >
        this.d.startTimeoutMs
      ) {
        await all(
          'dispatch_failed',
          'The printer did not start the print in time. A demo will check it.'
        );
        store.updatePlate(plate.id, { status: 'failed', reason: 'start timeout' });
        log.error({ printerId: p.id, plateId: plate.id }, 'print did not start');
      }
    } else if (['cooling', 'clearing', 'awaiting_confirm'].includes(plate.status)) {
      if (this.d.coordinator) await this.d.coordinator.step(p, plate, s);
      else await this.#manual(plate, all);
    } else if (plate.status === 'printing') {
      if (s.gcodeState === 'FINISH') {
        await all('print_finished');
        if (this.d.coordinator?.armCanTake(p)) {
          store.updatePlate(plate.id, { status: 'cooling' });
          log.info(
            { printerId: p.id, plateId: plate.id },
            'print finished; the arm will clear it when cool'
          );
        } else {
          // No arm on this printer (or arm not ready): a demo removes the parts.
          await all('manual_removal_required');
          store.updatePlate(plate.id, { status: 'needs_demo' });
          this.d.coordinator?.observe(p, 'part', s, plate); // advisory: does the camera see the part?
          log.info({ printerId: p.id, plateId: plate.id }, 'print finished; waiting for a demo');
        }
      } else if (s.gcodeState === 'FAILED') {
        await all(
          'print_failed',
          `The print failed${s.errors.length ? ` (${s.errors.join(', ')})` : ''}. A demo will check it.`
        );
        store.updatePlate(plate.id, { status: 'failed', reason: s.errors.join(', ') || 'failed' });
        log.error({ printerId: p.id, plateId: plate.id, errors: s.errors }, 'print failed');
      }
    }
  }

  async #manual(
    plate: PlateRow,
    all: (e: 'manual_removal_required' | 'arm_needs_demo') => Promise<void>
  ) {
    await all(plate.status === 'cooling' ? 'manual_removal_required' : 'arm_needs_demo');
    this.d.store.updatePlate(plate.id, { status: 'needs_demo' });
  }

  // ---------- start new plates ----------
  #free(p: PrinterInfo) {
    const s = this.#driver(p.id).state();
    const f = this.d.store.flags(p.id);
    return (
      s.online &&
      READY_STATES.has(s.gcodeState ?? '') &&
      f.plateClear &&
      !f.paused &&
      !f.disabled &&
      !this.d.store.activePlate(p.id)
    );
  }

  /**
   * A plate that won't slice must not stop everything behind it (BUILD_SPEC 12.13).
   * A failed shared plate halves the next plate for that settings group, so a bad part
   * is found in a few slices while the others keep sharing plates. A job whose plate
   * fails with only that job on it is held back, longer each time; after
   * HELD_ALERT_AFTER failures demos are alerted. Jobs are never failed or changed here:
   * a slicer outage must not fail the whole queue.
   */
  #plateFailed(key: string, jobs: Queued[], error: string) {
    if (jobs.length > 1) {
      const limit = Math.max(1, Math.floor(jobs.length / 2));
      this.#groupLimit.set(key, limit);
      this.d.log.warn(
        { jobs: jobs.length, nextLimit: limit },
        'shared plate failed; trying a smaller plate'
      );
      return;
    }
    const j = jobs[0];
    if (!j) return;
    this.#groupLimit.delete(key); // found it: the others go back to full plates
    const now = this.#now().getTime();
    const h = this.held.get(j.id) ?? { number: j.number, failures: 0, until: 0, error };
    h.failures += 1;
    h.until = now + heldDelayMs(h.failures);
    h.error = error.slice(0, 300);
    this.held.set(j.id, h);
    this.d.log.warn(
      { jobId: j.id, failures: h.failures, retryInMs: h.until - now },
      'job held back: its plate would not slice'
    );
  }

  /** Jobs demos should look at: their plate failed to slice HELD_ALERT_AFTER times. */
  heldProblems() {
    return [...this.held.values()]
      .filter((h) => h.failures >= HELD_ALERT_AFTER)
      .map((h) => ({ number: h.number, failures: h.failures, error: h.error }));
  }

  async #dispatch(queued: Queued[]) {
    // Forget jobs that left the queue (cancelled, re-checked, printed).
    const ids = new Set(queued.map((j) => j.id));
    for (const id of this.held.keys()) if (!ids.has(id)) this.held.delete(id);
    const printer = this.d.printers.find((p) => this.#free(p));
    if (!printer) return;
    const taken = this.d.store.activeJobIds();
    const now = this.#now().getTime();
    const pending = queued.filter(
      (j) => !taken.has(j.id) && j.chosenCandidateId && (this.held.get(j.id)?.until ?? 0) <= now
    );
    if (!pending.length) return;
    const defaults = this.d.rules.studentSettings.defaults;
    const lead = pending[0]!;
    // A plate is one slice with one set of settings: group jobs with identical choices.
    const key = settingsKey(lead.printSettings, defaults);
    const group = pending
      .filter((j) => settingsKey(j.printSettings, defaults) === key)
      .slice(0, Math.min(this.d.maxJobsPerPlate ?? 40, this.#groupLimit.get(key) ?? Infinity));
    const settings = lead.printSettings ?? defaults;

    const meshes = new Map<string, Mesh>();
    const parts: PlatePart[] = [];
    for (const job of group) {
      try {
        const original = parseStl(await this.d.portal.download(job.id, 'model.stl'));
        const auto =
          job.chosenCandidateId === 'auto' && job.files.includes('oriented-auto.stl')
            ? parseStl(await this.d.portal.download(job.id, 'oriented-auto.stl'))
            : null;
        const mesh = orientedMesh(
          original,
          job.chosenCandidateId!,
          this.d.orient,
          auto,
          job.orientation ?? null
        );
        const size = boundingBox(mesh.positions).size;
        meshes.set(job.id, mesh);
        const attach = attachPoint(mesh, this.d.rules.tag.notchWidthMm);
        // Every copy is its own part with its own tag; they stay on one plate (12.15).
        for (let c = 0; c < job.copies; c++)
          parts.push({ jobId: job.id, teamId: job.teamId, size, attach });
      } catch (error) {
        this.d.log.error(
          { jobId: job.id, err: (error as Error).message },
          'could not prepare part for a plate'
        );
        this.#plateFailed(
          key,
          [job],
          `its model could not be prepared (${(error as Error).message})`
        );
      }
    }
    let layout = planWholeJobs(parts, this.d.rules);
    if (!layout.placements.length) {
      const left = group.filter((j) => meshes.has(j.id));
      if (left.length) this.#plateFailed(key, left, 'it did not fit on a plate');
      return;
    }
    const plateId = `plate-${this.#now()
      .toISOString()
      .replace(/[-:.TZ]/g, '')
      .slice(0, 14)}-${randomUUID().slice(0, 4)}`;
    const dir = path.join(this.d.runtimeDir, 'plates', plateId);
    await mkdir(dir, { recursive: true });

    const slice = async () => {
      const stl = path.join(dir, `${plateId}.stl`);
      await writeFile(stl, buildPlateStl(layout, meshes, this.d.rules));
      const overrides = orcaOverrides(settings);
      const result = await this.d.slicer.slice(stl, {
        autoOrient: false,
        placement: 'keep',
        overrides,
        workDir: dir,
        logFile: path.join(dir, 'slice.log'),
      });
      if (!result.ok || !result.bytes) throw new Error(result.error ?? 'slicing failed');
      const plate = await readGcode3mf(result.bytes);
      const missed = unappliedSettings(overrides, plate.settings);
      if (missed.length) throw new Error(`the slicer did not apply ${missed.join(', ')}`);
      const file = path.join(dir, `${plateId}.gcode.3mf`);
      await writeFile(file, result.bytes);
      return { file, minutes: Math.round(plate.printSeconds / 60) };
    };

    let sliced: { file: string; minutes: number };
    try {
      sliced = await slice(); // before claiming: a slicing problem leaves the jobs queued
    } catch (error) {
      this.d.log.error(
        { printerId: printer.id, err: (error as Error).message },
        'could not slice plate'
      );
      const onPlate = new Set(layout.placements.map((p) => p.jobId));
      const jobs = group.filter((j) => onPlate.has(j.id));
      this.#plateFailed(key, jobs, (error as Error).message);
      return;
    }

    // Claim the jobs (once each, however many copies). One may have been cancelled
    // meanwhile: drop it and re-slice.
    const plateJobs = [...new Set(layout.placements.map((p) => p.jobId))];
    const claimed: string[] = [];
    for (const jobId of plateJobs)
      await this.d.portal
        .event(jobId, 'dispatch_started', { printerId: printer.id, plateId })
        .then(() => claimed.push(jobId))
        .catch((e: Error) =>
          this.d.log.warn({ jobId, err: e.message }, 'job could not be claimed')
        );
    if (!claimed.length) return;
    for (const id of claimed) this.held.delete(id);
    this.#groupLimit.delete(key);
    if (claimed.length !== plateJobs.length) {
      layout = {
        ...layout,
        placements: layout.placements.filter((p) => claimed.includes(p.jobId)),
      };
      try {
        sliced = await slice();
      } catch (error) {
        for (const jobId of claimed)
          await this.d.portal
            .event(jobId, 'dispatch_failed', {
              reason: "The farm couldn't prepare the shared plate. A demo will requeue it.",
            })
            .catch(() => undefined);
        return;
      }
    }

    // Invariant 2: the plate stops being clear BEFORE anything is uploaded.
    this.d.store.setPlateClear(printer.id, false, null, this.#now());
    const row: Omit<PlateRow, 'startedAt' | 'reason' | 'cycleId'> = {
      id: plateId,
      printerId: printer.id,
      status: 'dispatching',
      jobIds: claimed,
      layout: layout.placements.map((p) => ({
        jobId: p.jobId,
        teamId: p.teamId,
        x: p.x,
        y: p.y,
        size: p.size,
        tag: p.tag.tag,
        inFlexZone: p.inFlexZone,
      })),
      createdAt: this.#now().toISOString(),
    };
    this.d.store.createPlate(row);
    this.d.store.updatePlate(plateId, { startedAt: this.#now().toISOString() });
    try {
      const drv = this.#driver(printer.id);
      const remote = `${plateId}.gcode.3mf`;
      await drv.upload(sliced.file, remote);
      await drv.startPrint(remote, { jobName: plateId, useAms: printer.useAms });
      this.d.log.info(
        { printerId: printer.id, plateId, jobs: claimed.length, minutes: sliced.minutes },
        'plate sent'
      );
    } catch (error) {
      const reason = `Sending to the printer failed (${(error as Error).message.slice(0, 120)}). A demo will check it.`;
      for (const jobId of claimed)
        await this.d.portal.event(jobId, 'dispatch_failed', { reason }).catch(() => undefined);
      this.d.store.updatePlate(plateId, { status: 'failed', reason });
      this.d.log.error(
        { printerId: printer.id, plateId, err: (error as Error).message },
        'dispatch failed'
      );
    }
  }

  // ---------- status for the demo printers page ----------
  snapshot(): PrinterRecord[] {
    return this.d.printers.map((p) => {
      const s = this.#driver(p.id).state();
      const f = this.d.store.flags(p.id);
      return {
        id: p.id,
        name: p.name,
        online: s.online,
        gcodeState: s.gcodeState,
        progressPct: s.progressPct,
        remainingMin: s.remainingMin,
        bedTempC: s.bedTempC,
        nozzleTempC: s.nozzleTempC,
        errors: s.errors,
        currentPlateId: this.d.store.activePlate(p.id)?.id ?? null,
        awaitingConfirm: this.d.store.activePlate(p.id)?.status === 'awaiting_confirm',
        plateClear: f.plateClear,
        plateClearSetBy: f.setBy,
        plateClearSetAt: f.setAt,
        paused: f.paused,
        disabled: f.disabled,
        removable: p.removable ?? false,
        armEnabled: p.armEnabled,
      };
    });
  }

  async #report() {
    await this.d.portal
      .status({
        printers: this.snapshot(),
        arm: this.d.coordinator?.status() ?? null,
        heldJobs: this.heldProblems(),
      })
      .catch((e: Error) => this.d.log.warn({ err: e.message }, 'status post failed'));
  }
}
