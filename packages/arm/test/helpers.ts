import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FarmToArm, ArmToFarm, Detection } from '@print-farm/shared';
import { armConfigSchema, type ArmConfig, type JointConfig } from '../src/config.ts';
import type { Link } from '../src/link.ts';

export const ROOT = path.join(import.meta.dirname, '..', '..', '..');
/** The committed template, so tests never depend on a real arm's calibration. */
export const CFG: ArmConfig = armConfigSchema.parse(
  JSON.parse(readFileSync(path.join(ROOT, 'config', 'arm.example.json'), 'utf8'))
);
export const URDF = readFileSync(
  path.join(ROOT, 'packages', 'arm', 'urdf', 'am-arm200.urdf'),
  'utf8'
);

/** zero 2048, +-60 degrees, direction 1. */
export function testJoints(): JointConfig[] {
  return CFG.joints.map((j) => ({
    ...j,
    zeroCount: 2048,
    direction: 1,
    minCount: 1365,
    maxCount: 2731,
  }));
}

export const part = (x: number, y: number, w: number, h: number, area = w * h): Detection => ({
  xMm: x,
  yMm: y,
  wMm: w,
  hMm: h,
  angleDeg: 0,
  areaMm2: area,
});

export class FakeLink implements Link {
  connected = true;
  sent: ArmToFarm[] = [];
  connects = 0;
  async connect() {
    this.connects++;
    this.connected = true;
    return true;
  }
  send(msg: ArmToFarm) {
    if (this.connected) this.sent.push(JSON.parse(JSON.stringify(msg)));
  }
  ofType<T extends ArmToFarm['type']>(type: T) {
    return this.sent.filter((m): m is Extract<ArmToFarm, { type: T }> => m.type === type);
  }
}

export function farm<T extends FarmToArm['type']>(
  type: T,
  body: Omit<Extract<FarmToArm, { type: T }>, 'type' | 'id' | 'ts'>
): FarmToArm {
  return { type, id: crypto.randomUUID(), ts: new Date().toISOString(), ...body } as FarmToArm;
}
