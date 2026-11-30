// ArmDriver + JointMap + ServoBus against the simulated bus with a toy kinematic
// model (joint 1..3 angles in rad = x, y, z in m), plus the real-URDF kinematics.
import { describe, expect, it } from 'vitest';
import { ArmDriver, MotionError, runStrokes } from '../src/arm-driver.ts';
import { JointLimitError, JointMap } from '../src/joint-map.ts';
import {
  ArmModel,
  apply,
  fitPlateFrame,
  parseUrdf,
  type Mat4,
  type Vec3,
} from '../src/kinematics.ts';
import { planStrokes } from '../src/planner.ts';
import { ServoBus } from '../src/servo-bus.ts';
import { FakeServos } from './fake-servos.ts';
import { CFG, part, testJoints, URDF } from './helpers.ts';

function rig() {
  const fake = new FakeServos();
  const map = new JointMap(testJoints(), 4096);
  let t = 0;
  const driver = new ArmDriver(
    new ServoBus(fake),
    map,
    {
      ik: (p) => ({ q: [p[0] / 1000, p[1] / 1000, p[2] / 1000, 0, 0, 0, 0], ok: p[2] < 150 }),
      fk: (q) => [q[0]! * 1000, q[1]! * 1000, q[2]! * 1000],
    },
    CFG.servo,
    [0, 0, 0, 0, 0, 0, 0],
    () => t,
    async (s) => {
      t += s;
    }
  );
  // Arm-frame points of every sync write sent, via the toy FK.
  const commanded = () =>
    fake
      .syncWrites()
      .map((m) => [1, 2, 3].map((id) => (((m.get(id)! - 2048) * 2 * Math.PI) / 4096) * 1000));
  return { fake, map, driver, commanded, time: () => t };
}

describe('arm driver', () => {
  it('moves in a straight line, in small steps', async () => {
    const { driver, commanded } = rig();
    await driver.moveTo([20, 0, 40], 60);
    const pts = commanded();
    expect(pts).toHaveLength(Math.ceil(Math.hypot(20, 40) / CFG.servo.stepMm));
    const dir = [20, 0, 40].map((v) => v / Math.hypot(20, 40));
    for (const p of pts) {
      const along = p.reduce((s, v, i) => s + v * dir[i]!, 0);
      const off = Math.hypot(...p.map((v, i) => v - along * dir[i]!));
      expect(off).toBeLessThan(4); // within a couple of counts of the line
    }
    expect((await driver.whereInPlate()).map((v) => Math.round(v))).toEqual([20, 0, 40]);
  });

  it('limits speed by pacing the steps', async () => {
    const { driver, time } = rig();
    await driver.moveTo([0, 0, 30], 10); // 30 mm at 10 mm/s
    expect(time()).toBeGreaterThanOrEqual(3 - 1e-9);
  });

  it('applies the printer plate frame', async () => {
    const { driver, commanded } = rig();
    driver.usePrinter([
      [1, 0, 0, 100],
      [0, 1, 0, 0],
      [0, 0, 1, 20],
      [0, 0, 0, 1],
    ]);
    await driver.moveTo([5, 0, 0], 60);
    const last = commanded().at(-1)!;
    expect(Math.abs(last[0]! - 105)).toBeLessThan(1.6); // one servo count in the toy model
    expect(Math.abs(last[2]! - 20)).toBeLessThan(1.6);
  });

  it('stops before the next step when aborted', async () => {
    const { driver, commanded } = rig();
    let n = 0;
    await expect(driver.moveTo([0, 0, 40], 60, () => ++n > 3)).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(commanded()).toHaveLength(3);
  });

  it('never sends a joint outside its range', async () => {
    const { driver, fake } = rig();
    await expect(driver.goJoints([1.2, 0, 0, 0, 0, 0, 0])).rejects.toBeInstanceOf(JointLimitError);
    expect(fake.syncWrites()).toHaveLength(0);
  });

  it('stops on an unreachable step, a stuck joint, heat or an overload flag', async () => {
    let r = rig();
    await expect(r.driver.moveTo([0, 0, 200], 60)).rejects.toMatchObject({ code: 'ik' });
    r = rig();
    r.fake.stuck.add(2);
    await expect(r.driver.moveTo([0, 60, 0], 60)).rejects.toMatchObject({ code: 'stall' });
    r = rig();
    r.fake.setTemp(5, 70);
    await expect(r.driver.moveTo([0, 0, 10], 60)).rejects.toMatchObject({ code: 'hot' });
    r = rig();
    await r.driver.sync();
    r.fake.errorByte.set(3, 32);
    await expect(r.driver.moveTo([0, 0, 10], 60)).rejects.toThrow(/overload/);
  });

  it('lifts straight up before a joint move to a pose', async () => {
    const { driver, commanded } = rig();
    await driver.moveTo([10, 10, 5], 60);
    const before = commanded().length;
    await driver.goPose([0, 0, 0, 0, 0, 0, 0], 50);
    const pts = commanded();
    for (const p of pts.slice(before, -1)) {
      expect(Math.abs(p[0]! - 10)).toBeLessThan(1.6);
      expect(Math.abs(p[1]! - 10)).toBeLessThan(1.6);
    }
    expect(Math.abs(pts.at(-2)![2]! - 50)).toBeLessThan(1.6);
    expect(pts.at(-1)!.map((v) => Math.abs(Math.round(v)))).toEqual([0, 0, 0]);
  });

  it('runStrokes reports an abort as false and pushes slowly', async () => {
    const strokes = planStrokes([part(10, 10, 10, 10)], CFG.push, 20, 0);
    const speeds: number[] = [];
    expect(
      await runStrokes(
        strokes,
        CFG.push,
        async (_p, v) => void speeds.push(v),
        () => false
      )
    ).toBe(true);
    expect(speeds).toEqual([60, 60, 15, 60]);
    const { driver } = rig();
    let n = 0;
    expect(
      await runStrokes(
        strokes,
        CFG.push,
        (p, v, a) => driver.moveTo(p, v, a),
        () => ++n > 10
      )
    ).toBe(false);
    await expect(
      runStrokes(
        strokes,
        CFG.push,
        async () => {
          throw new MotionError('stall', 'stuck');
        },
        () => false
      )
    ).rejects.toThrow('stuck');
  });
});

describe('joint map', () => {
  it('round-trips and enforces ranges', () => {
    const map = new JointMap(testJoints(), 4096);
    const q = [0.3, -0.2, 0.1, 0, 0.5, -0.5, 0];
    map.toRadians(map.toCounts(q)).forEach((v, i) => expect(v).toBeCloseTo(q[i]!, 2));
    expect(map.withinLimits([1.2, 0, 0, 0, 0, 0, 0])).toBe(false);
    expect(() => map.toCounts(Array(7).fill(NaN))).toThrow(JointLimitError);
    const bad = testJoints();
    bad[1]!.id = 1;
    expect(() => new JointMap(bad, 4096)).toThrow('share');
  });

  it('accepts the committed example config', () => {
    expect(() => new JointMap(CFG.joints, CFG.servo.countsPerRev)).not.toThrow();
  });
});

describe('kinematics (AM-ARM200 URDF)', () => {
  const model = new ArmModel(
    parseUrdf(URDF),
    CFG.joints.map((j) => j.urdfJoint),
    CFG.tool
  );
  const wide = CFG.joints.map(() => [-3.1, 3.1] as [number, number]);

  it('follows the URDF chain to the gripper', () => {
    expect(model.chain.map((j) => j.name)).toEqual([
      'left_shoulder_pan',
      'left_shoulder_lift',
      'left_elbow_flex',
      'left_wrist_flex',
      'left_wrist_yaw_joint',
      'left_wrist_roll',
    ]);
    // Worked out by hand from the joint origins: the folded zero pose.
    const p = model.fk([0, 0, 0, 0, 0, 0, 0]);
    expect(p[0]).toBeCloseTo(-3.8, 0);
    expect(p[1]).toBeCloseTo(-217, 0);
    expect(p[2]).toBeCloseTo(163, 0);
  });

  it('reaches points in front of the arm with the gripper pointing down', () => {
    for (const t of [
      [0, -250, 50],
      [80, -280, 20],
      [-60, -200, 100],
    ] as Vec3[]) {
      const r = model.ik(
        t,
        wide.map(() => 0),
        wide
      );
      expect(r.ok).toBe(true);
      const T = model.fkPose(r.q);
      expect(Math.hypot(...model.fk(r.q).map((v, i) => v - t[i]!))).toBeLessThan(0.5);
      expect(T[2]![2]!).toBeLessThan(-0.99); // gripper axis straight down
    }
  });

  it('respects joint limits and reports what it cannot reach', () => {
    const r = model.ik(
      [0, -900, 0],
      wide.map(() => 0),
      wide
    ); // beyond 52 cm reach
    expect(r.ok).toBe(false);
    const tight = wide.map(() => [-0.1, 0.1] as [number, number]);
    const t = model.ik(
      [0, -250, 50],
      wide.map(() => 0),
      tight
    );
    expect(t.q.every((v) => (v >= -0.1 && v <= 0.1) || v === CFG.tool.gripperRad)).toBe(true);
  });

  it('fits a plate frame from three touches', () => {
    // Plate rotated 90 deg about z and raised 30 mm, origin at (200, 50, 30).
    const T: Mat4 = fitPlateFrame([200, 50, 30], [200, 306, 30], [-56, 50, 30]);
    const near = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 9));
    near(apply(T, [0, 0, 0]), [200, 50, 30]);
    near(apply(T, [256, 0, 0]), [200, 306, 30]);
    near(apply(T, [0, 256, 0]), [-56, 50, 30]);
    near(apply(T, [0, 0, 10]), [200, 50, 40]); // z is up
  });
});
