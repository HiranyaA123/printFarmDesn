// TCP link to the farm's arm bridge (BUILD_SPEC 6.5): one JSON object per line.
// Incoming lines are validated with the shared zod schemas; anything else is dropped.
import net from 'node:net';
import {
  armToFarmSchema,
  farmToArmSchema,
  type ArmToFarm,
  type FarmToArm,
} from '@print-farm/shared';

type Body<T extends ArmToFarm['type']> = Omit<
  Extract<ArmToFarm, { type: T }>,
  'type' | 'id' | 'ts'
>;

/** Build an arm -> farm message with a fresh envelope, validated before it leaves. */
export function armMessage<T extends ArmToFarm['type']>(type: T, body: Body<T>, now = new Date()) {
  return armToFarmSchema.parse({
    type,
    id: crypto.randomUUID(),
    ts: now.toISOString(),
    ...body,
  }) as Extract<ArmToFarm, { type: T }>;
}

export interface Link {
  readonly connected: boolean;
  connect(): Promise<boolean>;
  send(msg: ArmToFarm): void;
}

export class FarmLink implements Link {
  #socket: net.Socket | null = null;

  constructor(
    readonly host: string,
    readonly port: number,
    readonly onMessage: (msg: FarmToArm) => void
  ) {}

  get connected() {
    return !!this.#socket && !this.#socket.destroyed;
  }

  connect(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect(this.port, this.host);
      let buffer = '';
      socket.setEncoding('utf8');
      socket.setTimeout(2000, () => {
        if (!this.connected) socket.destroy();
      });
      socket.once('connect', () => {
        socket.setTimeout(0);
        this.#socket = socket;
        resolve(true);
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 1_000_000) return socket.destroy();
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            const parsed = farmToArmSchema.safeParse(JSON.parse(line));
            if (parsed.success) this.onMessage(parsed.data);
          } catch {
            // not JSON: ignore
          }
        }
      });
      socket.on('error', () => resolve(false));
      socket.on('close', () => {
        if (this.#socket === socket) this.#socket = null;
        resolve(false);
      });
    });
  }

  send(msg: ArmToFarm) {
    if (this.connected) this.#socket!.write(JSON.stringify(msg) + '\n');
  }

  close() {
    this.#socket?.destroy();
    this.#socket = null;
  }
}
