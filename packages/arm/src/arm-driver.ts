// Moves the arm: Cartesian straight lines split into small steps with IK seeded from
// the previous step, speed limited by pacing each step, an abort check before every
// step, and stop-on-trouble: a servo error flag (overload, overheating, voltage...),
// a temperature over the limit, or a joint that doesn't reach its target in time all
// throw before the next step. Kinematics and the bus are injected, so this runs in
// tests without hardware. Positions given to moveTo are in the PLATE frame of the
// active printer.
import type { ServoConfig } from './config.ts';
import type { JointMap } from './joint-map.ts';
import { apply, identity, invertRigid, type Mat4, type Vec3 } from './kinematics.ts';
import type { ServoHealth } from './servo-bus.ts';

export interface Bus {
  moveCounts(ids: number[], counts: number[], speed: number, acc: number): Promise<void>;
  readPositions(ids: number[]): Promise<number[]>;
  health(id: number): Promise<ServoHealth>;
}

export interface Kinematics {
  ik(pArmMm: Vec3, seed: number[]): { q: number[]; ok: boolean };
  fk(q: number[]): Vec3;
}

export class MotionError extends Error {
  constructor(
    readonly code: 'aborted' | 'ik' | 'stall' | 'hot',
    message: string
  ) {
    super(message);
    this.name = 'MotionError';
  }
}

export class ArmDriver {
  q: number[] | null = null; // last commanded (or read) joint angles
  plateToArm: Mat4 = identity();
  #lastHealth = -Infinity;

  constructor(
    readonly bus: Bus,
    readonly map: JointMap,
    readonly kin: Kinematics,
    readonly cfg: ServoConfig,
    readonly park: number[],
    readonly now: () => number = () => Date.now() / 1000,
    readonly wait: (s: number) => Promise<void> = (s) => new Promise((r) => setTimeout(r, s * 1000))
  ) {}

  usePrinter(plateToArm: Mat4) {
    this.plateToArm = plateToArm;
  }

  async sync() {
    this.q = this.map.toRadians(await this.bus.readPositions(this.map.ids));
    return this.q;
  }

  async whereInPlate(): Promise<Vec3> {
    const q = this.q ?? (await this.sync());
    return apply(invertRigid(this.plateToArm), this.kin.fk(q));
  }

  /** Straight line in the plate frame. Throws MotionError('aborted') when asked to stop. */
  async moveTo(target: Vec3, speedMmS: number, shouldAbort: () => boolean = () => false) {
    const start = await this.whereInPlate();
    const d = target.map((v, i) => v - start[i]!) as Vec3;
    const dist = Math.hypot(...d);
    const n = Math.max(1, Math.ceil(dist / this.cfg.stepMm));
    const stepTime = dist / n / speedMmS;
    for (let k = 1; k <= n; k++) {
      if (shouldAbort()) throw new MotionError('aborted', 'Motion aborted.');
      const p = start.map((v, i) => v + (d[i]! * k) / n) as Vec3;
      const { q, ok } = this.kin.ik(apply(this.plateToArm, p), this.q!);
      if (!ok)
        throw new MotionError(
          'ik',
          `No arm pose reaches (${p.map((v) => v.toFixed(1)).join(', ')}) mm.`
        );
      await this.goJoints(q, stepTime, this.cfg.stepTimeoutSeconds);
    }
  }

  /** Lift straight up to liftToZ (plate frame), then a slow joint move to q. */
  async goPose(q: number[], liftToZ: number, shouldAbort: () => boolean = () => false) {
    const p = await this.whereInPlate();
    if (p[2] < liftToZ)
      await this.moveTo([p[0], p[1], liftToZ], this.cfg.liftSpeedMmS, shouldAbort);
    if (shouldAbort()) throw new MotionError('aborted', 'Motion aborted.');
    await this.goJoints(q, 0, this.cfg.poseTimeoutSeconds, this.cfg.poseSpeedRaw);
  }

  goPark(liftToZ: number) {
    return this.goPose(this.park, liftToZ);
  }

  async goJoints(q: number[], minTimeS = 0, timeoutS = 5, speedRaw = this.cfg.stepSpeedRaw) {
    const target = this.map.toCounts(q); // throws JointLimitError before anything is sent
    const ids = this.map.ids;
    await this.bus.moveCounts(ids, target, speedRaw, this.cfg.accRaw);
    const t0 = this.now();
    for (;;) {
      await this.checkHealth(false);
      const pos = await this.bus.readPositions(ids);
      const done = pos.every((c, k) => Math.abs(c - target[k]!) <= this.cfg.toleranceCounts);
      const elapsed = this.now() - t0;
      if (done && elapsed >= minTimeS) break;
      if (elapsed > timeoutS) {
        let worst = 0;
        pos.forEach((c, k) => {
          if (Math.abs(c - target[k]!) > Math.abs(pos[worst]! - target[worst]!)) worst = k;
        });
        throw new MotionError(
          'stall',
          `Joint ${this.map.joints[worst]!.name} did not reach its target (at ${pos[worst]}, wanted ${target[worst]}).`
        );
      }
      await this.wait(this.cfg.pollMs / 1000);
    }
    this.q = q;
  }

  /** Temperature of every servo, at most every healthEverySeconds (error flags are
   *  checked on every reply by ServoBus anyway). */
  async checkHealth(force: boolean) {
    const now = this.now();
    if (!force && now - this.#lastHealth < this.cfg.healthEverySeconds) return;
    this.#lastHealth = now;
    for (const id of this.map.ids) {
      const h = await this.bus.health(id);
      if (h.temperatureC > this.cfg.maxTempC)
        throw new MotionError(
          'hot',
          `Servo ${id} is at ${h.temperatureC} C (limit ${this.cfg.maxTempC}).`
        );
    }
  }
}

/** Runs validated push strokes. Travel and descent at moveSpeed, the push itself
 *  (waypoint 2 -> 3) at the slow pushSpeed. Returns false when aborted. */
export async function runStrokes(
  strokes: { waypoints: Vec3[] }[],
  speeds: { moveSpeedMmS: number; pushSpeedMmS: number },
  moveTo: (p: Vec3, speed: number, shouldAbort: () => boolean) => Promise<void>,
  shouldAbort: () => boolean
): Promise<boolean> {
  try {
    for (const s of strokes)
      for (const [i, p] of s.waypoints.entries()) {
        if (shouldAbort()) return false;
        await moveTo(p, i === 2 ? speeds.pushSpeedMmS : speeds.moveSpeedMmS, shouldAbort);
      }
    return true;
  } catch (err) {
    if (err instanceof MotionError && err.code === 'aborted') return false;
    throw err;
  }
}
