// AI check (BUILD_SPEC 6.1 AI check, M2). It only adds notes for a demo; it can never
// approve, reject or change a job (safety invariant 4). Any failure → "unavailable".
import type { AiResult, CheckReport, Logger, PrintSettings } from '@print-farm/shared';
import { aiResultSchema } from '@print-farm/shared';

export interface AiInput {
  title: string; // untrusted (typed by students)
  studentNote: string; // untrusted
  printSettings: PrintSettings | null;
  chosen: CheckReport['candidates'][number] | null;
  rules: CheckReport['rules'];
  mesh: CheckReport['mesh'];
  slicerThumbnail: Uint8Array | null; // PNG
  views: Uint8Array[]; // up to 4 client-rendered PNG views
}

export interface AiProvider {
  readonly name: string;
  check(input: AiInput): Promise<AiResult>;
}

export type AiOutcome = { ai: AiResult; aiStatus: 'ok' } | { aiStatus: 'unavailable' | 'disabled' };

/** Run the provider, never throwing: problems become aiStatus "unavailable". */
export async function runAiCheck(
  provider: AiProvider | null,
  input: AiInput,
  log: Logger
): Promise<AiOutcome> {
  if (!provider) return { aiStatus: 'disabled' };
  try {
    const raw = await provider.check(input);
    // Clamp lengths rather than discard a useful note for being a few words long.
    const parsed = aiResultSchema.safeParse({
      ...raw,
      studentMessage: String(raw.studentMessage ?? '').slice(0, 800),
      demoNote: String(raw.demoNote ?? '').slice(0, 400),
      flags: (raw.flags ?? [])
        .slice(0, 10)
        .map((f) => ({ ...f, detail: String(f.detail ?? '').slice(0, 400) })),
    });
    if (!parsed.success) {
      log.warn(
        { provider: provider.name, issues: parsed.error.issues.length },
        'AI result failed validation'
      );
      return { aiStatus: 'unavailable' };
    }
    return { ai: parsed.data, aiStatus: 'ok' };
  } catch (error) {
    log.warn({ provider: provider.name, err: (error as Error).message }, 'AI check unavailable');
    return { aiStatus: 'unavailable' };
  }
}

/**
 * Deterministic stand-in used in tests and whenever the real provider is off.
 * Flags obvious things from the numbers, the way a demo would glance at them.
 */
export class MockProvider implements AiProvider {
  readonly name = 'mock';
  async check(input: AiInput): Promise<AiResult> {
    const flags: AiResult['flags'] = [];
    const c = input.chosen;
    if (c?.supportShare !== undefined && c.supportShare > 0.2)
      flags.push({
        type: 'orientation',
        detail: `Support is ${Math.round(c.supportShare * 100)}% of the plastic.`,
      });
    const [x = 0, y = 0, z = 0] = input.mesh.bboxMm;
    if (Math.min(x, y, z) < 1.2)
      flags.push({ type: 'fragile', detail: 'Some walls are thinner than about 1.2 mm.' });
    return {
      verdict: flags.length ? 'flag' : 'ok',
      flags,
      studentMessage: flags.length
        ? 'Your part should print. A demo will check the notes below.'
        : 'Your part looks ready to print.',
      demoNote: flags.length ? flags.map((f) => f.detail).join(' ') : 'Nothing unusual.',
    };
  }
}
