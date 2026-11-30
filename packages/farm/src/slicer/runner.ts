// OrcaSlicer command-line runner (BUILD_SPEC 6.1). Flags confirmed on OrcaSlicer
// 2.5.2 on Windows (Microsoft Store build and official installer) on 2026-11-28:
//   --datadir <dir> --load-settings "<machine>;<process>" --load-filaments "<filament>"
//   --orient <0|1> --arrange 1 --ensure-on-bed --slice 0 --export-3mf <out> <input.stl>
// Errors go to stdout; a failed run exits non-zero and writes no output file.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
// Per-job settings are merged into a copy of the process file, which OrcaSlicer loads
// after the machine file, so they win (checked on 2.5.2: values put in the machine
// file were overridden by the process file).
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';

export interface SlicerSettings {
  executable: string;
  datadir: string;
  profiles: { machine: string; process: string; filament: string };
  timeoutSeconds: number;
  lowPriority: boolean;
}

export interface SliceResult {
  ok: boolean;
  bytes: Uint8Array | null;
  error: string | null;
  seconds: number;
}

/** The slicer as an interface, so the pipeline can be tested without OrcaSlicer. */
export interface Slicer {
  slice(
    input: string,
    opts: {
      autoOrient: boolean;
      workDir: string;
      logFile: string;
      overrides?: Record<string, string>;
      /** "keep": slice parts exactly where they are (plates); default lets the slicer arrange. */
      placement?: 'arrange' | 'keep';
    }
  ): Promise<SliceResult>;
}

export class OrcaSlicer implements Slicer {
  readonly settings: SlicerSettings;
  constructor(settings: SlicerSettings) {
    this.settings = settings;
  }

  args(
    input: string,
    output: string,
    autoOrient: boolean,
    processFile?: string,
    keep = false
  ): string[] {
    const p = this.settings.profiles;
    return [
      '--datadir',
      path.resolve(this.settings.datadir),
      '--load-settings',
      `${path.resolve(p.machine)};${path.resolve(processFile ?? p.process)}`,
      '--load-filaments',
      path.resolve(p.filament),
      '--orient',
      autoOrient ? '1' : '0',
      '--arrange',
      keep ? '0' : '1',
      // Plates are laid out by the farm: OrcaSlicer 2.5.2 keeps positions with
      // --arrange 0 and no --ensure-on-bed (checked).
      ...(keep ? [] : ['--ensure-on-bed']),
      '--slice',
      '0',
      '--export-3mf',
      path.resolve(output),
      path.resolve(input),
    ];
  }

  async slice(
    input: string,
    opts: {
      autoOrient: boolean;
      workDir: string;
      logFile: string;
      overrides?: Record<string, string>;
      /** "keep": slice parts exactly where they are (plates); default lets the slicer arrange. */
      placement?: 'arrange' | 'keep';
    }
  ): Promise<SliceResult> {
    const started = Date.now();
    await mkdir(path.resolve(this.settings.datadir), { recursive: true });
    await mkdir(opts.workDir, { recursive: true });
    const output = path.join(opts.workDir, `${path.basename(input, '.stl')}.gcode.3mf`);
    await rm(output, { force: true });
    let processFile: string | undefined;
    if (opts.overrides && Object.keys(opts.overrides).length) {
      const base = JSON.parse(
        await readFile(path.resolve(this.settings.profiles.process), 'utf8')
      ) as Record<string, unknown>;
      processFile = path.join(opts.workDir, 'process-job.json');
      await writeFile(
        processFile,
        JSON.stringify({
          ...base,
          ...opts.overrides,
          name: `${String(base.name ?? 'process')} (job settings)`,
        })
      );
    }
    const args = this.args(input, output, opts.autoOrient, processFile, opts.placement === 'keep');
    const child = execa(this.settings.executable, args, {
      timeout: this.settings.timeoutSeconds * 1000,
      reject: false,
      all: true,
      windowsHide: true,
      // Orca writes error logs such as 00000.log into its working directory.
      cwd: path.resolve(opts.workDir),
    });
    if (this.settings.lowPriority && child.pid)
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        /* the process may already have exited */
      }
    const result = await child;
    const log = String(result.all ?? '');
    await writeFile(
      opts.logFile,
      `$ ${this.settings.executable} ${args.join(' ')}\n\n${log}\nexit: ${result.exitCode ?? 'none'}${result.timedOut ? ' (timed out)' : ''}\n`
    );
    const seconds = (Date.now() - started) / 1000;
    if (result.timedOut)
      return {
        ok: false,
        bytes: null,
        error: `The slicer took longer than ${this.settings.timeoutSeconds} s.`,
        seconds,
      };
    const bytes = await readFile(output).catch(() => null);
    if (result.exitCode !== 0 || !bytes) {
      const reason = log
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/found error, exit$/.test(l))
        .at(-1);
      return {
        ok: false,
        bytes: null,
        error: reason ? `Slicer error: ${reason}` : 'The slicer failed without a message.',
        seconds,
      };
    }
    return { ok: true, bytes: new Uint8Array(bytes), error: null, seconds };
  }
}
