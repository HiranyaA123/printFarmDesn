// "npm run farm -- run": the farm program. The check worker and the dispatcher run
// as two independent loops, so a long slicing job never delays printer handling.
// "npm run farm -- printer-smoke <id>": first contact with a real P1S (BUILD_SPEC 6.3).
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  createLogger,
  farmConfigSchema,
  loadConfig,
  rulesConfigSchema,
  type FarmConfig,
  type Logger,
  type RulesConfig,
} from '@print-farm/shared';
import { PortalClient } from '../portal-client/client.ts';
import { CheckWorker } from '../pipeline/worker.ts';
import { Dispatcher } from '../dispatch/dispatcher.ts';
import { FarmStore } from '../dispatch/store.ts';
import { SimPrinterDriver } from '../printers/sim.ts';
import { BambuDriver } from '../printers/bambu.ts';
import type { PrinterDriver } from '../printers/driver.ts';
import { OrcaSlicer } from '../slicer/runner.ts';
import type { AiProvider } from '../ai/ai.ts';
import { ArmBridge } from '../arm-bridge/bridge.ts';
import { CycleCoordinator } from '../cycle/coordinator.ts';
import { startTv, tvSnapshot } from '../tv/server.ts';

export interface FarmContext {
  config: FarmConfig;
  rules: RulesConfig;
  log: Logger;
}

export async function loadFarm(configDir: string): Promise<FarmContext> {
  const config = await loadConfig(
    process.env.FARM_CONFIG ?? path.join(configDir, 'farm.yaml'),
    farmConfigSchema
  );
  const rules = await loadConfig(path.join(configDir, 'rules.yaml'), rulesConfigSchema);
  return { config, rules, log: createLogger('farm', { level: process.env.LOG_LEVEL ?? 'info' }) };
}

type DriverSpec = Pick<
  FarmConfig['printers'][number],
  'id' | 'host' | 'serial' | 'accessCode' | 'driver'
>;

export function driverFor(p: DriverSpec, { config, log }: FarmContext): PrinterDriver {
  return p.driver === 'sim'
    ? new SimPrinterDriver(p.id, { autoTick: true, printSeconds: config.dispatch.simPrintSeconds })
    : new BambuDriver({ id: p.id, host: p.host, serial: p.serial, accessCode: p.accessCode, log });
}

export function makeDrivers(ctx: FarmContext): Map<string, PrinterDriver> {
  return new Map(ctx.config.printers.map((p) => [p.id, driverFor(p, ctx)]));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runFarm(ctx: FarmContext, ai: AiProvider | null) {
  const { config, rules, log } = ctx;
  const runtime = path.resolve(config.paths.runtime);
  const data = path.resolve(config.paths.data);
  await mkdir(runtime, { recursive: true });
  await mkdir(data, { recursive: true });
  const portal = new PortalClient(config.portal.baseUrl, config.portal.farmToken);
  const slicer = new OrcaSlicer(config.slicer);
  const drivers = makeDrivers(ctx);
  const store = new FarmStore(path.join(data, 'farm.sqlite'));
  // Printers a demo added from the portal; farm.yaml wins if an id is in both.
  const added = store.addedPrinters().filter((p) => !drivers.has(p.id));
  for (const p of added) drivers.set(p.id, driverFor(p, ctx));
  for (const d of drivers.values()) await d.connect();
  await sleep(5000); // let printers report their state before deciding anything
  // The arm (MATLAB) connects to this bridge on localhost (BUILD_SPEC 6.5).
  const bridge = new ArmBridge({
    log,
    mode: config.arm.mode,
    heartbeatTimeoutSeconds: config.arm.heartbeatTimeoutSeconds,
  });
  await bridge.listen(config.arm.bridgeHost, config.arm.bridgePort);
  const coordinator = new CycleCoordinator({
    bridge,
    store,
    portal,
    log,
    coolBedC: config.cycle.coolBedC,
    maxAttempts: config.cycle.maxAttempts,
    requireDemoConfirm: config.cycle.requireDemoConfirm,
    maxPartHeightMm: rules.maxHeightMm,
  });
  const dispatcher = new Dispatcher({
    portal,
    printers: [
      ...config.printers.map((p) => ({
        id: p.id,
        name: p.name,
        armEnabled: p.armEnabled,
        useAms: p.useAms,
      })),
      ...added.map((p) => ({
        id: p.id,
        name: p.name,
        armEnabled: p.armEnabled,
        useAms: p.useAms,
        removable: true,
      })),
    ],
    drivers,
    makeDriver: (p) => driverFor(p, ctx),
    store,
    rules,
    slicer,
    orient: {
      max: config.slicer.orientationCandidates,
      minFaceAreaMm2: config.slicer.minFaceAreaMm2,
    },
    runtimeDir: runtime,
    log,
    startTimeoutMs: config.dispatch.startTimeoutSeconds * 1000,
    coordinator,
  });
  dispatcher.init();
  await mkdir(path.resolve(config.tv.framesDir), { recursive: true });
  await startTv({
    host: config.tv.host,
    port: config.tv.port,
    framesDir: config.tv.framesDir,
    snapshot: () =>
      tvSnapshot({
        printers: dispatcher.snapshot(),
        arm: { ...coordinator.status(), cycleId: bridge.status().cycleId },
        queuedNumbers: dispatcher.lastQueued,
      }),
  });
  log.info(
    {
      tv: `http://${config.tv.host}:${config.tv.port}/tv`,
      armBridge: `${config.arm.bridgeHost}:${config.arm.bridgePort}`,
      armMode: config.arm.mode,
    },
    'arm bridge and TV ready'
  );
  const worker = new CheckWorker({
    portal,
    slicer,
    rules,
    runtimeDir: runtime,
    orientationCandidates: config.slicer.orientationCandidates,
    minFaceAreaMm2: config.slicer.minFaceAreaMm2,
    supportPenaltySecondsPerGram: config.slicer.supportPenaltySecondsPerGram,
    log,
    ai,
    concurrency: config.slicer.concurrency,
  });
  let stopping = false;
  const loop = async (name: string, step: () => Promise<unknown>) => {
    while (!stopping) {
      try {
        await step();
      } catch (error) {
        log.warn({ loop: name, err: (error as Error).message }, 'loop step failed; retrying');
      }
      await sleep(config.portal.pollSeconds * 1000);
    }
  };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info('farm stopping');
    for (const d of drivers.values()) await d.disconnect().catch(() => undefined);
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log.info(
    { portal: config.portal.baseUrl, printers: config.printers.map((p) => `${p.id}:${p.driver}`) },
    'farm started'
  );
  await Promise.all([
    loop('checks', () => worker.runOnce()),
    loop('printers', () => dispatcher.tick()),
  ]);
}

/**
 * Connect to one real printer, show its state, slice a test cube with the lab profile,
 * and print it only after a typed confirmation that the plate is empty.
 */
export async function printerSmoke(ctx: FarmContext, printerId: string | undefined) {
  const { config, log } = ctx;
  const p = config.printers.find((x) => x.id === printerId);
  if (!p)
    throw new Error(
      `Usage: npm run farm -- printer-smoke <printer id>  (ids: ${config.printers.map((x) => x.id).join(', ')})`
    );
  if (p.driver !== 'bambu') throw new Error(`${p.id} is a simulated printer.`);
  const driver = new BambuDriver({
    id: p.id,
    host: p.host,
    serial: p.serial,
    accessCode: p.accessCode,
    log,
  });
  driver.onState((s) =>
    console.log(
      `[${p.id}] ${s.online ? 'online' : 'offline'} ${s.gcodeState ?? '?'} ${s.progressPct ?? '-'}% bed ${s.bedTempC ?? '?'}°C nozzle ${s.nozzleTempC ?? '?'}°C ${s.errors.join(' ')}`
    )
  );
  await driver.connect();
  await sleep(10_000);
  const state = driver.state();
  if (!state.online)
    throw new Error(
      'No state from the printer in 10 s. Check host, serial, access code, LAN-only and Developer Mode (VERIFY.md).'
    );
  if (!['IDLE', 'FINISH'].includes(state.gcodeState ?? ''))
    throw new Error(`The printer is ${state.gcodeState}; it must be idle.`);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'printer-smoke-'));
  const cube = path.join(dir, 'smoke-cube.stl');
  await writeFile(cube, await readFile(path.join('fixtures', 'stl', 'cube-20mm.stl')));
  const sliced = await new OrcaSlicer(config.slicer).slice(cube, {
    autoOrient: false,
    workDir: dir,
    logFile: path.join(dir, 'slice.log'),
  });
  if (!sliced.ok || !sliced.bytes) throw new Error(`Slicing the test cube failed: ${sliced.error}`);
  const file = path.join(dir, 'smoke-cube.gcode.3mf');
  await writeFile(file, sliced.bytes);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `Print a 20 mm test cube on ${p.name}? The plate must be EMPTY and CLEAN. Type PRINT to continue: `
  );
  rl.close();
  if (answer.trim() !== 'PRINT') {
    console.log('Cancelled.');
    return driver.disconnect();
  }
  await driver.upload(file, 'smoke-cube.gcode.3mf');
  await driver.startPrint('smoke-cube.gcode.3mf', { jobName: 'smoke-cube', useAms: p.useAms });
  console.log('Started. Following until FINISH or FAILED (Ctrl+C stops following, not the print).');
  for (;;) {
    await sleep(5000);
    const s = driver.state();
    if (s.gcodeState === 'FINISH' || s.gcodeState === 'FAILED') {
      console.log(`Done: ${s.gcodeState}. Record the result in VERIFY.md.`);
      return driver.disconnect();
    }
  }
}
