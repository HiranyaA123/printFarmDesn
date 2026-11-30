// In-process printer simulator for tests and demos (BUILD_SPEC 6.3). Seconds instead
// of hours, and it can be told to fail mid-print, drop offline or refuse to start.
import { OFFLINE, type PrinterDriver, type PrinterState } from './driver.ts';

export interface SimOptions {
  prepareSeconds?: number;
  printSeconds?: number;
  coolSeconds?: number; // from 60 °C to room temperature after FINISH
  now?: () => number; // ms; tests drive time by hand
  autoTick?: boolean; // advance by itself every 250 ms
}

export class SimPrinterDriver implements PrinterDriver {
  readonly id: string;
  readonly uploads: string[] = [];
  readonly starts: string[] = [];
  failNextPrintAt: number | null = null; // fail when progress reaches this %
  refuseNextStart = false;
  #state: PrinterState = { ...OFFLINE };
  #listeners = new Set<(s: PrinterState) => void>();
  #started = 0;
  #finished = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  readonly #opts: Required<Omit<SimOptions, 'now' | 'autoTick'>> & {
    now: () => number;
    autoTick: boolean;
  };

  constructor(id: string, opts: SimOptions = {}) {
    this.id = id;
    this.#opts = {
      prepareSeconds: 2,
      printSeconds: 20,
      coolSeconds: 10,
      now: () => Date.now(),
      autoTick: false,
      ...opts,
    };
  }

  async connect() {
    this.#set({
      online: true,
      gcodeState: 'IDLE',
      progressPct: null,
      remainingMin: null,
      bedTempC: 25,
      nozzleTempC: 25,
      errors: [],
    });
    if (this.#opts.autoTick && !this.#timer) {
      this.#timer = setInterval(() => this.tick(), 250);
      this.#timer.unref();
    }
  }
  async disconnect() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#set({ ...OFFLINE });
  }
  state() {
    return { ...this.#state, errors: [...this.#state.errors] };
  }
  onState(listener: (s: PrinterState) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  async upload(localPath: string, remoteName: string) {
    if (!this.#state.online) throw new Error('Printer offline');
    this.uploads.push(`${remoteName} <- ${localPath}`);
  }
  async startPrint(remoteName: string) {
    if (!this.#state.online) throw new Error('Printer offline');
    if (this.refuseNextStart) {
      this.refuseNextStart = false;
      return; // accepted the command but never starts (dispatch timeout path)
    }
    this.starts.push(remoteName);
    this.#started = this.#opts.now();
    this.#set({ ...this.#state, gcodeState: 'PREPARE', progressPct: 0, errors: [] });
  }
  async pause() {
    if (this.#state.gcodeState === 'RUNNING') this.#set({ ...this.#state, gcodeState: 'PAUSE' });
  }
  async resume() {
    if (this.#state.gcodeState === 'PAUSE') this.#set({ ...this.#state, gcodeState: 'RUNNING' });
  }
  async stop() {
    if (this.#state.gcodeState && ['PREPARE', 'RUNNING', 'PAUSE'].includes(this.#state.gcodeState))
      this.#set({ ...this.#state, gcodeState: 'FAILED', errors: ['Stopped'] });
  }

  /** Test hooks */
  goOffline() {
    this.#set({ ...OFFLINE });
  }
  goOnline() {
    if (!this.#state.online)
      this.#set({
        ...this.#state,
        online: true,
        gcodeState: this.#state.gcodeState ?? 'IDLE',
        bedTempC: 25,
        nozzleTempC: 25,
      });
  }

  /** Advance the simulation to now. */
  tick() {
    const s = this.#state;
    if (!s.online) return;
    const t = (this.#opts.now() - this.#started) / 1000;
    if (s.gcodeState === 'PREPARE' && t >= this.#opts.prepareSeconds)
      this.#set({ ...s, gcodeState: 'RUNNING', bedTempC: 60, nozzleTempC: 220 });
    else if (s.gcodeState === 'RUNNING') {
      const pct = Math.min(
        100,
        Math.round(((t - this.#opts.prepareSeconds) / this.#opts.printSeconds) * 100)
      );
      if (this.failNextPrintAt !== null && pct >= this.failNextPrintAt) {
        this.failNextPrintAt = null;
        this.#set({ ...s, gcodeState: 'FAILED', progressPct: pct, errors: ['Simulated failure'] });
      } else if (pct >= 100) {
        this.#finished = this.#opts.now();
        this.#set({
          ...s,
          gcodeState: 'FINISH',
          progressPct: 100,
          remainingMin: 0,
          nozzleTempC: 40,
        });
      } else
        this.#set({
          ...s,
          progressPct: pct,
          remainingMin: Math.ceil((((100 - pct) / 100) * this.#opts.printSeconds) / 60),
        });
    } else if (s.gcodeState === 'FINISH' || s.gcodeState === 'FAILED') {
      const cooled = Math.max(
        25,
        60 - ((this.#opts.now() - this.#finished) / 1000 / this.#opts.coolSeconds) * 35
      );
      if (cooled !== s.bedTempC) this.#set({ ...s, bedTempC: Math.round(cooled) });
    }
  }

  #set(next: PrinterState) {
    this.#state = next;
    for (const l of this.#listeners) l(this.state());
  }
}
