// Look–push–look state machine (BUILD_SPEC 6.8 CycleRunner). Hardware arrives as
// functions so the logic runs and is tested without an arm.
import type { ArmToFarm, Detection } from '@print-farm/shared';
import { MotionError } from './arm-driver.ts';
import { UnsafePlanError, type Stroke } from './planner.ts';
import { armMessage } from './link.ts';
import { JointLimitError } from './joint-map.ts';

export interface CycleHandles {
  look(): Promise<{ parts: Detection[]; framePath: string }>;
  isClear(parts: Detection[]): boolean;
  plan(parts: Detection[]): Stroke[];
  validate(strokes: Stroke[]): void; // throws UnsafePlanError before any motion
  push(strokes: Stroke[], shouldAbort: () => boolean): Promise<boolean>; // false = aborted
  report(msg: ArmToFarm): void;
  shouldAbort(): boolean;
}

export type CycleState = 'IDLE' | 'DETECTING' | 'PUSHING' | 'VERIFYING';
export interface CycleOutcome {
  result: 'cleared' | 'needs_demo' | 'aborted' | 'fault';
  attempts: number;
  reason: string;
  photoPath: string;
}

export class CycleRunner {
  state: CycleState = 'IDLE';
  constructor(readonly h: CycleHandles) {}

  async run(cycleId: string, maxAttempts: number): Promise<CycleOutcome> {
    const h = this.h;
    const out: CycleOutcome = { result: 'needs_demo', attempts: 0, reason: '', photoPath: '' };
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (h.shouldAbort()) return this.#aborted(attempt - 1);
        this.state = 'DETECTING';
        const seen = await h.look();
        h.report(
          armMessage('detection', {
            cycleId,
            attempt,
            parts: seen.parts,
            framePath: seen.framePath,
          })
        );
        out.photoPath = seen.framePath;
        if (h.isClear(seen.parts)) {
          this.state = 'IDLE';
          return { ...out, result: 'cleared', attempts: attempt - 1 };
        }
        const strokes = h.plan(seen.parts);
        h.validate(strokes); // throws before any motion if unsafe
        this.state = 'PUSHING';
        if (!(await h.push(strokes, () => h.shouldAbort()))) return this.#aborted(attempt);
        this.state = 'VERIFYING';
      }
      // Final look after the last push.
      const seen = await h.look();
      out.photoPath = seen.framePath;
      out.attempts = maxAttempts;
      if (h.isClear(seen.parts)) out.result = 'cleared';
      else out.reason = `Part still on the plate after ${maxAttempts} tries.`;
    } catch (err) {
      const e = err as Error;
      out.reason = e.message.slice(0, 500);
      // An unsafe plan or an unreachable step means a person should clear it; anything
      // else (servo fault, stall, camera) is a fault.
      const handOver =
        e instanceof UnsafePlanError ||
        e instanceof JointLimitError ||
        (e instanceof MotionError && e.code === 'ik');
      out.result = handOver ? 'needs_demo' : 'fault';
    }
    this.state = 'IDLE';
    return out;
  }

  #aborted(attempts: number): CycleOutcome {
    this.state = 'IDLE';
    return { result: 'aborted', attempts, reason: 'Aborted by the farm.', photoPath: '' };
  }
}
