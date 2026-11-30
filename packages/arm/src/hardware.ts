// Builds the real Hardware for the controller from config/arm.json and the
// calibration in data/arm/. The arm only moves when ALL of these hold:
// servo.enabled is true, every servo answers, the URDF loads, a park pose exists,
// the farm says "active", and the printer's plate frame and photo pose exist.
// Otherwise it only watches and refuses clearing cycles with needs_demo.
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@print-farm/shared';
import { ArmDriver, runStrokes } from './arm-driver.ts';
import { FfmpegCamera, type Camera } from './camera.ts';
import {
  armCalibrationSchema,
  printerCalibrationSchema,
  printerFile,
  readJson,
  type ArmConfig,
  type PrinterCalibration,
} from './config.ts';
import type { Hardware } from './controller.ts';
import { decodePng } from './image.ts';
import { JointMap } from './joint-map.ts';
import { ArmModel, parseUrdf, toArm, type Mat4 } from './kinematics.ts';
import { drawOverlay, writeFrameAtomic } from './overlay.ts';
import { recordLook } from './recorder.ts';
import { NodeSerial } from './serial.ts';
import { ServoBus } from './servo-bus.ts';
import { detectParts, isClear, warpToPlate, type Mat3 } from './vision.ts';

export async function loadPrinterCalibrations(dataDir: string) {
  const out = new Map<string, PrinterCalibration>();
  const dir = path.join(dataDir, 'printers');
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const m = /^([a-z0-9-]+)\.json$/.exec(f);
    if (!m) continue;
    const cal = await readJson(path.join(dir, f), printerCalibrationSchema);
    if (cal) out.set(m[1]!, cal);
  }
  return out;
}

export function loadModel(cfg: ArmConfig) {
  return readFile(cfg.paths.urdf, 'utf8').then(
    (xml) =>
      new ArmModel(
        parseUrdf(xml),
        cfg.joints.map((j) => j.urdfJoint),
        cfg.tool
      )
  );
}

export async function openBus(cfg: ArmConfig) {
  if (!cfg.servo.port) throw new Error('Set servo.port in config/arm.json (e.g. COM3).');
  return new ServoBus(await NodeSerial.open(cfg.servo.port, cfg.servo.baud), cfg.servo.timeoutMs);
}

async function setUpMotion(cfg: ArmConfig, log: Logger) {
  if (!cfg.servo.enabled) {
    log.info('motion off: servo.enabled is false in config/arm.json');
    return null;
  }
  try {
    const model = await loadModel(cfg);
    const arm = await readJson(path.join(cfg.paths.data, 'arm.json'), armCalibrationSchema);
    if (!arm) throw new Error('no park pose (run: npm run arm -- calibrate-park)');
    const map = new JointMap(cfg.joints, cfg.servo.countsPerRev);
    const bus = await openBus(cfg);
    for (const id of map.ids) await bus.ping(id);
    await bus.setTorque(map.ids, true);
    const limits = map.limitsRad();
    const driver = new ArmDriver(
      bus,
      map,
      { ik: (p, seed) => model.ik(p, seed, limits), fk: (q) => model.fk(q) },
      cfg.servo,
      map.toRadians(arm.parkCounts)
    );
    await driver.sync();
    log.info({ servos: map.ids.length }, 'motion on');
    return { driver, model, map, bus, limits };
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'motion off');
    return null;
  }
}

export async function buildHardware(cfg: ArmConfig, log: Logger) {
  const cal = await loadPrinterCalibrations(cfg.paths.data);
  let camera: Camera | null = null;
  try {
    camera = new FfmpegCamera(cfg.camera);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'camera not set up; observe requests will fault');
  }
  const motion = await setUpMotion(cfg, log);
  const plateFrame = (printerId: string): Mat4 => {
    const T = cal.get(printerId)?.plateToArm;
    if (!T) throw new Error(`Printer ${printerId} has no plate frame (run calibrate-plate-frame).`);
    return T;
  };
  const references = new Map<string, ReturnType<typeof decodePng> | null>();
  const reference = async (printerId: string) => {
    if (!references.has(printerId)) {
      const f = printerFile(cfg.paths.data, printerId, '-reference.png');
      references.set(printerId, existsSync(f) ? decodePng(await readFile(f)) : null);
    }
    return references.get(printerId)!;
  };

  const hw: Hardware = {
    calibratedPrinters: [...cal].filter(([, c]) => c.H).map(([id]) => id),
    plateZ: (id) => (cal.get(id)?.plateToArm ? 0 : NaN),
    isClear: (parts) => isClear(parts, cfg.vision.minClearAreaMm2),

    async look(printerId) {
      if (!camera) throw new Error('No camera (set camera.device in config/arm.json).');
      const c = cal.get(printerId);
      if (!c?.H) throw new Error(`Printer ${printerId} is not calibrated (run calibrate-plate).`);
      if (motion) {
        if (!c.photoCounts) throw new Error(`Printer ${printerId} has no photo pose.`);
        motion.driver.usePrinter(plateFrame(printerId));
        await motion.driver.goPose(motion.map.toRadians(c.photoCounts), cfg.push.retractZMm);
      }
      const raw = await camera.snapshot();
      const top = warpToPlate(raw, c.H as Mat3, cfg.vision);
      const { parts, mask } = detectParts(top, await reference(printerId), cfg.vision);
      const id = `${printerId}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const dir = await recordLook(cfg.paths.cycles, id, 1, { raw, top, mask, parts });
      await writeFrameAtomic(
        drawOverlay(top, parts, [], [], cfg.vision.mmPerPx),
        cfg.paths.frames,
        printerId
      );
      return { parts, framePath: dir };
    },

    reachable(printerId, p) {
      if (!motion) return false;
      const T = cal.get(printerId)?.plateToArm;
      if (!T) return false;
      const seed = motion.driver.q ?? motion.driver.park;
      const r = motion.model.ik(toArm(T, p), seed, motion.limits);
      return r.ok && motion.map.withinLimits(r.q);
    },

    push: motion
      ? (printerId, strokes, shouldAbort) => {
          motion.driver.usePrinter(plateFrame(printerId));
          return runStrokes(
            strokes,
            cfg.push,
            (p, v, a) => motion.driver.moveTo(p, v, a),
            shouldAbort
          );
        }
      : null,

    retract: motion
      ? async (printerId) => {
          if (cal.get(printerId)?.plateToArm) motion.driver.usePrinter(plateFrame(printerId));
          await motion.driver.goPark(cfg.push.retractZMm);
        }
      : null,
  };
  return { hw, close: async () => motion?.bus.port.close() };
}
