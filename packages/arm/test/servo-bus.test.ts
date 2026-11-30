// Feetech STS packets, checked byte by byte and against a simulated bus.
import { describe, expect, it } from 'vitest';
import { decodeWord, encodeWord, packet, ServoBus, ServoError } from '../src/servo-bus.ts';
import { FakeServos } from './fake-servos.ts';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    return e instanceof ServoError ? e.code : String(e);
  }
};

describe('servo bus', () => {
  it('builds packets exactly like the Feetech SDK', () => {
    expect(Array.from(packet(1, 1))).toEqual([255, 255, 1, 2, 1, 251]); // ping
    // READ id 1, addr 56, 2 bytes: LEN 4, CHK ~(1+4+2+56+2) = 190
    expect(Array.from(packet(1, 2, [56, 2]))).toEqual([255, 255, 1, 4, 2, 56, 2, 190]);
    expect(() => packet(1, 3, [40, 300])).toThrow(ServoError);
    expect(() => packet(255, 1)).toThrow(ServoError);
  });

  it('words are little endian with bit 15 as the sign', () => {
    expect(encodeWord(2048)).toEqual([0, 8]);
    expect(encodeWord(4095)).toEqual([255, 15]);
    expect(encodeWord(-10)).toEqual([10, 128]);
    expect(decodeWord(10, 128)).toBe(-10);
    expect(decodeWord(255, 15)).toBe(4095);
    expect(() => encodeWord(40000)).toThrow(ServoError);
  });

  it('pings and reads the model number', async () => {
    expect(await new ServoBus(new FakeServos([1, 2, 3], 777)).ping(3)).toBe(777);
  });

  it('sync-writes the 7-byte block at address 41 for every servo', async () => {
    const fake = new FakeServos([1, 2]);
    const bus = new ServoBus(fake);
    await bus.moveCounts([1, 2], [1000, 3000], 400, 20);
    const p = fake.sent.at(-1)!;
    // FF FF FE LEN 83 29 07 [id acc posL posH 0 0 spdL spdH] x2 CHK
    expect(p.slice(2, 7)).toEqual([254, 2 * 8 + 4, 131, 41, 7]);
    expect(p.slice(7, 15)).toEqual([1, 20, 232, 3, 0, 0, 144, 1]);
    expect(p.slice(15, 23)).toEqual([2, 20, 184, 11, 0, 0, 144, 1]);
    expect(await bus.readPositions([1, 2])).toEqual([1000, 3000]);
    await expect(bus.moveCounts([1], [2000], 0, 20)).rejects.toThrow('speed');
  });

  it('switches torque on every servo, each with a reply', async () => {
    const fake = new FakeServos([1, 2, 3]);
    const bus = new ServoBus(fake);
    await bus.setTorque([1, 2, 3], true);
    expect([1, 2, 3].map((id) => fake.reg(id, 40))).toEqual([1, 1, 1]);
    await bus.setTorque([1, 2, 3], false);
    expect([1, 2, 3].map((id) => fake.reg(id, 40))).toEqual([0, 0, 0]);
  });

  it('reads temperature and voltage', async () => {
    const fake = new FakeServos([1]);
    fake.setTemp(1, 48);
    expect(await new ServoBus(fake).health(1)).toMatchObject({ temperatureC: 48, voltage: 12.2 });
  });

  it('turns error flags into faults that name them', async () => {
    const fake = new FakeServos([1, 2]);
    fake.errorByte.set(2, 32 + 4);
    const bus = new ServoBus(fake);
    await expect(bus.readPositions([2])).rejects.toThrow(/overheating, overload/);
    expect(await code(bus.readPositions([2]))).toBe('fault');
  });

  it('times out on a missing servo and refuses a corrupt reply', async () => {
    const fake = new FakeServos([1, 2]);
    fake.silent.add(2);
    const bus = new ServoBus(fake, 5);
    expect(await code(bus.ping(2))).toBe('timeout');
    expect(await code(bus.ping(9))).toBe('timeout');
    fake.corruptNext = true;
    expect(await code(bus.readPositions([1]))).toBe('corrupt');
    expect(await bus.readPositions([1])).toEqual([2048]); // and recovers
  });
});
