// Farm command line: npm run farm -- <command>
//   check <model.stl> [--json] [--keep]   run the check pipeline and print the report
//   import-profiles <project.3mf>         copy the lab's OrcaSlicer settings into config/profiles
//   check-worker [--once]                 check uploads from the portal with the real pipeline
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import 'dotenv/config';
import { parse } from 'yaml';
import {
  createLogger,
  farmConfigSchema,
  loadConfig,
  rulesConfigSchema,
  slicerConfigSchema,
  substituteEnv,
  ConfigError,
} from '@print-farm/shared';
import { checkModel } from '../pipeline/check.ts';
import { OrcaSlicer } from '../slicer/runner.ts';
import { importProfiles } from '../slicer/profiles.ts';
import { PortalClient } from '../portal-client/client.ts';
import { CheckWorker } from '../pipeline/worker.ts';
import { MockProvider, runAiCheck, type AiProvider } from '../ai/ai.ts';
import { AnthropicProvider } from '../ai/anthropic.ts';
import { loadFarm, printerSmoke, runFarm } from './run.ts';
import { checkReportSchema, type FarmConfig, type RulesConfig } from '@print-farm/shared';

/** The AI provider from farm.yaml, or null when the AI check is off (the default). */
function aiProvider(
  ai: FarmConfig['ai'],
  rules: RulesConfig,
  forceMock = false
): AiProvider | null {
  if (forceMock || (ai.enabled && ai.provider === 'mock')) return new MockProvider();
  if (!ai.enabled) return null;
  return new AnthropicProvider({
    apiKey: ai.apiKey ?? '',
    model: ai.model,
    timeoutSeconds: ai.timeoutSeconds,
    maxRetries: ai.maxRetries,
    rules,
  });
}

// ai-check <report.json> [--mock] [--views a.png,b.png]: run the AI check on a saved CheckReport.
async function aiCheck(args: string[]) {
  const file = args.find((a) => !a.startsWith('--') && a.endsWith('.json'));
  if (!file)
    throw new Error('Usage: npm run farm -- ai-check <report.json> [--mock] [--views a.png,b.png]');
  const config = await loadConfig(
    process.env.FARM_CONFIG ?? path.join(configDir, 'farm.yaml'),
    farmConfigSchema
  );
  const rules = await loadConfig(path.join(configDir, 'rules.yaml'), rulesConfigSchema);
  const provider = aiProvider(config.ai, rules, args.includes('--mock'));
  if (!provider)
    throw new Error(
      'The AI check is off (ai.enabled: false in farm.yaml). Use --mock to try the mock provider.'
    );
  const report = checkReportSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const viewsArg = args[args.indexOf('--views') + 1];
  const views =
    args.includes('--views') && viewsArg
      ? await Promise.all(viewsArg.split(',').map(async (v) => new Uint8Array(await readFile(v))))
      : [];
  const outcome = await runAiCheck(
    provider,
    {
      title: path.basename(file, '.json'),
      studentNote: '',
      printSettings: null,
      chosen: report.candidates.find((c) => c.id === report.chosenId) ?? null,
      rules: report.rules,
      mesh: report.mesh,
      slicerThumbnail: null,
      views,
    },
    createLogger('farm', { level: 'warn' })
  );
  console.log(JSON.stringify(outcome, null, 2));
}

const configDir = process.env.FARM_CONFIG_DIR ?? 'config';
const log = createLogger('farm', { level: process.env.LOG_LEVEL ?? 'warn' });

async function slicerConfig() {
  const file = process.env.FARM_CONFIG ?? path.join(configDir, 'farm.yaml');
  const text = await readFile(file, 'utf8').catch(() => {
    throw new ConfigError(
      `Config file not found: ${file} (copy config/farm.example.yaml to config/farm.yaml).`
    );
  });
  const doc = parse(text) as { slicer?: unknown };
  const parsed = slicerConfigSchema.safeParse(
    substituteEnv(doc?.slicer ?? {}, process.env, 'slicer')
  );
  if (!parsed.success)
    throw new ConfigError(
      `${file}: ${parsed.error.issues.map((i) => `slicer.${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

const fmtMin = (s?: number) => (s === undefined ? '—' : `${Math.round(s / 60)} min`);

async function check(args: string[]) {
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) throw new Error('Usage: npm run farm -- check <model.stl> [--json] [--keep]');
  const slicer = await slicerConfig();
  const rules = await loadConfig(path.join(configDir, 'rules.yaml'), rulesConfigSchema);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'farm-check-'));
  const started = Date.now();
  try {
    const { report } = await checkModel(path.resolve(file), {
      rules,
      slicer: new OrcaSlicer(slicer),
      workDir,
      orientationCandidates: slicer.orientationCandidates,
      minFaceAreaMm2: slicer.minFaceAreaMm2,
      supportPenaltySecondsPerGram: slicer.supportPenaltySecondsPerGram,
      log,
    });
    if (args.includes('--json')) return console.log(JSON.stringify(report, null, 2));
    const m = report.mesh;
    console.log(
      `\n${path.basename(file)}  —  ${report.rulesPass ? 'PASSES' : 'NEEDS CHANGES'}  (${((Date.now() - started) / 1000).toFixed(1)} s)`
    );
    console.log(
      `Mesh: ${m.triangles} triangles, ${m.bboxMm.map((n) => n.toFixed(1)).join(' × ')} mm, ${m.watertight ? 'watertight' : `${m.badEdges ?? '?'} open edges`}, ${Math.round(m.volumeMm3)} mm³`
    );
    if (report.candidates.length) {
      console.log('\nCandidates:');
      for (const c of report.candidates)
        console.log(
          `  ${c.id === report.chosenId ? '*' : ' '} ${c.id.padEnd(7)} ${c.label.padEnd(40)} ` +
            (c.ok
              ? `${fmtMin(c.printSeconds).padStart(7)}  ${c.filamentG?.toFixed(1)} g  support ${c.supportG?.toFixed(2)} g (${Math.round((c.supportShare ?? 0) * 100)}%)  h ${c.heightMm} mm  footprint ${c.footprintMm?.join(' × ')} mm  score ${c.score}`
              : `FAILED: ${c.error}`)
        );
    }
    console.log('\nRules:');
    for (const r of report.rules)
      console.log(
        `  ${r.pass ? 'ok  ' : 'FAIL'} ${r.id.padEnd(14)} ${r.message}${!r.pass && r.fix ? `\n       fix: ${r.fix}` : ''}`
      );
    if (args.includes('--keep')) console.log(`\nSlicer files and logs kept in ${workDir}`);
  } finally {
    if (!args.includes('--keep')) await rm(workDir, { recursive: true, force: true });
  }
}

async function importCmd(args: string[]) {
  const file = args[0];
  if (!file)
    throw new Error('Usage: npm run farm -- import-profiles <project saved from OrcaSlicer>.3mf');
  const out = path.join(configDir, 'profiles');
  const info = await importProfiles(new Uint8Array(await readFile(file)), out, path.basename(file));
  console.log(
    `Imported into ${out}:\n  printer  ${info.printer} (${info.printerModel})\n  process  ${info.process} (layer ${info.layerHeight} mm)\n  filament ${info.filament} (${info.filamentType})`
  );
  for (const w of info.warnings) console.warn(`  WARNING: ${w}`);
}

async function checkWorker(args: string[]) {
  const config = await loadConfig(
    process.env.FARM_CONFIG ?? path.join(configDir, 'farm.yaml'),
    farmConfigSchema
  );
  const rules = await loadConfig(path.join(configDir, 'rules.yaml'), rulesConfigSchema);
  const workerLog = createLogger('farm', { level: process.env.LOG_LEVEL ?? 'info' });
  const worker = new CheckWorker({
    portal: new PortalClient(config.portal.baseUrl, config.portal.farmToken),
    slicer: new OrcaSlicer(config.slicer),
    rules,
    runtimeDir: path.resolve(config.paths.runtime),
    orientationCandidates: config.slicer.orientationCandidates,
    minFaceAreaMm2: config.slicer.minFaceAreaMm2,
    supportPenaltySecondsPerGram: config.slicer.supportPenaltySecondsPerGram,
    log: workerLog,
    ai: aiProvider(config.ai, rules),
  });
  workerLog.info({ portal: config.portal.baseUrl }, 'check worker started');
  for (;;) {
    try {
      await worker.runOnce();
    } catch (error) {
      workerLog.warn({ err: (error as Error).message }, 'poll failed; retrying');
    }
    if (args.includes('--once')) return;
    await new Promise((r) => setTimeout(r, config.portal.pollSeconds * 1000));
  }
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (a: string[]) => Promise<void>> = {
  check,
  'import-profiles': importCmd,
  'check-worker': checkWorker,
  'ai-check': aiCheck,
  run: async () => {
    const ctx = await loadFarm(configDir);
    await runFarm(ctx, aiProvider(ctx.config.ai, ctx.rules));
  },
  'printer-smoke': async (args) => printerSmoke(await loadFarm(configDir), args[0]),
};
const run = command ? commands[command] : undefined;
if (!run) {
  console.log(
    [
      'Commands:',
      '  check <model.stl> [--json] [--keep]',
      '  import-profiles <project.3mf>',
      '  check-worker [--once]',
      '  ai-check <report.json> [--mock] [--views a.png,b.png]',
      '  run                                   the farm: checks + printers',
      '  printer-smoke <printer id>            first test print on a real P1S',
    ].join('\n')
  );
  process.exitCode = command ? 1 : 0;
} else
  run(rest).catch((error: Error) => {
    console.error(error instanceof ConfigError ? error.message : `Error: ${error.message}`);
    process.exitCode = 1;
  });
