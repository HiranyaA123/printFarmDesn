// Feetech STS bus servos (STS3215, STS3095) through a serial adapter. The AM-ARM200
// follower uses a Waveshare Bus Servo Adapter (A). Protocol facts come from Feetech's
// official SDK (github.com/ftservo/FTServo_Python: protocol_packet_handler.py,
// scservo_def.py, sms_sts.py, group_sync_write.py):
//   packet  FF FF ID LEN INSTR PARAMS... CHK, LEN = params + 2,
//           CHK = ~(ID + LEN + INSTR + params) & 0xFF
//   status  FF FF ID LEN ERROR DATA... CHK
//   2-byte values are little endian; positions use bit 15 as the sign bit.
//   SYNC_WRITE (0x83) to broadcast ID 0xFE: START LEN then [id data...] per servo.
// Checked on the real arm (servoCheck, 2026-11-28): all 7 answer at 1,000,000 baud.

export const BROADCAST = 254;
export const INST = { PING: 1, READ: 2, WRITE: 3, SYNC_WRITE: 131 } as const;
export const ADDR = {
  MODEL: 3, // 2 bytes, read-only
  ID: 5,
  TORQUE: 40,
  ACC: 41, // then goal position 42-43, goal time 44-45, goal speed 46-47
  GOAL_POS: 42,
  POS: 56, // 2 bytes
  VOLTAGE: 62, // 0.1 V (checked: 12 V supply reads 121-122)
  TEMP: 63, // degrees C (checked: 30-39 at room temperature)
  MOVING: 66,
} as const;
const ERROR_BITS: [number, string][] = [
  [1, 'input voltage'],
  [2, 'angle limit'],
  [4, 'overheating'],
  [8, 'over current'],
  [32, 'overload'],
];

export class ServoError extends Error {
  constructor(
    readonly code: 'timeout' | 'corrupt' | 'fault' | 'args',
    message: string
  ) {
    super(message);
    this.name = 'ServoError';
  }
}

/** A serial port as the bus sees it. NodeSerial is the real one; tests use FakeServos. */
export interface BytePort {
  write(data: Uint8Array): Promise<void>;
  /** Up to n bytes; fewer only when timeoutMs passes first. */
  read(n: number, timeoutMs: number): Promise<Uint8Array>;
  flushInput(): void;
  close(): Promise<void>;
}

export interface ServoHealth {
  id: number;
  voltage: number;
  temperatureC: number;
  moving: boolean;
}

const byte = (v: number) => {
  if (!Number.isInteger(v) || v < 0 || v > 255)
    throw new ServoError('args', `Packet bytes must be integers 0-255 (got ${v}).`);
  return v;
};

export function packet(id: number, instr: number, params: number[] = []): Uint8Array {
  if (!Number.isInteger(id) || id < 0 || id > 254)
    throw new ServoError('args', `Bad servo id ${id}.`);
  const len = params.length + 2;
  if (len + 4 > 250) throw new ServoError('args', `Packet too long (${len + 4} bytes).`);
  const body = [id, len, instr, ...params].map(byte);
  const chk = ~body.reduce((a, b) => a + b, 0) & 0xff;
  return Uint8Array.from([0xff, 0xff, ...body, chk]);
}

/** Little endian, bit 15 = sign (scs_toscs(v, 15)). */
export function encodeWord(v: number): [number, number] {
  if (!Number.isInteger(v) || Math.abs(v) > 32767)
    throw new ServoError('args', `Value ${v} does not fit in 15 bits.`);
  const w = v < 0 ? -v | 0x8000 : v;
  return [w & 0xff, w >> 8];
}

export function decodeWord(lo: number, hi: number): number {
  const w = lo | (hi << 8);
  return w & 0x8000 ? -(w & 0x7fff) : w;
}

export function describeError(err: number): string {
  const names = ERROR_BITS.filter(([bit]) => err & bit).map(([, n]) => n);
  return names.length ? names.join(', ') : `error 0x${err.toString(16).padStart(2, '0')}`;
}

export class ServoBus {
  readonly port: BytePort;
  readonly timeoutMs: number;
  // One transaction at a time: replies must line up with requests.
  #queue: Promise<unknown> = Promise.resolve();

  constructor(port: BytePort, timeoutMs = 50) {
    this.port = port;
    this.timeoutMs = timeoutMs;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async ping(id: number): Promise<number> {
    await this.#transact(id, INST.PING, []);
    const d = await this.readReg(id, ADDR.MODEL, 2);
    return d[0]! | (d[1]! << 8);
  }

  async readReg(id: number, addr: number, n: number): Promise<Uint8Array> {
    const data = await this.#transact(id, INST.READ, [addr, n]);
    if (data.length !== n)
      throw new ServoError('corrupt', `Servo ${id} returned ${data.length} bytes, expected ${n}.`);
    return data;
  }

  async writeReg(id: number, addr: number, bytes: number[]) {
    await this.#transact(id, INST.WRITE, [addr, ...bytes]);
  }

  /** One write per servo with a reply, so a missing servo is noticed. */
  async setTorque(ids: number[], on: boolean) {
    for (const id of ids) await this.writeReg(id, ADDR.TORQUE, [on ? 1 : 0]);
  }

  /** One SYNC_WRITE of the 7-byte block at ACC: acc, goal position, goal time 0, goal speed. */
  async moveCounts(ids: number[], counts: number[], speed: number, acc: number) {
    if (ids.length !== counts.length)
      throw new ServoError('args', 'ids and counts differ in length.');
    if (!Number.isInteger(speed) || speed <= 0)
      throw new ServoError('args', 'Servo speed must be above 0.');
    if (!Number.isInteger(acc) || acc < 0 || acc > 254)
      throw new ServoError('args', `Bad acceleration ${acc}.`);
    const params = [ADDR.ACC, 7];
    ids.forEach((id, k) =>
      params.push(id, acc, ...encodeWord(counts[k]!), 0, 0, ...encodeWord(speed))
    );
    const pkt = packet(BROADCAST, INST.SYNC_WRITE, params);
    await this.#serial(async () => {
      this.port.flushInput();
      await this.port.write(pkt);
    });
  }

  async readPositions(ids: number[]): Promise<number[]> {
    const out: number[] = [];
    for (const id of ids) {
      const d = await this.readReg(id, ADDR.POS, 2);
      out.push(decodeWord(d[0]!, d[1]!));
    }
    return out;
  }

  async health(id: number): Promise<ServoHealth> {
    const d = await this.readReg(id, ADDR.VOLTAGE, 5); // 62 voltage, 63 temp, 64-65, 66 moving
    return { id, voltage: d[0]! / 10, temperatureC: d[1]!, moving: d[4] !== 0 };
  }

  #transact(id: number, instr: number, params: number[]): Promise<Uint8Array> {
    const pkt = packet(id, instr, params);
    return this.#serial(async () => {
      this.port.flushInput();
      await this.port.write(pkt);
      return this.#receive(id);
    });
  }

  async #bytes(n: number): Promise<number[]> {
    const b = await this.port.read(n, this.timeoutMs);
    if (b.length < n)
      throw new ServoError('timeout', `Servo reply timed out (${b.length} of ${n} bytes).`);
    return Array.from(b);
  }

  async #receive(id: number): Promise<Uint8Array> {
    // Find FF FF, then ID LEN, then ERROR DATA... CHK.
    let prev = -1;
    for (let tries = 0; ; tries++) {
      if (tries >= 32) throw new ServoError('timeout', `No reply header from servo ${id}.`);
      let b: number;
      try {
        [b] = (await this.#bytes(1)) as [number];
      } catch {
        throw new ServoError('timeout', `Servo ${id} did not answer.`);
      }
      if (prev === 0xff && b === 0xff) break;
      prev = b;
    }
    const [rid, len] = (await this.#bytes(2)) as [number, number];
    if (rid !== id)
      throw new ServoError('corrupt', `Reply from servo ${rid} while talking to ${id}.`);
    if (len < 2) throw new ServoError('corrupt', `Bad reply length ${len} from servo ${id}.`);
    const rest = await this.#bytes(len);
    const chk = ~(id + len + rest.slice(0, -1).reduce((a, b) => a + b, 0)) & 0xff;
    if (chk !== rest.at(-1)) throw new ServoError('corrupt', `Checksum mismatch from servo ${id}.`);
    const err = rest[0]!;
    if (err !== 0) throw new ServoError('fault', `Servo ${id} reports: ${describeError(err)}.`);
    return Uint8Array.from(rest.slice(1, -1));
  }
}
