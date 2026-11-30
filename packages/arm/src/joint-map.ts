// Joint angles (radians, URDF convention) <-> servo counts, with per-joint soft
// limits. Every conversion to counts is checked, so a bad IK solution can never
// reach the servos.
//   count = zeroCount + direction * q * countsPerRev / (2*pi)
// zeroCount, direction and the range were measured on the real arm (2026-11-28).
import type { JointConfig } from './config.ts';

export class JointLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JointLimitError';
  }
}

export class JointMap {
  readonly joints: JointConfig[];
  readonly countsPerRev: number;

  constructor(joints: JointConfig[], countsPerRev = 4096) {
    for (const j of joints)
      if (!(j.minCount < j.maxCount && j.minCount >= 0 && j.maxCount <= countsPerRev - 1))
        throw new Error(`Joint ${j.name}: need 0 <= minCount < maxCount <= ${countsPerRev - 1}.`);
    if (new Set(joints.map((j) => j.id)).size !== joints.length)
      throw new Error('Two joints share a servo id.');
    this.joints = joints;
    this.countsPerRev = countsPerRev;
  }

  get ids() {
    return this.joints.map((j) => j.id);
  }

  /** Counts for q, without the limit check (for reporting). */
  rawCounts(q: number[]) {
    return this.joints.map((j, k) =>
      Math.round(j.zeroCount + (j.direction * q[k]! * this.countsPerRev) / (2 * Math.PI))
    );
  }

  toCounts(q: number[]): number[] {
    if (q.length !== this.joints.length)
      throw new JointLimitError(`Expected ${this.joints.length} joint angles.`);
    const counts = this.rawCounts(q);
    this.joints.forEach((j, k) => {
      const c = counts[k]!;
      if (!(c >= j.minCount && c <= j.maxCount))
        throw new JointLimitError(
          `Joint ${j.name} would go to ${c} counts, outside ${j.minCount}..${j.maxCount}.`
        );
    });
    return counts;
  }

  toRadians(counts: number[]): number[] {
    return this.joints.map(
      (j, k) => ((counts[k]! - j.zeroCount) * j.direction * 2 * Math.PI) / this.countsPerRev
    );
  }

  /** Each joint's allowed angle range in radians, for the IK solver. */
  limitsRad(): [number, number][] {
    return this.joints.map((j) => {
      const a = ((j.minCount - j.zeroCount) * j.direction * 2 * Math.PI) / this.countsPerRev;
      const b = ((j.maxCount - j.zeroCount) * j.direction * 2 * Math.PI) / this.countsPerRev;
      return [Math.min(a, b), Math.max(a, b)];
    });
  }

  withinLimits(q: number[]) {
    try {
      this.toCounts(q);
      return true;
    } catch {
      return false;
    }
  }

  /** Names of the joints a pose breaks, e.g. for a taught pose. */
  outOfRange(counts: number[]): string[] {
    return this.joints
      .filter((j, k) => !(counts[k]! >= j.minCount && counts[k]! <= j.maxCount))
      .map((j) => {
        const c = counts[this.joints.indexOf(j)]!;
        return `${j.name} at ${c} (range ${j.minCount}-${j.maxCount})`;
      });
  }
}
