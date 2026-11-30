// The arm's main loop. step() reconnects if needed, says hello, sends heartbeats and
// handles queued farm messages one at a time. Messages arrive through receive(); an
// abort takes effect immediately, even in the middle of a cycle. Motion only ever
// happens inside a cycle_request, only in active mode, and only for a printer with
// a plate calibration.
import type { Detection, FarmToArm } from '@print-farm/shared';
import type { ArmConfig } from './config.ts';
import { CycleRunner } from './cycle.ts';
import { armMessage, type Link } from './link.ts';
import { planStrokes, validateStrokes, type Stroke } from './planner.ts';
import type { Vec3 } from './kinematics.ts';

export const VERSION = '0.2.0';

export interface Hardware {
  look(printerId: string): Promise<{ parts: Detection[]; framePath: string }>;
  isClear(parts: Detection[]): boolean;
  /** null when motion isn't set up (watch only). */
  push:
    ((printerId: string, strokes: Stroke[], shouldAbort: () => boolean) => Promise<boolean>) | null;
  reachable(printerId: string, p: Vec3): boolean;
  /** Lift clear and park; after every cycle and every photo when motion is on. */
  retract: ((printerId: string) => Promise<void>) | null;
  /** Plate surface height in the plate frame: 0 once calibrated, NaN otherwise. */
  plateZ(printerId: string): number;
  calibratedPrinters: string[];
}

type CycleRequest = Extract<FarmToArm, { type: 'cycle_request' }>;
type ObserveRequest = Extract<FarmToArm, { type: 'observe_request' }>;

export class Controller {
  mode: 'advisory' | 'active' | null = null;
  #hello = false;
  #lastBeat = -Infinity;
  #lastConnect = -Infinity;
  #queue: FarmToArm[] = [];
  #busy = false;
  #cycleId: string | null = null;
  #abortFor: string | null = null;
  #runner: CycleRunner | null = null;
  #fault = false;

  constructor(
    readonly cfg: Pick<ArmConfig, 'farm' | 'push' | 'workspace' | 'maxAttempts'>,
    readonly link: Link,
    readonly hw: Hardware,
    readonly now: () => number = () => Date.now() / 1000
  ) {}

  receive(msg: FarmToArm) {
    if (msg.type === 'abort') {
      if (msg.cycleId === this.#cycleId) this.#abortFor = msg.cycleId;
      return;
    }
    if (msg.type === 'ping') return; // heartbeats already show liveness
    this.#queue.push(msg);
  }

  get state() {
    if (this.#fault) return 'FAULT' as const;
    return this.#runner?.state ?? ('IDLE' as const);
  }

  /** Sends a heartbeat if one is due (safe to call while a cycle runs). */
  heartbeat(force = false) {
    if (!this.link.connected) return;
    const now = this.now();
    if (!force && now - this.#lastBeat < this.cfg.farm.heartbeatSeconds) return;
    this.#lastBeat = now;
    this.link.send(
      armMessage('heartbeat', {
        state: this.state,
        ...(this.#cycleId ? { cycleId: this.#cycleId } : {}),
      })
    );
  }

  capabilities() {
    return this.hw.push ? ['observe', 'push'] : ['observe'];
  }

  async step() {
    if (!this.link.connected) {
      this.#hello = false;
      this.mode = null;
      const now = this.now();
      if (now - this.#lastConnect >= this.cfg.farm.reconnectSeconds) {
        this.#lastConnect = now;
        await this.link.connect();
      }
      return;
    }
    if (!this.#hello) {
      this.link.send(
        armMessage('hello', {
          version: VERSION,
          calibratedPrinters: this.hw.calibratedPrinters,
          capabilities: this.capabilities(),
        })
      );
      this.#hello = true;
    }
    this.heartbeat();
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (this.#queue.length) {
        const msg = this.#queue.shift()!;
        if (msg.type === 'hello_ack') this.mode = msg.mode;
        else if (msg.type === 'observe_request') await this.#observe(msg);
        else if (msg.type === 'cycle_request') await this.#cycle(msg);
      }
    } finally {
      this.#busy = false;
    }
  }

  async #retract(printerId: string) {
    if (!this.hw.retract) return;
    try {
      await this.hw.retract(printerId);
    } catch (err) {
      this.#fault = true;
      this.link.send(
        armMessage('fault', { code: 'RETRACT', message: (err as Error).message.slice(0, 500) })
      );
      this.heartbeat(true);
    }
  }

  async #observe(m: ObserveRequest) {
    try {
      const seen = await this.hw.look(m.printerId);
      this.link.send(
        armMessage('observe_result', {
          requestId: m.requestId,
          parts: seen.parts,
          clear: this.hw.isClear(seen.parts),
          framePath: seen.framePath,
        })
      );
    } catch (err) {
      this.link.send(
        armMessage('fault', { code: 'CAMERA', message: (err as Error).message.slice(0, 500) })
      );
    }
    await this.#retract(m.printerId); // with motion, look() went to the photo pose
  }

  async #cycle(m: CycleRequest) {
    const refuse =
      this.mode !== 'active'
        ? 'Arm is in advisory mode: it only watches.'
        : !this.hw.push
          ? 'Arm motion is not set up.'
          : this.#fault
            ? 'Arm is in FAULT: a person must check it and restart the arm program.'
            : !this.hw.calibratedPrinters.includes(m.printerId)
              ? `Printer ${m.printerId} has no plate calibration.`
              : '';
    if (refuse) {
      this.link.send(
        armMessage('cycle_result', {
          cycleId: m.cycleId,
          result: 'needs_demo',
          attempts: 0,
          reason: refuse,
          photoPath: '',
        })
      );
      return;
    }
    const push = this.hw.push!;
    const plateZ = this.hw.plateZ(m.printerId);
    const floorZ = plateZ + 0.5;
    this.#cycleId = m.cycleId;
    this.#abortFor = null;
    const shouldAbort = () => this.#abortFor === m.cycleId || !this.link.connected;
    this.#runner = new CycleRunner({
      look: () => this.hw.look(m.printerId),
      isClear: (p) => this.hw.isClear(p),
      plan: (parts) => planStrokes(parts, this.cfg.push, m.maxPartHeightMm, plateZ),
      validate: (s) =>
        validateStrokes(s, this.cfg.workspace, floorZ, (p) => this.hw.reachable(m.printerId, p)),
      push: (s, abort) => push(m.printerId, s, abort),
      report: (msg) => this.link.send(msg),
      shouldAbort,
    });
    this.heartbeat(true);
    const r = await this.#runner.run(m.cycleId, Math.min(m.maxAttempts, this.cfg.maxAttempts));
    this.#runner = null;
    // Whatever happened (cleared, gave up, aborted, link lost, fault): lift clear of the
    // plate and go back to park (BUILD_SPEC 10, invariant 6).
    await this.#retract(m.printerId);
    this.link.send(
      armMessage('cycle_result', {
        cycleId: m.cycleId,
        result: r.result,
        attempts: r.attempts,
        ...(r.reason ? { reason: r.reason } : {}),
        photoPath: r.photoPath,
      })
    );
    this.#cycleId = null;
    this.heartbeat(true);
  }
}
