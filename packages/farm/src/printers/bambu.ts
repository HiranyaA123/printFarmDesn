// Bambu Lab P1S over LAN (BUILD_SPEC 6.3). Community-documented protocol:
// TODO(verify) every detail on a real P1S in LAN-only Mode with Developer Mode on,
// and record results in VERIFY.md. Never log the access code.
import mqtt, { type MqttClient } from 'mqtt';
import { Client as FtpClient } from 'basic-ftp';
import type { Logger } from '@print-farm/shared';
import { OFFLINE, type PrinterDriver, type PrinterState } from './driver.ts';

export interface BambuOptions {
  id: string;
  host: string;
  serial: string;
  accessCode: string;
  log: Logger;
}

type Json = Record<string, unknown>;

/** P1-series printers send partial reports after "pushall": deep-merge them. */
export function mergeReport(base: Json, update: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(update))
    out[k] =
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k])
        ? mergeReport(base[k] as Json, v as Json)
        : v;
  return out;
}

export function toPrinterState(merged: Json, online: boolean): PrinterState {
  const p = (merged.print ?? {}) as Json;
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v)
      ? v
      : typeof v === 'string' && v !== '' && Number.isFinite(Number(v))
        ? Number(v)
        : null;
  const hms = Array.isArray(p.hms) ? (p.hms as Array<{ attr?: number; code?: number }>) : [];
  return {
    online,
    gcodeState: typeof p.gcode_state === 'string' ? p.gcode_state : null,
    progressPct: num(p.mc_percent),
    remainingMin: num(p.mc_remaining_time),
    bedTempC: num(p.bed_temper),
    nozzleTempC: num(p.nozzle_temper),
    // TODO(verify) how HMS codes map to readable errors; show raw codes for now.
    errors: hms.map(
      (h) =>
        `HMS ${(h.attr ?? 0).toString(16).padStart(8, '0')}-${(h.code ?? 0).toString(16).padStart(8, '0')}`
    ),
  };
}

let sequence = 0;
/** MQTT "print" commands. TODO(verify) the url form the current firmware accepts. */
export function printCommand(
  command: 'project_file' | 'pause' | 'resume' | 'stop',
  file?: { remoteName: string; jobName: string; useAms: boolean }
): Json {
  const base = { sequence_id: String(++sequence), command };
  if (command !== 'project_file' || !file) return { print: base };
  return {
    print: {
      ...base,
      param: 'Metadata/plate_1.gcode',
      url: `file:///sdcard/${file.remoteName}`,
      subtask_name: file.jobName,
      use_ams: file.useAms,
      timelapse: false,
      bed_leveling: true,
      flow_cali: false,
      vibration_cali: false,
      layer_inspect: false,
    },
  };
}

export class BambuDriver implements PrinterDriver {
  readonly id: string;
  readonly #o: BambuOptions;
  #client: MqttClient | null = null;
  #merged: Json = {};
  #state: PrinterState = { ...OFFLINE };
  #listeners = new Set<(s: PrinterState) => void>();

  constructor(o: BambuOptions) {
    this.id = o.id;
    this.#o = o;
  }

  async connect() {
    const { host, serial, accessCode, log } = this.#o;
    // The printer's certificate is self-signed: certificate checks are off for this connection only.
    const client = mqtt.connect(`mqtts://${host}:8883`, {
      username: 'bblp',
      password: accessCode,
      rejectUnauthorized: false,
      reconnectPeriod: 5000,
      connectTimeout: 10_000,
    });
    this.#client = client;
    client.on('connect', () => {
      client.subscribe(`device/${serial}/report`);
      client.publish(
        `device/${serial}/request`,
        JSON.stringify({ pushing: { sequence_id: String(++sequence), command: 'pushall' } })
      );
      log.info({ printerId: this.id }, 'printer connected');
    });
    client.on('message', (_topic, payload) => {
      try {
        this.#merged = mergeReport(this.#merged, JSON.parse(payload.toString()) as Json);
        this.#emit(toPrinterState(this.#merged, true));
      } catch {
        log.warn({ printerId: this.id }, 'unreadable printer report');
      }
    });
    client.on('close', () => this.#emit({ ...this.#state, online: false }));
    client.on('error', (e) =>
      log.warn({ printerId: this.id, err: e.message }, 'printer connection error')
    );
  }

  state() {
    return { ...this.#state, errors: [...this.#state.errors] };
  }
  onState(l: (s: PrinterState) => void) {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }

  /** FTPS with implicit TLS on port 990 to the printer's microSD card. */
  async upload(localPath: string, remoteName: string) {
    const ftp = new FtpClient(60_000);
    try {
      await ftp.access({
        host: this.#o.host,
        port: 990,
        user: 'bblp',
        password: this.#o.accessCode,
        secure: 'implicit',
        secureOptions: { rejectUnauthorized: false },
      });
      await ftp.uploadFrom(localPath, remoteName);
    } finally {
      ftp.close();
    }
  }

  async startPrint(remoteName: string, opts: { jobName: string; useAms: boolean }) {
    this.#publish(printCommand('project_file', { remoteName, ...opts }));
  }
  async pause() {
    this.#publish(printCommand('pause'));
  }
  async resume() {
    this.#publish(printCommand('resume'));
  }
  async stop() {
    this.#publish(printCommand('stop'));
  }
  async disconnect() {
    await this.#client?.endAsync();
    this.#emit({ ...OFFLINE });
  }

  #publish(message: Json) {
    if (!this.#client?.connected) throw new Error(`Printer ${this.id} is not connected`);
    this.#client.publish(`device/${this.#o.serial}/request`, JSON.stringify(message));
  }
  #emit(s: PrinterState) {
    this.#state = s;
    for (const l of this.#listeners) l(this.state());
  }
}
