// npm run arm                    the arm controller (connects to the farm's bridge)
// npm run arm -- <command> ...   setup commands (see the list below)
import { createLogger } from '@print-farm/shared';
import {
  applyJoints,
  calibrateJoints,
  calibratePark,
  calibratePhotoPose,
  calibratePlate,
  calibratePlateFrame,
  captureReference,
  servoCheck,
} from './calibrate.ts';
import { loadArmConfig, type ArmConfig } from './config.ts';
import { Controller } from './controller.ts';
import { buildHardware } from './hardware.ts';
import { FarmLink } from './link.ts';

async function run(cfg: ArmConfig) {
  const log = createLogger('arm');
  const { hw, close } = await buildHardware(cfg, log);
  log.info({ printers: hw.calibratedPrinters, motion: !!hw.push }, 'arm controller starting');
  let ctl!: Controller;
  const link = new FarmLink(cfg.farm.host, cfg.farm.port, (m) => ctl.receive(m));
  ctl = new Controller(cfg, link, hw);
  // Heartbeats keep flowing while a cycle runs (step() is busy awaiting it).
  const beat = setInterval(() => ctl.heartbeat(), 250);
  let stopping = false;
  process.on('SIGINT', async () => {
    if (stopping) process.exit(1);
    stopping = true;
    clearInterval(beat);
    link.close();
    await close();
    process.exit(0);
  });
  log.info(`farm bridge ${cfg.farm.host}:${cfg.farm.port}; Ctrl+C to stop`);
  for (;;) {
    await ctl.step();
    await new Promise((r) => setTimeout(r, 40));
  }
}

const HELP = `Commands (npm run arm -- <command>):
  (none)                                   run the arm controller
  servo-check                              read every servo (nothing moves)
  calibrate-joints ranges|zero|directions [joint]
  apply-joints                             copy the measured joints into config/arm.json
  calibrate-park                           the resting pose between cycles
  calibrate-photo-pose <printer>           camera pose above a printer's plate
  calibrate-plate <printer>                click the plate corners on a camera frame
  capture-reference <printer>              photo of the empty, clean plate
  calibrate-plate-frame <printer>          touch three plate points with the pusher
Several commands switch the motors off so you can move the arm by hand: HOLD THE ARM when asked.`;

const [command, a, b] = process.argv.slice(2);
const need = (v: string | undefined, what: string) => {
  if (!v) throw new Error(`Usage: npm run arm -- ${command} <${what}>`);
  return v;
};
try {
  const cfg = loadArmConfig();
  switch (command) {
    case undefined:
    case 'run':
      await run(cfg);
      break;
    case 'servo-check':
      await servoCheck(cfg);
      break;
    case 'calibrate-joints':
      await calibrateJoints(cfg, need(a, 'ranges|zero|directions'), b);
      break;
    case 'apply-joints':
      await applyJoints(cfg);
      break;
    case 'calibrate-park':
      await calibratePark(cfg);
      break;
    case 'calibrate-photo-pose':
      await calibratePhotoPose(cfg, need(a, 'printer id'));
      break;
    case 'calibrate-plate':
      await calibratePlate(cfg, need(a, 'printer id'));
      break;
    case 'capture-reference':
      await captureReference(cfg, need(a, 'printer id'));
      break;
    case 'calibrate-plate-frame':
      await calibratePlateFrame(cfg, need(a, 'printer id'));
      break;
    default:
      console.log(HELP);
      process.exitCode = command === 'help' ? 0 : 1;
  }
} catch (err) {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
}
