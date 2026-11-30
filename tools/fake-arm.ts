// Stand-in for the MATLAB arm controller on the TCP bridge (BUILD_SPEC 7, M6).
//   npx tsx tools/fake-arm.ts [--scenario cleared1|cleared3|needs_demo|fault|heartbeat-stops|slow]
//                             [--printers p1,p2] [--disagree] [--port 7071]
import net from 'node:net';
import { farmToArmSchema, type ArmToFarm } from '@print-farm/shared';

export type Scenario =
  'cleared1' | 'cleared3' | 'needs_demo' | 'fault' | 'heartbeat-stops' | 'slow';

export class FakeArm {
  readonly received: string[] = [];
  #socket: net.Socket | null = null;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #state: 'IDLE' | 'DETECTING' | 'PUSHING' | 'VERIFYING' | 'FAULT' = 'IDLE';
  #cycleId: string | undefined;
  readonly opts: { scenario: Scenario; printers: string[]; disagree: boolean; stepMs: number };

  constructor(opts: Partial<FakeArm['opts']> = {}) {
    this.opts = { scenario: 'cleared1', printers: ['p1'], disagree: false, stepMs: 50, ...opts };
  }

  connect(port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => {
        this.#send({
          type: 'hello',
          version: 'fake-arm 1',
          calibratedPrinters: this.opts.printers,
          capabilities: ['observe', 'cycle'],
        });
        this.#heartbeat = setInterval(
          () =>
            this.#send({
              type: 'heartbeat',
              state: this.#state,
              ...(this.#cycleId ? { cycleId: this.#cycleId } : {}),
            }),
          200
        );
        this.#send({ type: 'heartbeat', state: this.#state });
        resolve();
      });
      socket.once('error', reject);
      this.#socket = socket;
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          void this.#handle(line);
        }
      });
    });
  }

  stopHeartbeat() {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
  }

  close() {
    this.stopHeartbeat();
    this.#socket?.destroy();
  }

  async #handle(line: string) {
    const parsed = farmToArmSchema.safeParse(JSON.parse(line));
    if (!parsed.success) return;
    const msg = parsed.data;
    this.received.push(msg.type);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    if (msg.type === 'observe_request') {
      const clear = (msg.expect === 'empty') !== this.opts.disagree;
      this.#send({
        type: 'observe_result',
        requestId: msg.requestId,
        parts: clear ? [] : [{ xMm: 100, yMm: 100, wMm: 20, hMm: 20, angleDeg: 0, areaMm2: 400 }],
        clear,
        framePath: `runtime/frames/${msg.printerId}.jpg`,
      });
    } else if (msg.type === 'cycle_request') {
      this.#cycleId = msg.cycleId;
      const s = this.opts.scenario;
      if (s === 'heartbeat-stops') {
        this.#state = 'PUSHING';
        this.stopHeartbeat();
        return;
      }
      const attempts = s === 'cleared3' ? 3 : 1;
      for (let a = 1; a <= attempts; a++) {
        this.#state = 'DETECTING';
        await wait(s === 'slow' ? this.opts.stepMs * 10 : this.opts.stepMs);
        this.#send({
          type: 'detection',
          cycleId: msg.cycleId,
          attempt: a,
          parts: msg.expected
            .slice(0, attempts - a + 1)
            .map((e) => ({ ...e, areaMm2: e.wMm * e.hMm })),
          framePath: `runtime/frames/${msg.printerId}.jpg`,
        });
        this.#state = 'PUSHING';
        await wait(this.opts.stepMs);
      }
      this.#state = 'VERIFYING';
      await wait(this.opts.stepMs);
      if (s === 'fault') {
        this.#state = 'FAULT';
        this.#send({ type: 'fault', code: 'SERVO_LOAD', message: 'Load spike on joint 2.' });
        this.#send({
          type: 'cycle_result',
          cycleId: msg.cycleId,
          result: 'fault',
          attempts,
          reason: 'Load spike on joint 2.',
          photoPath: '',
        });
      } else
        this.#send({
          type: 'cycle_result',
          cycleId: msg.cycleId,
          result: s === 'needs_demo' ? 'needs_demo' : 'cleared',
          attempts,
          ...(s === 'needs_demo' ? { reason: 'A part is still on the plate after 3 tries.' } : {}),
          photoPath: `runtime/cycles/${msg.cycleId}/after.jpg`,
        });
      this.#cycleId = undefined;
      if (this.#state !== 'FAULT') this.#state = 'IDLE';
    }
  }

  #send(body: Record<string, unknown>) {
    const msg = { id: crypto.randomUUID(), ts: new Date().toISOString(), ...body } as ArmToFarm;
    this.#socket?.write(JSON.stringify(msg) + '\n');
  }
}

if (process.argv[1]?.endsWith('fake-arm.ts')) {
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
  };
  const arm = new FakeArm({
    scenario: arg('--scenario', 'cleared1') as Scenario,
    printers: arg('--printers', 'p1').split(','),
    disagree: process.argv.includes('--disagree'),
    stepMs: 1500,
  });
  await arm.connect(Number(arg('--port', '7071')));
  console.log('Fake arm connected. Ctrl+C to stop.');
}
