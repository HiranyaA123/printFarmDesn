# Things to verify

Everything here is a guess, a placeholder or an unconfirmed protocol detail. Each item says how to check it. Tick it off (and record the answer) when confirmed. Keys in backticks match the config files and are checked by the test suite.

## People and policy

- [ ] **Cloudflare Tunnel allowed on the lab network** (`publicBaseUrl`). Ask UNSW IT whether running `cloudflared` on the lab mini PC is allowed, and get a hostname (a domain or subdomain on a Cloudflare account). If not allowed: host the portal on a small cloud server instead (BUILD_SPEC 12.2 fallback).
- [ ] **Tunnel setup (once IT agrees).** Install `cloudflared` on the mini PC as a service, route the hostname to `http://127.0.0.1:8080`, set `publicBaseUrl` to that hostname and `NODE_ENV=production` (secure cookies). Check: the site loads from a phone on mobile data, and `/api/farm/*` still rejects requests without the farm token.
- [ ] **Load.** `npm run load-test` (2026-11-30, laptop): 60 teams × 2 uploads of 5 MB in 1.7 s, then everyone refreshing: no errors, pages 15–50 ms. Re-run it on the mini PC itself. Disk: about 5.6 MB per upload, so plan for a few GB over a term. **Checking speed** is the real limit: measure `npm run load-test -- --slice <a typical student part>.stl` on the mini PC, and raise `slicer.concurrency` (one check per two CPU cores) if the backlog before a deadline would be too long.
- [ ] **Course settings before term** (demo portal → Settings, BUILD_SPEC 12.15): the collection place and window, the course deadlines, the design tips (the starter tips are generic: replace or extend them with the course's own), and the most copies per upload (10 by default).
- [ ] **Ready-by estimates** use 5 minutes to start a plate and 20 to cool and clear it (`START_MINUTES`, `CLEAR_MINUTES` in `packages/shared/src/course.ts`). After a week of real printing, compare a few estimates with when parts really reached the shelf and adjust.
- [ ] **Fair queue** (teams take turns): confirm with the course convenor that this is the order they want, rather than first approved, first printed.
- [ ] **Active print limit.** Each team can have at most 10 prints in progress (`MAX_ACTIVE_JOBS_PER_TEAM` in the portal). Confirm with the course convenor.
- [x] **Student notifications:** decided 2026-11-30: no emails. Teams see a "What's new" panel when they sign in (BUILD_SPEC 12.11).
- [ ] **Rule limits** from the course convenor: `maxHeightMm` (must stay below the bed park clearance), `maxPrintMinutes`, `maxFilamentG`, `maxSupportShare`.
- [ ] **AI check approval** from UNSW before `ai.enabled` is turned on.
- [ ] **UNSW logo** in the website header (BUILD_SPEC 12.13): check with the course convenor or UNSW Brand that a course tool may show it, then put the official file in `packages/portal/src/web/public/brand/` (RUNBOOK "Branding"). Until then the header shows plain text.
- [ ] **Backup second copy** (`backup.mirror`): pick where it goes (USB drive, network share, or a staff-only OneDrive folder), set it, and after the first night check `runtime/logs/supervisor.log` and that a restore from it works (RUNBOOK "Restore from a backup").

## Slicer and printers

- [x] `executable` on the laptop: OrcaSlicer 2.5.2 from the official Windows installer at `C:/Program Files/OrcaSlicer/orca-slicer.exe` (the Microsoft Store copy was removed so it can't auto-update mid-term; checked 2026-11-28). Results were identical to the Store build. Keep this version for the term; update only between terms, then re-run `npm test`.
- [ ] `executable` on the mini PC (Ubuntu): probably the AppImage or Flatpak; set the full path once installed.
- [x] **Lab slicer profiles.** Imported on 2026-11-28 from `lab-p1s.3mf` with `npm run farm -- import-profiles`: Bambu Lab P1S 0.4 nozzle, 0.20mm Standard @BBL X1C, Bambu PLA Basic. A test part checks fine with them. (OrcaSlicer 2.5.x keeps Bambu presets in packed `.opc` files the command line can't read, which is why the profiles come from a saved project.) To change them, save a new project and import it again.
- [ ] **End G-code that parks the bed** at a fixed height for the arm: not in the imported profile yet. It goes in the printer profile's machine end G-code once the arm's reach to the plate is known.
- [ ] Compare `npm run farm -- check <part>.stl` with the OrcaSlicer app for one real part: print time and grams should be close (M1 acceptance).
- [ ] `concurrency` (slicer): checks run at the same time, now 2 (BUILD_SPEC 12.13). On the mini PC, time a deadline-sized batch with `npm run load-test -- --slice <part>.stl`; use about one check per two CPU cores, and lower it if printing or the website slow down while checks run.
- [ ] `supportPenaltySecondsPerGram`: the k in score = time + k × support grams. Tune on real parts.
- [ ] `minFaceAreaMm2`: smallest flat face (mm²) tried as a base for an orientation candidate. Tune on real parts so tiny facets aren't tried.
- [ ] Support feature labels: `;TYPE:Support` and `;TYPE:Support interface` are confirmed in OrcaSlicer 2.5.2 output with normal supports. Tree supports (`tree(auto)`) also use `;TYPE:Support` in 2.5.2 (checked).
- [ ] `--allow-rotations`: OrcaSlicer 2.5.2 can rotate a part on the plate to fit it diagonally. Not used (a 300 mm part is refused). Decide whether diagonal parts are acceptable for the arm.
- [ ] `useAms`: AMS or external spool on each P1S.
- [ ] `coolBedC`: bed temperature at which parts release and the arm may start. Measure in Phase 0.
- [ ] `exclusions`: the P1S front-left no-print zone (18 × 28 mm was used by the old site). Check against the P1S machine profile's excluded area in OrcaSlicer / Bambu Studio.
- [x] OrcaSlicer CLI flags in BUILD_SPEC 6.1 work on 2.5.2: `--datadir`, `--load-settings "a;b"`, `--load-filaments`, `--orient 0|1`, `--arrange 1`, `--ensure-on-bed`, `--slice 0`, `--export-3mf`. `--help` prints nothing on Windows; errors appear on stdout. Output keys `prediction` (s) and `weight` (g) in `Metadata/slice_info.config`, `Metadata/plate_1.gcode`, `Metadata/plate_1.png` and `Metadata/plate_1.json` confirmed (fixture in `fixtures/gcode3mf/`). The layer-change G-code key is `layer_change_gcode`.
- [ ] **Add-printer guide** (demo portal): the P1S screen menu names it gives (IP address and LAN access code under Settings → Network next to LAN Only Mode; Developer Mode there too; serial number under Settings → Device). Check on a real P1S with current firmware and fix the wording in `AddPrinter` (DemoApp.tsx).
- [ ] Every Bambu LAN protocol detail in BUILD_SPEC 6.3 (MQTT topics, `gcode_state` values, FTPS upload, `project_file` URL form), on a real P1S in LAN-only Mode with Developer Mode on.

## Print settings teams can choose

- [ ] `studentSettings` in rules.yaml: the lab decides which layer heights, wall counts, infill range and patterns, top/bottom layer ranges, support types and ironing teams may pick, and the recommended defaults. The values now are a reasonable starting point for a 0.4 mm nozzle.
- [x] OrcaSlicer 2.5.2 accepts every offered infill pattern (grid, gyroid, cubic, honeycomb, triangles, lightning, line, rectilinear, crosshatch, adaptivecubic), `tree(auto)` and `normal(auto)` supports, and `top` ironing; each was sliced and changed the result. Unknown values are silently ignored, so the farm checks the sliced file.
- [ ] Per-part settings on one shared plate. For now the farm only combines jobs whose settings are identical; mixing settings on one plate needs per-object settings in a multi-part OrcaSlicer plate, which the CLI path has not been checked for.

## Plate layout

- [ ] `partSpacingMm`: room between neighbouring parts for brim and supports. Check two parts at this spacing don't fuse their brims.
- [ ] `flexZone`: the flexer is a passive catch that peels one plate corner when the bed goes down past it (BUILD_SPEC 12.14, `PLATE_CLEARING_PLAN.md`). Once it is built and tested, set:
  - `corner` – which corner of the plate it acts on (seen from the front of the printer). This is the corner where the plate overhangs the bed and the frame has room (measurements 5 and 6 below).
  - `widthMm`, `depthMm` – the size of the zone where only small parts may go.
  - `maxPartFootprintMm`, `maxPartHeightMm` – the biggest part allowed inside the zone.
  - Check: print a plate with a part at the size limit inside the zone and confirm the flexer releases it and the arm can push it.
  - Also confirm whether the flexer hardware itself covers any of the plate (if so, add it to `exclusions`).

## Plate clearing: P1S measurements (BUILD_SPEC 12.14)

Measure one P1S with the door off, cold, plate in place. These numbers feed the P1S model, the reach check and the catch design. How to measure each one: `PLATE_CLEARING_PLAN.md` section 4.

- [ ] Front of the frame to the plate's front edge and back edge.
- [ ] Front opening: width, height, and its bottom edge's height above the table.
- [ ] Plate height above the table with the bed at the top and at the bottom of its travel.
- [ ] Toolhead parked at the back: its lowest point above the plate at the clearing park height.
- [ ] Where the plate overhangs the heated bed (front tab, corners), how far, and the gap under it.
- [ ] Free space at each corner between the bed edge and the frame or walls, with the bed at the bottom.
- [ ] Plate type and thickness.
- [ ] Force to lift a front corner of the plate 20 mm off the bed.
- [ ] Force to push cooled PLA parts (below 30 °C) off the plate at their base: small, medium and large footprints. Over about 6 N means the arm needs the flexer to loosen the part first.
- [ ] Bench layout: where the arm sits relative to each printer, the table heights, and where the ramp goes.
- [ ] FarmLoop Stage 1 bender and bed clips (MakerWorld model 1776315) fit a P1S and the bed travels its full height without rubbing. Then find the bend distance and speed by test, starting small, with no Z skipping or plate scratches over 20 bends.
- [ ] Gaps from the plate's left, right and back edges to the frame with the bed at about Z 180, and what is in them (lead screws, guide rods, heater cable): for the clearing bay walls (PLATE_CLEARING_PLAN.md section 3).
- [ ] The front opening's bottom edge relative to the plate surface at Z 160, 180 and 200, then `clearing.parkZMm`: a bed height where the plate is above that edge, below every print (over Z 160) and above the bender.
- [ ] Clearing bay fitted: on 10 test plates every part leaves by the front onto the ramp, none goes over or past a wall, and the bed never touches the walls.
- [ ] The P1S accepts a slow Z move to the bottom of travel (Z 256) from end G-code, and the plate re-seats flat on its pins after a flex (20 times in a row).
- [ ] The arm's reach figures in BUILD_SPEC 12.14 use the vendor torque ratings (STS3095 22.5 kg·cm rated, 95 stall; STS3215 12 V 10 rated, 30 stall) and the wrist zero at mid-range. Rerun the reach check after the wrist zero is re-recorded.

## Tear-away tags (`tag` in rules.yaml)

All values are placeholders: `layerHeightMm`, `layers`, `charHeightMm`, `strokeMm`, `borderMm`, `gapMm`, `bridgeWidthMm`, `bridgeLayers`, `notchWidthMm`, `notchLayers`, `overlapMm`.

How to check, on one test plate with several parts and tags:

- [ ] The cut-through team code (e.g. `4L`) is readable after printing.
- [ ] Each tag stays attached when the part is pushed down the ramp and dropped from about 1 m onto a hard floor (try 5 parts).
- [ ] Each tag snaps off with a firm twist by hand, or cuts with flush cutters, and leaves no mark worse than a small nub on the part's bottom edge.
- [ ] The notch fuses only with the part's outer wall (`overlapMm` below one line width, about 0.42 mm) and doesn't spoil the part's first layer.
- [ ] The slicer prints the 0.8 mm notch at all (some slicer settings drop features narrower than one line). Check the layer-1 preview.

## Arm and vision

The arm and vision code is TypeScript in `packages/arm` (BUILD_SPEC 12.10; it was MATLAB until 2026-11-28). Its settings are in `config/arm.json`, its calibration in `data/arm/`. Run its tests with `npm test`; setup commands are listed by `npm run arm -- help`.

- [ ] **ffmpeg** on the laptop and the mini PC (it grabs camera frames): install it, then set `camera.ffmpeg` to its full path if it isn't on PATH.
- [ ] **Arm servos.** The owner confirmed (2026-11-28) the arm is an exact copy of the AM-ARM200 **follower**. From github.com/liyiteng/AM-ARM (README and `am-arm200/bom.md`): 7 servos on a Waveshare Bus Servo Adapter (A), 12 V 4 A supply. IDs 1–3 (shoulder_pan, shoulder_lift, elbow_flex) are Feetech **STS3095**; IDs 4–7 (wrist_flex, wrist_yaw, wrist_roll, gripper) are Feetech **STS3215 (12 V, 1/345)**. `servo-bus.ts` speaks the Feetech STS protocol as written in Feetech's official SDK (github.com/ftservo/FTServo_Python). Check with `npm run arm -- servo-check` (nothing moves):
  - [x] every servo answers on its ID, at `servo.baud` 1,000,000, on `servo.port` COM3 (CH343 USB serial): checked 2026-11-28 (MATLAB version of the check); IDs 1–7 all answered;
  - [x] model numbers: IDs 1–3 report **2569** (STS3095), IDs 4–7 report **777** (STS3215);
  - [x] the same check with the TypeScript driver (2026-11-29): all 7 answered with the same model numbers, 30–38 °C, 12.1–12.2 V.
  - [ ] `servo.countsPerRev` 4096: every position read was inside 0–4095 (990 to 3110), which fits, but still no datasheet;
  - [x] temperature reads 30–39 at room temperature, so it is °C; voltage reads 121–122 on the 12 V supply, so it is 0.1 V units (12.2 V);
  - the STS3095 gear ratio (README says 1/399, bom.md says 1/345; it doesn't change the software).
- [ ] **Servo motion numbers** in `config/arm.json` (all placeholders): `servo.stepSpeedRaw`, `servo.poseSpeedRaw`, `servo.accRaw` (Feetech raw units), `servo.toleranceCounts`, `servo.stepTimeoutSeconds`, `servo.poseTimeoutSeconds`, `servo.maxTempC`, `servo.stepMm`, `servo.liftSpeedMmS`. Start slow.
- [x] **Joint direction and safe range** (`joints` in `config/arm.json`): measured by hand on 2026-11-28 (raw results in `data/arm/joints-measured.json`). Two adjustments: wrist_roll's lower limit raised from 11 to 150 (away from the 0/4095 wrap), gripper's lower limit lowered to 1641 so "closed" (1646) is inside it. Directions: pan 1, lift −1, elbow −1, wrist_flex 1, yaw 1, roll −1 (gripper not needed).
- [ ] **Wrist zero must be re-recorded.** With the recorded wrist_flex zero (3106) the arm model can't point the gripper down anywhere, because the whole measured wrist range sits on one side of it. With the zero at mid-range (about 2005) every test point in front of the arm is reachable. So the wrist was most likely bent, not straight, when the zero pose was recorded. Redo it with the gripper in a straight line with the forearm: `npm run arm -- calibrate-joints zero wrist_flex`, then `npm run arm -- apply-joints`. The other joints' zeros match the folded model pose.
- [ ] **First powered test:** each joint moves the way the model says when commanded (slowly, dry run, arm held clear).
- [x] **Park pose:** taught 2026-11-28 (`data/arm/arm.json`, raw counts), slightly unfolded from zero; wrist_flex is within about 1° of its range end.
- [x] **Arm model:** `packages/arm/urdf/am-arm200.urdf` from the AM-ARM repo (Apache-2.0), downloaded 2026-11-28; joint names match `joints[].urdfJoint`. Its joint limits are exporter placeholders (±3.14 rad), so the real limits are the `joints` ranges. The forward kinematics match a hand calculation of the zero pose.
- [ ] **Pusher tool.** What the arm pushes with (held in the gripper, or bolted on), and where its tip is: `tool.parentLink`, `tool.offsetMm` (from the fixed jaw's frame), `tool.downAxis` (the tool axis that must point straight down; `[0, 0, 1]` is along the gripper) and `tool.gripperRad` (the held gripper position).
- [ ] **Photo pose, plate view and plate frame** per printer: `calibrate-photo-pose`, `calibrate-plate` (click the four plate corners), `capture-reference`, `calibrate-plate-frame` (touch three plate points with the pusher tip; the plate surface becomes z = 0). A printer without a plate frame can never be pushed.
- [ ] **Camera.** Model and mounting (`camera.device`, `camera.width`, `camera.height`); fixed exposure and white balance, set in the camera's own settings app (Windows) or with `v4l2-ctl` (Linux), because ffmpeg can't set them reliably; a fixed light so the empty-plate reference stays valid.
- [ ] **Lens distortion.** The MATLAB version corrected it; the TypeScript version doesn't (BUILD_SPEC 12.10). Check detections near the plate edges against a ruler; add a correction only if they are off by more than a few mm.
- [ ] **Vision thresholds** in `config/arm.json`: `vision.diffThreshold`, `vision.brightThreshold`, `vision.minBlobAreaMm2`, `vision.minClearAreaMm2` (residue smaller than this counts as clear). Tune on frames recorded in Phase 2 (`runtime/cycles/`).
- [ ] **Push stroke numbers** in `config/arm.json`: `push.pusherWidthMm`, `push.safeMarginMm`, `push.startMarginMm`, `push.pushClearanceMm` (1–2 mm), `push.overshootMm`, `push.pushSpeedMmS`, `push.moveSpeedMmS`, and the `workspace` box. First run with `push.dryRunLiftMm: 20` so every stroke passes 20 mm above the plate.
- [ ] `push.retractZMm` (170): how high the pusher lifts above the plate before any joint move to park or the photo pose. Must clear the tallest allowed part (`maxHeightMm` 150) and the printer's frame; check the path in a dry run.
- [ ] **E-stop, guard and risk assessment** before `servo.enabled: true` (the arm can then move to its photo pose) and before `arm.mode: active` (it can then push) (BUILD_SPEC 9, M8).
