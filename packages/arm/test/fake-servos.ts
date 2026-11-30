// A simulated Feetech STS bus behind BytePort, so ServoBus and ArmDriver run byte
// for byte in tests. Each servo has a 128-byte register file. A goal position write
// moves the present position there at once, unless the servo is in `stuck`.
import { decodeWord, type BytePort } from '../src/servo-bus.ts';

export class FakeServos implements BytePort {
  regs = new Map<number, Uint8Array>();
  out: number[] = [];
  sent: number[][] = [];
  stuck = new Set<number>();
  errorByte = new Map<number, number>();
  silent = new Set<number>();
  corruptNext = false;

  constructor(ids: number[] = [1, 2, 3, 4, 5, 6, 7], model = 777) {
    for (const id of ids) {
      const r = new Uint8Array(128);
      r[3] = model & 0xff;
      r[4] = model >> 8;
      r[5] = id;
      r[56] = 0; // position 2048
      r[57] = 8;
      r[62] = 122; // 12.2 V
      r[63] = 35; // C
      this.regs.set(id, r);
    }
  }

  flushInput() {
    this.out = [];
  }
  async close() {}

  async write(data: Uint8Array) {
    const d = Array.from(data);
    this.sent.push(d);
    if (d[0] !== 0xff || d[1] !== 0xff) throw new Error('bad header');
    const [id, len, instr] = [d[2]!, d[3]!, d[4]!];
    const params = d.slice(5, 5 + len - 2);
    const chk = ~d.slice(2, -1).reduce((a, b) => a + b, 0) & 0xff;
    if (chk !== d.at(-1)) throw new Error('bad checksum from ServoBus');
    if (instr === 1) this.#reply(id, []);
    else if (instr === 2 && this.regs.has(id))
      this.#reply(id, Array.from(this.regs.get(id)!.subarray(params[0]!, params[0]! + params[1]!)));
    else if (instr === 3 && this.regs.has(id)) {
      this.#store(id, params[0]!, params.slice(1));
      this.#reply(id, []);
    } else if (instr === 131) {
      const [start, n] = [params[0]!, params[1]!];
      for (let i = 2; i < params.length; i += n + 1)
        if (this.regs.has(params[i]!))
          this.#store(params[i]!, start, params.slice(i + 1, i + 1 + n));
    }
  }

  async read(n: number) {
    return Uint8Array.from(this.out.splice(0, n));
  }

  setTemp(id: number, c: number) {
    this.regs.get(id)![63] = c;
  }
  position(id: number) {
    const r = this.regs.get(id)!;
    return decodeWord(r[56]!, r[57]!);
  }
  reg(id: number, addr: number) {
    return this.regs.get(id)![addr]!;
  }
  /** Goal positions of every sync write sent, per servo, in order. */
  syncWrites(): Map<number, number>[] {
    return this.sent
      .filter((p) => p[4] === 131)
      .map((p) => {
        const m = new Map<number, number>();
        for (let i = 7; i < p.length - 1; i += 8) m.set(p[i]!, decodeWord(p[i + 2]!, p[i + 3]!));
        return m;
      });
  }

  #store(id: number, addr: number, bytes: number[]) {
    const r = this.regs.get(id)!;
    r.set(bytes, addr);
    if (addr <= 42 && addr + bytes.length - 1 >= 43 && !this.stuck.has(id)) {
      r[56] = r[42]!;
      r[57] = r[43]!;
    }
  }

  #reply(id: number, data: number[]) {
    if (this.silent.has(id) || !this.regs.has(id)) return;
    const body = [id, data.length + 2, this.errorByte.get(id) ?? 0, ...data];
    let chk = ~body.reduce((a, b) => a + b, 0) & 0xff;
    if (this.corruptNext) {
      chk = (chk + 1) & 0xff;
      this.corruptNext = false;
    }
    this.out.push(0xff, 0xff, ...body, chk);
  }
}
