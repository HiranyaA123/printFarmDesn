// The farm's side of the farm API (BUILD_SPEC 6.2). The farm always starts the
// connection; every response is validated.
import { z } from 'zod';
import {
  checkReportSchema,
  orientationChoiceSchema,
  printSettingsSchema,
  type CheckReport,
  type JobEvent,
  type PrinterRecord,
} from '@print-farm/shared';

const workSchema = z.object({
  check: z.array(
    z.object({
      id: z.string(),
      number: z.number(),
      title: z.string(),
      studentNote: z.string(),
      files: z.array(z.string()),
      printSettings: printSettingsSchema.nullable().optional(),
      orientation: orientationChoiceSchema.nullable().optional(),
      /** How many of the part to print together (BUILD_SPEC 12.15). */
      copies: z.number().int().min(1).max(50).default(1),
    })
  ),
  queued: z.array(
    z.object({
      id: z.string(),
      number: z.number(),
      teamId: z.string(),
      approvedAt: z.string().nullable(),
      chosenCandidateId: z.string().nullable(),
      checkReport: checkReportSchema.nullable(),
      printSettings: printSettingsSchema.nullable().optional(),
      orientation: orientationChoiceSchema.nullable().optional(),
      copies: z.number().int().min(1).max(50).default(1),
      files: z.array(z.string()).default([]),
    })
  ),
  checking: z
    .array(z.object({ id: z.string(), number: z.number(), since: z.string() }))
    .default([]),
  commands: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      printerId: z.string(),
      by: z.string(),
      createdAt: z.string(),
      payload: z.unknown().optional(), // add_printer details; validated by the dispatcher
    })
  ),
});
export type Work = z.infer<typeof workSchema>;

export class PortalError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class PortalClient {
  readonly baseUrl: string;
  readonly #token: string;
  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.#token = token;
  }

  async #fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(this.baseUrl + path, {
      ...init,
      headers: { authorization: `Bearer ${this.#token}`, ...init.headers },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      let message = `${res.status}`;
      try {
        message = ((await res.json()) as { error?: string }).error ?? message;
      } catch {
        /* not JSON */
      }
      throw new PortalError(res.status, `${init.method ?? 'GET'} ${path}: ${message}`);
    }
    return res;
  }

  async work(): Promise<Work> {
    return workSchema.parse(await (await this.#fetch('/api/farm/work')).json());
  }

  async download(jobId: string, name: string): Promise<Uint8Array> {
    return new Uint8Array(
      await (
        await this.#fetch(`/api/farm/jobs/${encodeURIComponent(jobId)}/files/${name}`)
      ).arrayBuffer()
    );
  }

  async event(
    jobId: string,
    event: JobEvent,
    extra: { reason?: string; printerId?: string; plateId?: string; by?: string } = {}
  ) {
    await this.#fetch(`/api/farm/jobs/${encodeURIComponent(jobId)}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event, ...extra }),
    });
  }

  async checkResult(
    jobId: string,
    report: CheckReport,
    thumbnail: Uint8Array | null,
    oriented: Uint8Array | null = null
  ) {
    const form = new FormData();
    form.append('report', JSON.stringify(report));
    if (oriented)
      form.append(
        'oriented',
        new Blob([new Uint8Array(oriented)], { type: 'model/stl' }),
        'oriented-auto.stl'
      );
    if (thumbnail)
      form.append(
        'thumbnail',
        new Blob([new Uint8Array(thumbnail)], { type: 'image/png' }),
        'thumbnail.png'
      );
    await this.#fetch(`/api/farm/jobs/${encodeURIComponent(jobId)}/check-result`, {
      method: 'POST',
      body: form,
    });
  }

  /** Printer and arm snapshot for the demo printers page. */
  async status(snapshot: {
    printers: PrinterRecord[];
    arm: unknown;
    heldJobs?: Array<{ number: number; failures: number; error: string }>;
  }) {
    await this.#fetch('/api/farm/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
  }

  async ack(commandId: string, ok: boolean, message?: string) {
    await this.#fetch(`/api/farm/commands/${encodeURIComponent(commandId)}/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok, ...(message ? { message } : {}) }),
    });
  }
}
