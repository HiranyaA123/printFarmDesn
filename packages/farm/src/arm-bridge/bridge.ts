// TCP bridge for the MATLAB arm controller (BUILD_SPEC 6.5). The farm listens on
// localhost; MATLAB connects. One arm client at a time. No heartbeat for
// heartbeatTimeoutSeconds means the arm is offline.
import { EventEmitter } from 'node:events';
import net from 'node:net';
import {
  armToFarmSchema,
  farmMessage,
  type ArmToFarm,
  type FarmToArm,
  type Logger,
} from '@print-farm/shared';

export interface ArmStatus {
  connected: boolean;
  healthy: boolean;
  state: string | null;
  cycleId: string | null;
  calibratedPrinters: string[];
  lastHeartbeat: string | null;
}

export class ArmBridge extends EventEmitter<{
  message: [ArmToFarm];
  disconnected: [];
  connected: [];
}> {
  readonly #log: Logger;
  readonly #mode: 'advisory' | 'active';
  readonly #timeoutMs: number;
  readonly #now: () => number;
  #server: net.Server | null = null;
  #socket: net.Socket | null = null;
  #last = 0;
  #state: string | null = null;
  #cycleId: string | null = null;
  #calibrated: string[] = [];

  constructor(opts: {
    log: Logger;
    mode: 'advisory' | 'active';
    heartbeatTimeoutSeconds: number;
    now?: () => number;
  }) {
    super();
    this.#log = opts.log;
    this.#mode = opts.mode;
    this.#timeoutMs = opts.heartbeatTimeoutSeconds * 1000;
    this.#now = opts.now ?? (() => Date.now());
  }

  get mode() {
    return this.#mode;
  }

  listen(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.#accept(socket));
      server.once('error', reject);
      server.listen(port, host, () => {
        this.#server = server;
        const a = server.address();
        resolve(typeof a === 'object' && a ? a.port : port);
      });
    });
  }

  #accept(socket: net.Socket) {
    if (this.#socket && !this.#socket.destroyed) {
      this.#log.warn('a second arm client tried to connect; refused');
      socket.end(
        JSON.stringify({
          type: 'fault',
          code: 'BUSY',
          message: 'Another arm client is connected.',
        }) + '\n'
      );
      return;
    }
    this.#socket = socket;
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1_000_000) {
        this.#log.error('arm sent an over-long line; disconnecting');
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) this.#receive(line);
      }
    });
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = null;
      this.#state = null;
      this.#log.warn('arm disconnected');
      this.emit('disconnected');
    });
    socket.on('error', () => undefined);
    this.emit('connected');
  }

  #receive(line: string) {
    let parsed;
    try {
      parsed = armToFarmSchema.safeParse(JSON.parse(line));
    } catch {
      this.#log.warn('arm sent invalid JSON');
      return;
    }
    if (!parsed.success) {
      this.#log.warn({ issues: parsed.error.issues.length }, 'arm sent an invalid message');
      return;
    }
    const msg = parsed.data;
    if (msg.type === 'hello') {
      this.#calibrated = msg.calibratedPrinters;
      this.#last = this.#now();
      this.send(farmMessage('hello_ack', { mode: this.#mode }));
      this.#log.info(
        { version: msg.version, calibratedPrinters: msg.calibratedPrinters },
        'arm said hello'
      );
    }
    if (msg.type === 'heartbeat') {
      this.#last = this.#now();
      this.#state = msg.state;
      this.#cycleId = msg.cycleId ?? null;
    }
    this.emit('message', msg);
  }

  send(msg: FarmToArm): boolean {
    if (!this.#socket || this.#socket.destroyed) return false;
    this.#socket.write(JSON.stringify(msg) + '\n');
    return true;
  }

  /** Connected, heartbeating, and not in FAULT/ESTOP. */
  healthy(): boolean {
    return (
      !!this.#socket &&
      !this.#socket.destroyed &&
      this.#now() - this.#last <= this.#timeoutMs &&
      this.#state !== 'FAULT' &&
      this.#state !== 'ESTOP'
    );
  }

  isCalibrated(printerId: string) {
    return this.#calibrated.includes(printerId);
  }

  status(): ArmStatus {
    return {
      connected: !!this.#socket && !this.#socket.destroyed,
      healthy: this.healthy(),
      state: this.#state,
      cycleId: this.#cycleId,
      calibratedPrinters: this.#calibrated,
      lastHeartbeat: this.#last ? new Date(this.#last).toISOString() : null,
    };
  }

  async close() {
    this.#socket?.destroy();
    await new Promise<void>((r) => (this.#server ? this.#server.close(() => r()) : r()));
  }
}
