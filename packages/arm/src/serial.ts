// The real serial port behind ServoBus's BytePort interface (npm "serialport").
import { SerialPort } from 'serialport';
import type { BytePort } from './servo-bus.ts';

export class NodeSerial implements BytePort {
  readonly #port: SerialPort;
  #buffer: number[] = [];
  #waiter: (() => void) | null = null;

  private constructor(port: SerialPort) {
    this.#port = port;
    port.on('data', (chunk: Buffer) => {
      for (const b of chunk) this.#buffer.push(b);
      this.#waiter?.();
    });
  }

  static open(path: string, baudRate: number): Promise<NodeSerial> {
    return new Promise((resolve, reject) => {
      const port = new SerialPort({ path, baudRate, autoOpen: false });
      port.open((err) => (err ? reject(err) : resolve(new NodeSerial(port))));
    });
  }

  write(data: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) =>
      this.#port.write(Buffer.from(data), (err) =>
        err ? reject(err) : this.#port.drain((e) => (e ? reject(e) : resolve()))
      )
    );
  }

  async read(n: number, timeoutMs: number): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    while (this.#buffer.length < n) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.#waiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.#waiter = null;
    }
    return Uint8Array.from(this.#buffer.splice(0, n));
  }

  flushInput() {
    this.#buffer = [];
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#port.close(() => resolve()));
  }
}
