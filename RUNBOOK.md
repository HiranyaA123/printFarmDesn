# Runbook

For the demos and whoever looks after the farm mini PC. Commands run in a terminal in the `print-farm` folder.

## Start and stop

Normally nothing needs starting: the mini PC starts everything at boot (`npm run install-service`, done once). To run it by hand, in the `print-farm` folder:

```sh
npm start
```

This starts the website, the farm (checks, plates, printers, the TV page at `http://<mini PC>:8090/tv`) and the arm, in that order. If one of them stops, it is restarted within a minute. **Ctrl+C** stops all three (the arm first). Stopping never stops a print that is already running on a printer.

- **Is everything running?** Open `runtime/supervisor.json`: each part shows `running` and how many times it has restarted. A part restarting again and again has a problem: read its log in `runtime/logs/` (`portal.log`, `farm.log`, `arm.log`).
- **Windows service:** `schtasks /Run /TN "DESN1000 Print Farm"` starts it, `schtasks /End /TN "DESN1000 Print Farm"` stops it. On Linux: `sudo systemctl start|stop|status print-farm`.

After a restart the farm treats any plate it isn't sure about as **not clear**. Check each printer and press **Plate cleared** on the demo portal for the empty ones.

After changing anything under `packages/portal/src/web`, run `npm run portal:build`, then restart.

## Daily

- Sign in at `/demo/` with the shared `demo` login and your own name.
- Look at the **alerts** at the top of the demo portal: printers offline or in error, failed prints, plates waiting for a demo, jobs waiting for approval for over 2 hours, or the farm not reporting.
- **Approve or reject** waiting jobs. The card shows the team, the chosen orientation, print time, filament and the team's print settings.
- When a print finishes, take the parts off (or check the arm's result), then press **Plate cleared**. Only press it when the plate really is empty and clean: the next print starts on it automatically.
- Put the parts on the shelf; when a team collects, press **Collected**.

## When something goes wrong

| What you see                             | What to do                                                                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| A printer shows **error** or **offline** | Look at the printer's screen. Fix it there (filament, nozzle, door). Once it is idle with an empty plate, press **Plate cleared**. |
| A print **failed**                       | Clear the plate. Each job on that plate is marked failed; requeue the ones that should be printed again from **All jobs**.         |
| **Needs demo** on a plate                | The arm couldn't clear it (or isn't allowed to yet). Clear it by hand, then **Plate cleared**.                                     |
| A job is stuck in **checking**           | The farm retries a crashed check twice, then sends it back to the team. If many are stuck, restart the farm.                       |
| Website down                             | Restart `npm run portal`. Check the tunnel service (`cloudflared`) is running.                                                     |
| Team forgot its PIN                      | Demo portal → **Teams** → reset the PIN. The next visitor for that team sets a new one.                                            |
| Arm in **FAULT** or **ESTOP**            | The farm stops sending it work. Fix the cause, release the e-stop, restart `npm run arm`.                                          |
| The TV shows no camera image             | The arm program isn't running or the camera isn't connected. Printing carries on without it.                                       |

## Adding a printer

1. On the printer: LAN-only Mode on, Developer Mode on, microSD card in. Note its IP address, serial number and access code.
2. Give it a fixed IP on the printer router.
3. Add it to `config/farm.yaml` under `printers` (copy an existing entry, new `id` such as `p2`), with `serial: ${P2_SERIAL}` and `accessCode: ${P2_ACCESS_CODE}`.
4. Add `P2_SERIAL` and `P2_ACCESS_CODE` to `.env`.
5. Run `npm run farm -- printer-smoke p2` with an empty plate and watch the first test print.
6. Restart the farm.

## Firmware and software updates

Don't update printer firmware, OrcaSlicer or ffmpeg during term: a change can break the LAN protocol or slicing. Update between terms, then run `npm run check` and one `printer-smoke` before students use it.

## Backups

`npm run backup` writes `backups/<time>/` with both databases and every job's files, and keeps the newest 14. It is safe while everything is running.

**Nightly:** `npm start` runs it every night at 02:00 by itself (see `runtime/logs/supervisor.log` for each result). Once a week, copy the newest backup folder to another disk or the uni's storage.

### Restore from a backup

1. Stop the website and the farm.
2. Rename `data/` to `data-broken/` (keep it until the restore works).
3. Create `data/portal/` and `data/farm/`.
4. Copy from the backup folder: `portal.sqlite` to `data/portal/`, `farm.sqlite` to `data/farm/`, and the `jobs` folder to `data/portal/jobs`.
5. Start the website and the farm. Every printer comes back as not clear: check each one and press **Plate cleared**.

## Setting up the arm (once)

Commands run in the `print-farm` folder. Several switch the servos' torque off so you can move the arm by hand: **hold the arm** when asked, or it drops. Torque comes back on (holding the arm where it is) before each command finishes, also on Ctrl+C.

1. Plug in the servo adapter and the 12 V supply. Copy `config/arm.example.json` to `config/arm.json` and set `servo.port` (Device Manager → Ports, e.g. `COM3`). Close any other program using that port.
2. `npm run arm -- servo-check`: every servo should answer with its ID, position and temperature. Nothing moves.
3. `npm run arm -- calibrate-joints ranges`, then `zero`, then `directions` (redo one joint by adding its name, e.g. `calibrate-joints zero wrist_flex`). Then `npm run arm -- apply-joints` copies the results into `config/arm.json`.
4. `npm run arm -- calibrate-park`: the pose the arm rests in between cycles.

Only after the e-stop, guard and risk assessment are done: set `servo.enabled` to `true`. The arm can then go to its photo pose; it pushes only once the farm's `arm.mode` is `active`. Start with `push.dryRunLiftMm: 20` so every push passes 20 mm above the plate.

## Calibrating a printer for the arm and camera

Do this for each printer, and again when the camera, the arm or the printer has moved, or detections look wrong on the TV. Set `camera.device` in `config/arm.json` first (on Windows, list cameras with `ffmpeg -list_devices true -f dshow -i dummy`).

1. `npm run arm -- calibrate-photo-pose p1`: move the camera above the plate by hand.
2. `npm run arm -- calibrate-plate p1`: open the page it prints and click the four plate corners (arm at the photo pose).
3. `npm run arm -- capture-reference p1` with the plate empty and clean and the lights on.
4. `npm run arm -- calibrate-plate-frame p1`: touch the pusher tip on three plate points with the bed at its park height.

Restart `npm run arm` afterwards.
