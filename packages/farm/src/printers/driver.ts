// Printer drivers (BUILD_SPEC 6.3). Core logic only talks to this interface;
// BambuDriver talks to a real P1S, SimPrinterDriver stands in for tests and demos.

export interface PrinterState {
  online: boolean;
  gcodeState: string | null; // IDLE, PREPARE, RUNNING, PAUSE, FINISH, FAILED (TODO(verify) on a P1S)
  progressPct: number | null;
  remainingMin: number | null;
  bedTempC: number | null;
  nozzleTempC: number | null;
  errors: string[];
}

export interface PrinterDriver {
  readonly id: string;
  connect(): Promise<void>;
  state(): PrinterState;
  onState(listener: (s: PrinterState) => void): () => void;
  upload(localPath: string, remoteName: string): Promise<void>;
  startPrint(remoteName: string, opts: { jobName: string; useAms: boolean }): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  disconnect(): Promise<void>;
}

export const BUSY_STATES = new Set(['PREPARE', 'RUNNING', 'PAUSE']);
export const READY_STATES = new Set(['IDLE', 'FINISH']);
export const OFFLINE: PrinterState = {
  online: false,
  gcodeState: null,
  progressPct: null,
  remainingMin: null,
  bedTempC: null,
  nozzleTempC: null,
  errors: [],
};
