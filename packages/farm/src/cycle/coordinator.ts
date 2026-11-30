// Cycle coordinator (BUILD_SPEC 6.6). Hands finished plates to the arm.
//  - Active mode: after FINISH, wait until the bed is cool, send cycle_request, and
//    act on cycle_result. "cleared" needs a demo's confirmation while
//    requireDemoConfirm is on; anything else goes to a demo ("Remove part").
//  - Advisory mode (Phase 2): only look. At FINISH ask "is there a part?", after a
//    demo's Plate cleared ask "is it empty?", and keep the agreement rate.
// Invariant 5: never sends a request while the printer is PREPARE/RUNNING/PAUSE.
import { farmMessage, type ArmToFarm, type Footprint, type Logger } from '@print-farm/shared';
import type { ArmBridge } from '../arm-bridge/bridge.ts';
import type { PortalClient } from '../portal-client/client.ts';
import { BUSY_STATES, type PrinterState } from '../printers/driver.ts';
import type { FarmStore, PlateRow } from '../dispatch/store.ts';

export interface CoordinatorDeps {
  bridge: ArmBridge;
  store: FarmStore;
  portal: PortalClient;
  log: Logger;
  coolBedC: number;
  maxAttempts: number;
  requireDemoConfirm: boolean;
  maxPartHeightMm: number;
  now?: () => Date;
}

interface LayoutItem {
  x: number;
  y: number;
  size: [number, number, number];
  tag: { x: number; y: number; w: number; h: number };
}

/** Expected footprints for the camera: each part's envelope plus its tag (plate mm). */
export function expectedFootprints(plate: PlateRow): Footprint[] {
  return (plate.layout as LayoutItem[]).map((p) => {
    const x0 = Math.min(p.x, p.tag.x);
    const x1 = Math.max(p.x + p.size[0], p.tag.x + p.tag.w);
    return { xMm: x0, yMm: p.tag.y, wMm: x1 - x0, hMm: p.y + p.size[1] - p.tag.y, angleDeg: 0 };
  });
}

export class CycleCoordinator {
  readonly d: CoordinatorDeps;
  readonly #observations = new Map<string, { printerId: string; expect: 'part' | 'empty' }>();
  readonly #photos = new Map<string, string>(); // cycleId → photo path from the arm
  constructor(deps: CoordinatorDeps) {
    this.d = deps;
    deps.bridge.on('message', (m) => void this.#onMessage(m));
  }
  #now() {
    return this.d.now ? this.d.now() : new Date();
  }

  /** Should this finished plate go to the arm (active mode, healthy, calibrated)? */
  armCanTake(printer: { id: string; armEnabled: boolean }) {
    const b = this.d.bridge;
    return printer.armEnabled && b.mode === 'active' && b.healthy() && b.isCalibrated(printer.id);
  }

  /** Advisory look at a plate (Phase 2). */
  observe(
    printer: { id: string; armEnabled: boolean },
    expect: 'part' | 'empty',
    state: PrinterState,
    plate?: PlateRow
  ) {
    const b = this.d.bridge;
    if (!printer.armEnabled || b.mode !== 'advisory' || !b.healthy() || !b.isCalibrated(printer.id))
      return;
    if (BUSY_STATES.has(state.gcodeState ?? '')) return; // invariant 5
    const requestId = crypto.randomUUID();
    this.#observations.set(requestId, { printerId: printer.id, expect });
    b.send(
      farmMessage(
        'observe_request',
        {
          requestId,
          printerId: printer.id,
          expect,
          ...(plate ? { expected: expectedFootprints(plate) } : {}),
        },
        this.#now()
      )
    );
  }

  /** Move a plate in cooling/clearing/awaiting_confirm along. */
  async step(printer: { id: string }, plate: PlateRow, state: PrinterState) {
    const { store, bridge, log } = this.d;
    if (plate.status === 'cooling') {
      if (BUSY_STATES.has(state.gcodeState ?? '')) return; // invariant 5
      if (!bridge.healthy())
        return this.toManual(plate, 'manual_removal_required', 'The arm is offline.');
      if (state.bedTempC === null || state.bedTempC > this.d.coolBedC) return;
      const cycleId = `cycle-${crypto.randomUUID().slice(0, 8)}`;
      const sent = bridge.send(
        farmMessage(
          'cycle_request',
          {
            cycleId,
            printerId: printer.id,
            expected: expectedFootprints(plate),
            maxPartHeightMm: Math.max(...(plate.layout as LayoutItem[]).map((p) => p.size[2]), 1),
            maxAttempts: this.d.maxAttempts,
            flex: true,
          },
          this.#now()
        )
      );
      if (!sent) return this.toManual(plate, 'manual_removal_required', 'The arm is offline.');
      await this.#all(plate, 'arm_cycle_started', { by: 'farm' });
      store.updatePlate(plate.id, { status: 'clearing', cycleId });
      log.info({ printerId: printer.id, plateId: plate.id, cycleId }, 'arm cycle requested');
    } else if (plate.status === 'clearing' && !bridge.healthy()) {
      // Health lost mid-cycle: no new motion; a demo takes over.
      if (plate.cycleId)
        bridge.send(
          farmMessage(
            'abort',
            { cycleId: plate.cycleId, reason: 'Arm heartbeat lost.' },
            this.#now()
          )
        );
      await this.toManual(plate, 'arm_needs_demo', 'The arm stopped responding.');
    }
  }

  /** A demo confirmed the camera's "clear" (requireDemoConfirm). */
  async confirm(printerId: string, by: string): Promise<{ ok: boolean; message?: string }> {
    const plate = this.d.store.activePlate(printerId);
    if (plate?.status !== 'awaiting_confirm' || !plate.cycleId)
      return { ok: false, message: 'No arm clear is waiting for confirmation.' };
    await this.#cleared(plate, plate.cycleId, by);
    return { ok: true };
  }

  async toManual(
    plate: PlateRow,
    event: 'manual_removal_required' | 'arm_needs_demo',
    reason: string
  ) {
    await this.#all(plate, event, { reason });
    this.d.store.updatePlate(plate.id, { status: 'needs_demo', reason });
    this.d.log.warn(
      { printerId: plate.printerId, plateId: plate.id, reason },
      'plate handed to a demo'
    );
  }

  async #onMessage(msg: ArmToFarm) {
    const { store, log } = this.d;
    if (msg.type === 'cycle_result') {
      const plate = store.plateByCycle(msg.cycleId);
      if (!plate || (plate.status !== 'clearing' && plate.status !== 'awaiting_confirm')) return;
      this.#photos.set(msg.cycleId, msg.photoPath);
      if (msg.result === 'cleared') {
        if (this.d.requireDemoConfirm) {
          store.updatePlate(plate.id, { status: 'awaiting_confirm' });
          log.info(
            { printerId: plate.printerId, cycleId: msg.cycleId },
            'arm reports clear; waiting for a demo to confirm'
          );
        } else await this.#cleared(plate, msg.cycleId, null);
      } else
        await this.toManual(
          plate,
          'arm_needs_demo',
          msg.reason ?? `The arm could not clear the plate (${msg.result}).`
        );
    } else if (msg.type === 'observe_result') {
      const asked = this.#observations.get(msg.requestId);
      if (!asked) return;
      this.#observations.delete(msg.requestId);
      // Demo/printer truth: "part" right after FINISH, "empty" right after Plate cleared.
      store.recordObservation(asked.printerId, asked.expect, msg.clear, this.#now());
      log.info(
        { printerId: asked.printerId, expect: asked.expect, cameraClear: msg.clear },
        'camera observation'
      );
    } else if (msg.type === 'fault') {
      log.error({ code: msg.code }, `arm fault: ${msg.message}`);
    }
  }

  async #cleared(plate: PlateRow, cycleId: string, confirmedBy: string | null) {
    // Invariant 3(b): true only from an arm "cleared" (confirmed by a demo while required).
    this.d.store.setPlateClear(plate.printerId, true, `arm:${cycleId}`, this.#now());
    await this.#all(plate, 'arm_cleared', {
      by: `arm:${cycleId}`,
      ...(confirmedBy ? { reason: `Confirmed by ${confirmedBy.replace(/^demo:/, '')}` } : {}),
    });
    this.d.store.updatePlate(plate.id, { status: 'finished' });
    this.d.log.info(
      { printerId: plate.printerId, cycleId, confirmedBy },
      'plate cleared by the arm'
    );
  }

  async #all(
    plate: PlateRow,
    event: Parameters<PortalClient['event']>[1],
    extra: { reason?: string; by?: string }
  ) {
    for (const jobId of plate.jobIds)
      await this.d.portal
        .event(jobId, event, extra)
        .catch((e: Error) => this.d.log.warn({ jobId, event, err: e.message }, 'event failed'));
  }

  status() {
    const s = this.d.bridge.status();
    return {
      online: s.healthy,
      state: s.state,
      mode: this.d.bridge.mode,
      agreementRate: this.d.store.agreementRate(),
    };
  }
}
