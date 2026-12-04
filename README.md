# DESN1000 Print Farm

Software for an automated 3D-print farm for DESN1000 at UNSW. Teams upload STL files on a website; the farm checks and slices each model, combines parts from several teams onto shared plates with tear-away team tags, prints them on Bambu Lab P1S printers, and a robot arm clears finished plates.

- **Spec:** [BUILD_SPEC.md](BUILD_SPEC.md) (section 12 holds the latest decisions).
- **Working rules:** [CLAUDE.md](CLAUDE.md).
- **Open questions and placeholders:** [VERIFY.md](VERIFY.md).

## Layout

| Path                | What it is                                                                    |
| ------------------- | ----------------------------------------------------------------------------- |
| `packages/shared`   | Types, zod schemas, the job state machine, config loading, logging            |
| `packages/portal`   | The website: team and demo portals, uploads, farm API (from M3)               |
| `packages/farm`     | The farm program: checks, slicing, plates, printers, arm bridge, TV (from M1) |
| `packages/arm`      | Arm and vision: servos, kinematics, camera, plate vision, cycle (TypeScript)  |
| `config/`           | Example configs; copy `*.example.yaml` to `*.yaml`                            |
| `data/`, `runtime/` | Models, photos, databases and logs on the mini PC (not in Git)                |

## Setup

Requires Node.js 22 or newer (developed on 24).

```sh
npm install
copy .env.example .env          # then fill in the secrets
copy config\farm.example.yaml config\farm.yaml
copy config\portal.example.yaml config\portal.yaml
npm run check
```

## Run everything (mini PC)

```sh
npm start                    # website, farm and arm; restarts any that stops; nightly backup at 02:00
npm run install-service      # once: start it at boot (Windows Task Scheduler; on Linux it prints a systemd unit)
```

`npm start` only starts the parts whose config exists (`config/portal.yaml`, `config/farm.yaml`, `config/arm.json`). Logs are in `runtime/logs/`, and `runtime/supervisor.json` shows what is running and how often it restarted. Options: `--only portal,farm`, `--without arm`, `--fake-arm cleared1` (a stand-in arm, for demos), `--backup-at 03:30`, `--no-backup`.

**Local preview** (what was shown on 2026-11-30): `config/portal.yaml` with `authMode: dev` (one-click test sign-in), `config/farm.yaml` with three `driver: sim` printers, then `npm start -- --fake-arm cleared1` and `npx tsx tools/seed-demo.ts` to add example prints through the real checks. Switch `authMode` back to `pin` and put the real printers back before students use it.

**Load test:** `npm run load-test` runs a deadline rush (60 teams, 2 uploads each) against a throw-away copy of the website; add `-- --slice <part>.stl` to time a real check too.

## Run the website

```sh
npm run portal:build     # build the React pages (after any change under packages/portal/src/web)
npm run portal           # http://127.0.0.1:8080 (team portal) and /demo/ (demo portal)
```

- **Teams** pick their stream and team from the dropdown. The first person for a team sets its six-digit PIN; teammates sign in with it. A demo can reset a forgotten PIN under **Teams**.
- **Queue and deadlines:** teams take turns in the print queue. Each print shows its place and a "ready by about…" estimate, and a warning if it may miss a course deadline. Teams can ask for several copies of a part in one upload, and read **Design tips** before uploading. Ready prints say where and by when to collect.
- **Demo Settings page:** where to collect, course deadlines, design tips, most copies per upload, and the practice team for lectures (RUNBOOK "Settings"). **Teams & usage** has every team's totals and a CSV download.
- **Updates:** teams aren't emailed. When they sign in, a **What's new** panel lists what happened to their prints since they last pressed **Mark as read**.
- **Print settings**: when uploading, a team picks layer height, walls, infill amount and pattern, top/bottom layers, supports and ironing, starting from the lab's recommended settings. The allowed values are in `config/rules.yaml` → `studentSettings`; temperatures, speeds and everything else stay as the lab's profile.
- **Demos** use `/demo/` with the shared `demo` login (password `DEMO_PASSWORD` in `.env`) and type their own name, which goes in the activity log.
- Models, previews and photos are stored in `data/portal/jobs/<jobId>/`; the database `data/portal/portal.sqlite` holds metadata only.
- The portal listens on `127.0.0.1` only. Students reach it through a Cloudflare Tunnel on the same machine (see VERIFY.md).
- For development, `authMode: dev` in `config/portal.yaml` adds one-click "test team" and "test demo" buttons (refused in production).

## Model checks (farm)

The farm checks each upload with OrcaSlicer: mesh checks (closed solid, millimetre units), then it slices "auto" plus up to three flat-face orientations, measures time, filament and support material from the sliced G-code, scores them (`time + k × support grams`) and applies the rules in `config/rules.yaml`.

```sh
npm run farm -- import-profiles lab-p1s.3mf     # once: the lab's OrcaSlicer settings (see VERIFY.md)
npm run farm -- check fixtures/stl/bridge-overhang.stl   # check one file and print the report
npm run farm -- check-worker                    # check uploads from the website as they arrive
```

OrcaSlicer 2.5.2 must be installed (the official installer puts it at `C:/Program Files/OrcaSlicer/orca-slicer.exe`; set `slicer.executable` if it's elsewhere). Each slice takes about a second for small parts. Until the lab's profiles are imported, `fixtures/orca-probe/` is a minimal generic profile for development only: its times and grams are not the lab's.

### Try the whole flow before printers are connected

`tools/fake-farm.ts` stands in for the rest of the farm through the real farm API. It "checks" each upload (measures it and makes up slicer numbers) unless `--no-check` is given, and with `--print` runs approved prints on two simulated printers in about 20 seconds, then waits for a demo to press **Plate cleared**.

```sh
npm run farm -- check-worker              # real checks with OrcaSlicer
npm run fake-farm -- --print --no-check   # simulated printers
```

Never run the fake farm against a portal holding real students' jobs.

## Run the farm

```sh
npm run farm -- run          # checks, plates, printers, arm bridge and the TV page
```

- Printers come from `config/farm.yaml`. `driver: sim` simulates a printer (about `dispatch.simPrintSeconds` per plate), so the whole flow works with no hardware; `driver: bambu` talks to a real P1S over LAN (unconfirmed details are in VERIFY.md).
- Approved jobs with identical print settings are packed onto one plate, each with its tear-away team tag; parts only go in the flexer zone when they're small enough (`config/rules.yaml`).
- A printer never starts unless its plate is known to be clear: a demo pressed **Plate cleared**, or (later) the arm cleared it and a demo confirmed.
- **TV page:** `http://<mini PC>:8090/tv` shows printers, the queue (job numbers only) and the camera frames.
- **First contact with a real printer:** `npm run farm -- printer-smoke p1` (asks you to type PRINT before it starts).

## Arm and camera

The arm and vision code is TypeScript in `packages/arm` (it was MATLAB until 2026-11-28; BUILD_SPEC 12.10). It runs as its own program and connects to the farm on `127.0.0.1:7071`. Settings are in `config/arm.json` (copy `config/arm.example.json`), calibration in `data/arm/`. Camera frames come from **ffmpeg**, which must be installed.

```sh
npm run arm                  # the arm controller
npm run arm -- help          # setup commands: servo-check, calibrate-joints, calibrate-park, ...
```

The arm only moves once it is set up (RUNBOOK.md "Setting up the arm") and `servo.enabled` is true. Until then it only watches: it answers camera checks and refuses every clearing cycle, so demos clear plates. `tools/fake-arm.ts` stands in for the arm when testing the farm: `npx tsx tools/fake-arm.ts --scenario cleared3`.

## Backups

`npm run backup` copies both databases (safely, while running) and every job's files to `backups/<time>/`, keeping the newest 14. Schedule it nightly; see [RUNBOOK.md](RUNBOOK.md).

## Status

| Milestone          | State                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0 Scaffold        | Done                                                                                                                                                                                                                                                                                                                                    |
| M3 Portal          | Done: team PIN login, shared demo login, uploads with 3D preview, print settings, team and demo pages, alerts, farm API, activity log                                                                                                                                                                                                   |
| M1 Checks          | Done with OrcaSlicer 2.5.2. Waiting on the lab's profile project (`import-profiles`) and one comparison with the OrcaSlicer app                                                                                                                                                                                                         |
| M2 AI check        | Built and tested with a mock; off until UNSW approves and an API key is set                                                                                                                                                                                                                                                             |
| M4 Printers/plates | Built and tested with simulated printers: plate planner, flexer zone, tags, dispatcher and interlock. The Bambu driver is written but unconfirmed on a real P1S (`printer-smoke`)                                                                                                                                                       |
| M5 End to end      | Done with simulated printers and real OrcaSlicer: upload → check → approve → plate → print → Plate cleared → ready. Backups done                                                                                                                                                                                                        |
| M6 Arm bridge, TV  | Done: TCP bridge, cycle coordinator (advisory and active), TV page; tested with the fake arm                                                                                                                                                                                                                                            |
| M7 Vision          | Written and tested on synthetic plate photos: plate view, compare with the empty plate, blobs in mm, TV overlay, dataset recorder, click-the-corners calibration. Needs ffmpeg, the camera and calibration                                                                                                                              |
| M8 Arm motion      | Written and tested against a simulated servo bus and the real AM-ARM200 model: Feetech servo driver, joint limits, IK, straight-line moves with abort, stall/overheat/overload stops, retract after every cycle. Joints calibrated on the real arm; the wrist zero needs redoing, then the pusher tool, plate frames and a slow dry run |
| M9–M10             | Pilot and handover: [RUNBOOK.md](RUNBOOK.md) written; the rest needs the lab                                                                                                                                                                                                                                                            |
