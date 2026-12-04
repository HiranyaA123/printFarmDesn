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
- Look at the **alerts** at the top of the demo portal: printers offline or in error, failed prints, plates waiting for a demo, jobs waiting for approval for over 2 hours, a print that won't slice onto a plate, a backup that failed or is late, or the farm not reporting.
- **Approve or reject** waiting jobs. Each print is one row with its time, plastic, height and warning tags (AI flagged, **No supports**, team-picked orientation, custom settings, a note); **Approve** and **Reject** work straight from the row. Open a row to see the views, the orientations the farm tried, the checks and the AI notes.
- **Something wrong with the settings** (e.g. an overhang and no supports)? Open the row and use **Turn on supports and re-check**, **Let the farm choose the orientation**, or **Change other settings…**. The farm checks it again (usually under a minute) and it comes back to Approvals. The team sees what you changed. The same fix is in **All prints** for failed or approved-but-waiting prints.
- When a print finishes, take the parts off (or check the arm's result), then press **Plate cleared**. Only press it when the plate really is empty and clean: the next print starts on it automatically.
- Put the parts on the shelf; when a team collects, press **Collected**. The **Ready shelf** lists the oldest first and marks parts left longer than the collection window as **Overdue**; an alert names those teams.
- **Many clean prints waiting?** **Approve N with no warnings** (top of Approvals) approves every print with no warning tags in one go. Prints with any warning or a team note still need opening.
- The box at the top of Approvals shows how long the print queue is and whether it should be done before the coming deadlines. If prints may be late, turn more printers on, or tell the teams.

## Settings (demo portal → Settings)

Change these whenever you need; teams see them the next time a page loads. Each save is in the activity log.

- **Where teams collect their parts**, how many hours they have (48 by default) and an optional note (e.g. opening hours). Set the place before term starts: until then teams are told to ask a demo.
- **Course deadlines:** name and date. Teams see the next one and are warned when a print may not be ready in time.
- **Design tips:** what teams see under **Design tips**. Edit, reorder or remove the starter tips and add the course's own. Pick a picture for each tip.
- **Most copies per upload** (1–20; 10 by default).
- **Practice team for lectures:** see below.

### Showing the upload in a lecture

1. Choose **Practice team (never printed)** in the team list and set a PIN, as a student would.
2. Upload a part. It is checked like a real one, and you can approve it, but it is never printed and never counted.
3. After the lecture: Settings → **Clear the practice team now**. This deletes its PIN and prints. Real teams are not touched.

The opening animation (the morphing wing being printed) plays once per browser session. To show it again, add `?intro` to the address, e.g. `https://<site>/?intro`.

### Usage for the course team

**Teams & usage** lists every team's uploads, prints done, parts, failures, rejections, plastic and print hours. Sort by any column, or **Download CSV** for a spreadsheet. Finished prints count once; the practice team is left out.

## When something goes wrong

| What you see                              | What to do                                                                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A printer shows **error** or **offline**  | Look at the printer's screen. Fix it there (filament, nozzle, door). Once it is idle with an empty plate, press **Plate cleared**.                                                       |
| A print **failed**                        | Clear the plate. Each job on that plate is marked failed; requeue the ones that should be printed again from **All prints** (fix their settings there first if needed).                  |
| **Needs demo** on a plate                 | The arm couldn't clear it (or isn't allowed to yet). Clear it by hand, then **Plate cleared**.                                                                                           |
| A job is stuck in **checking**            | The farm retries a crashed check twice, then sends it back to the team. If many are stuck, restart the farm.                                                                             |
| **Print #N would not slice onto a plate** | The rest of the queue keeps printing; the farm retries that one less and less often. Open it in **All prints** and fix its settings (or ask the team to change the model), or cancel it. |
| **The last backup had a problem**         | Read the reason. "The drive is not connected": plug the backup drive back in; the next night's backup catches up. Anything else: run `npm run backup` and read what it says.             |
| Website down                              | Restart `npm run portal`. Check the tunnel service (`cloudflared`) is running.                                                                                                           |
| Team forgot its PIN                       | Demo portal → **Teams & usage** → **Reset PIN**. The next visitor for that team sets a new one.                                                                                          |
| Arm in **FAULT** or **ESTOP**             | The farm stops sending it work. Fix the cause, release the e-stop, restart `npm run arm`.                                                                                                |
| The TV shows no camera image              | The arm program isn't running or the camera isn't connected. Printing carries on without it.                                                                                             |

## Adding a printer

Demo portal → **Printers** → **+ Add printer** walks you through it in four steps; **Next** says what is still missing.

1. **Get the printer ready** (at the printer): power and lab Wi-Fi, LAN Only Mode and Developer Mode on, microSD card in, filament loaded and an empty plate. Ask whoever runs the lab router to give it a fixed IP address.
2. **Copy three details** from the printer screen: IP address, serial number, LAN access code.
3. **Name it** (e.g. P1S 4; write the name on the printer too), and say whether it has an AMS and whether the arm clears it.
4. **Check and add.** It appears within a few seconds as **Plate not clear**; check the plate is empty and press **Plate cleared**. No restart needed. Then approve a small test print and watch the first layers before students use it.

Printers can also be listed in `config/farm.yaml` (serial and access code in `.env`), and `npm run farm -- printer-smoke <id>` test-prints a cube on one of those. They can be turned off from the portal but only removed by editing the file.

**Out of service:** **Turn off** on a printer card stops new prints and offline alerts (a running print carries on). **Turn back on** when it's fixed. A printer added from the portal can be **Removed** once it's turned off and its plate is clear.

## Branding

The header shows the UNSW logo, "Print Farm" and "DESN1000 · Morphing Wing". The logo file isn't included: once its use on this site is approved under UNSW's brand rules, save the official file as `packages/portal/src/web/public/brand/unsw-logo.svg` (or `unsw-logo.png`) and run `npm run portal:build`. Until then the header shows the words "UNSW Sydney".

## Firmware and software updates

Don't update printer firmware, OrcaSlicer or ffmpeg during term: a change can break the LAN protocol or slicing. Update between terms, then run `npm run check` and one `printer-smoke` before students use it.

## Backups

`npm run backup` is safe while everything is running. In `backups/`:

- `jobs/`: every job's files. Each night only new or changed files are copied, and nothing is deleted from it, so each model is stored once.
- `<time>/`: both databases and the arm's calibration from that night. The newest 14 are kept (`backup.keep` in `config/farm.yaml`).

**Nightly:** `npm start` runs it every night at 02:00 by itself (see `runtime/logs/supervisor.log` for each result).

**A second copy on another disk** (do this once): one dead disk on the mini PC must not lose a term's work. Set `backup.mirror` in `config/farm.yaml` to a folder on a USB drive (e.g. `E:arm-backups`), a network share, or a OneDrive folder that only the course staff can see, then restart `npm start`. Each night writes the same layout there too. The copies there have **printer access codes blanked**: after restoring from it, re-enter the codes (remove and re-add printers added from the portal; for farm.yaml printers they are in `.env`, which is not backed up: keep a copy of `.env` somewhere safe and private).

If a backup fails, or none has run for 36 hours, demos see an alert. If the mirror drive is unplugged, the backup on the mini PC still runs.

### Restore from a backup

1. Stop the website and the farm.
2. Rename `data/` to `data-broken/` (keep it until the restore works).
3. Create `data/portal/` and `data/farm/`.
4. Copy from the newest dated folder in `backups/` (or the mirror): `portal.sqlite` to `data/portal/`, `farm.sqlite` to `data/farm/`, and `arm/` (if there) to `data/arm/`. Then copy `backups/jobs` to `data/portal/jobs`. (A dated folder from before 2026-12-04 has its own `jobs` folder inside: use that one.)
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
