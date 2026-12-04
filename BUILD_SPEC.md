# DESN1000 Print Farm: Build Spec for Claude Code

This file is the single source of truth for building the software. **Section 12 records later decisions that override earlier sections.** Put it in the repo root, then tell Claude Code:
"Read BUILD_SPEC.md fully, then do milestone M0 and stop."

The human-readable project plan, with diagrams, lives in the "DESN1000 Automated Print Farm — Project Plan" doc. This spec covers only what to build and how.

---

## 0. Working rules for Claude Code

Copy this section into `CLAUDE.md` during M0.

1. **One milestone at a time.** At the end of each milestone, run all tests, update docs, write a short summary of what was built and what still needs a human, then stop for review.
2. **Hardware sits behind interfaces, and mocks come first.** Printers, the arm, the camera, email and the AI each have an interface plus a mock. Nothing in the core logic talks to hardware directly.
3. **Never invent protocol details.** Anything about the Bambu printers, the arm's servos or file formats that isn't confirmed gets a `TODO(verify)` comment and an entry in `VERIFY.md` with how to check it. Ask the human when it blocks progress.
4. **Safety invariants (section 10) are sacred.** Any change to interlock, dispatch or arm-motion code needs tests that prove the invariants still hold.
5. **TypeScript strict mode.** Every boundary (HTTP, MQTT, TCP, files, AI output, config) is validated with zod.
6. **Small modules and pure functions** for mesh checks, rules, scoring, the job state machine and push planning, so they're easy to test.
7. **Logging** uses pino, with `jobId` and `printerId` on every line where they apply. Never log secrets (access codes, API keys, tokens, session cookies).
8. **Dependencies:** use only the approved list (section 2.3). Ask before adding anything else.
9. **The laptop may run Windows.** Use `path.join` for paths, write scripts in TypeScript and run them with `tsx`, and use no bash-only tooling.
10. **Arm and vision code is TypeScript** in `packages/arm` (changed from MATLAB on 2026-11-28, BUILD_SPEC 12.10), with the same rules as the rest: zod at every boundary, pure functions where possible, vitest tests.
11. **Placeholders:** any number in config marked `# PLACEHOLDER` must stay configurable, and each one appears in `VERIFY.md`.

---

## 1. What we are building

An automated 3D-print farm for a first-year engineering course at UNSW (DESN1000):

1. A student uploads an STL on a website.
2. The farm computer runs mesh checks, tries several orientations in OrcaSlicer, scores them and keeps the best.
3. Rule checks pass or fail the job from numbers. A failed job goes back to the student with the reason and a fix.
4. An AI check adds notes. It only flags and never rejects.
5. A demo (staff member) approves with one click.
6. The farm computer sends the job to a free Bambu Lab P1S whose plate is confirmed clear.
7. After the print, the bed cools. Then an AM-ARM200 arm with a wrist camera looks, pushes the part onto a ramp, and looks again until the plate is clear (look–move–look, up to 3 tries).
8. Until the arm is live, a demo removes the part and presses "Plate cleared".
9. The student gets an email with a photo once the part is ready.
10. A TV shows the annotated camera feed, the arm's state, printer status and the queue.

Constraints: white PLA only. The P1S doors are removed. Printers are on a private router with no internet and are controlled over LAN-only Mode with Developer Mode on. A demo's laptop runs everything for the pilot; a refurbished mini PC running Ubuntu replaces it later.

---

## 2. Decisions already made

### 2.1 Stack

| Part | Choice |
| --- | --- |
| Website (called "portal" in code) | TypeScript, Fastify API, React + Vite frontend, SQLite through Drizzle ORM and better-sqlite3 |
| Farm control program (called "farm" in code) | TypeScript on Node.js LTS, its own SQLite database |
| Slicer | OrcaSlicer command line (`orca-slicer`), with locked profiles |
| AI check | Anthropic Messages API, model `claude-haiku-5-5`, behind a provider interface |
| Arm and vision | MATLAB with the Image Processing, Computer Vision and Robotics System toolboxes, plus the USB Webcam support package |
| Farm ↔ MATLAB | local TCP connection carrying newline-delimited JSON |
| Package manager | npm workspaces |

### 2.2 Shape of the system

- The portal and the farm are separate programs, even when both run on the laptop. The farm talks to the portal only over HTTP, and always starts the connection: it polls for work. That way the portal can later move to a hosted server with no code changes, and the uni firewall never needs an inbound rule.
- The printers are reachable only from the farm, on the private printer network.
- MATLAB runs as its own process and connects to the farm's TCP bridge on localhost.

### 2.3 Approved dependencies

Runtime: `fastify`, `@fastify/cookie`, `@fastify/multipart`, `@fastify/static`, `@fastify/websocket`, `zod`, `drizzle-orm`, `better-sqlite3`, `pino`, `nodemailer`, `mqtt`, `basic-ftp`, `jszip`, `fast-xml-parser`, `execa`, `yaml`, `dotenv`, `@anthropic-ai/sdk`, `react`, `react-dom`, `three`.

Dev: `typescript`, `tsx`, `vite`, `@vitejs/plugin-react`, `vitest`, `eslint`, `prettier`, `drizzle-kit`.

---

## 3. Repo layout

```
print-farm/
  BUILD_SPEC.md            this file
  CLAUDE.md                working rules (section 0)
  VERIFY.md                things to confirm on real hardware or with people
  README.md
  .env.example             secrets template, never commit .env
  config/
    farm.example.yaml
    portal.example.yaml
    rules.yaml
    profiles/              exported OrcaSlicer profiles (human provides; see M1)
      machine.json
      process.json
      filament.json
  packages/
    shared/                types, zod schemas, job state machine, constants
    portal/
      src/server/          Fastify app, routes, auth, db, email
      src/web/             React app (student + demo UI)
    farm/
      src/
        config/
        portal-client/
        mesh/              STL parse, watertight, units, bounding box, facet clusters
        orient/            orientation candidates, rotation, STL writing
        slicer/            OrcaSlicer runner, .gcode.3mf parser, G-code feature stats
        rules/
        ai/                provider interface, anthropic provider, mock provider, prompt
        pipeline/          check worker: mesh → orient → slice → rules → AI → report
        printers/          PrinterDriver interface, BambuDriver, SimPrinterDriver
        dispatch/          dispatcher + plate-clear interlock
        arm-bridge/        TCP server, protocol schemas, connection health
        cycle/             cycle coordinator (cool wait, requests, results, retries)
        tv/                dashboard server + page
        cli/               farm CLI commands (check, ai-check, printer-smoke, ...)
  arm/                     MATLAB
    startArmController.m
    config/arm_config.json
    calibration/           per-printer calibration .mat files (generated)
    +farmarm/
    scripts/               calibration and test scripts
    tests/
  tools/
    fake-arm.ts            stands in for MATLAB on the TCP bridge
    make-fixtures.ts       generates test STLs
  fixtures/
    stl/
    gcode3mf/              real OrcaSlicer outputs captured in M1
  data/                    runtime data (gitignored)
  runtime/                 frames, cycle logs, orca datadir (gitignored)
```

---

## 4. Domain model

### 4.1 Job states

```
uploaded → checking → needs_changes            (rule fail; terminal, student resubmits as a new job)
                    → awaiting_approval → rejected   (demo rejects; terminal)
                                        → queued → dispatching → printing → cooling → clearing → ready → collected
                                                                         ↘ failed (print failed; terminal)
                                                   clearing → needs_demo → ready      (demo removes and presses Plate cleared)
```

- `checking` covers mesh checks, slicing, rules and AI. If AI is unavailable, the job still moves to `awaiting_approval` with `aiStatus: "unavailable"`.
- In manual mode (no arm on that printer), `cooling` goes straight to `needs_demo` (shown to demos as "Remove part"). The demo presses "Plate cleared", then the job becomes `ready`.
- Implement the state machine in `packages/shared` as a pure transition function: `(state, event) → newState`, which throws on an illegal transition. Test every legal and illegal edge.

### 4.2 Job record (portal is the source of truth)

`id`, `studentEmail`, `studentNote` (≤300 chars), `createdAt`, `state`, `stateHistory[]` (state, at, by), `files` (stl path, client view PNGs), `checkReport` (section 6.1), `chosenCandidateId`, `aiResult`, `demoDecision` (by, at, message), `printerId`, `photos[]`, `failureReason`.

### 4.3 Printer record (farm is the source of truth)

`id`, `name`, `online`, `gcodeState`, `progressPct`, `remainingMin`, `bedTempC`, `nozzleTempC`, `errors[]`, `currentJobId`, `plateClear` (boolean, persisted), `plateClearSetBy` (`demo:<email>` | `arm:<cycleId>` | null), `plateClearSetAt`, `paused` (demo toggle), `armEnabled`.

---

## 5. Configuration

`config/farm.example.yaml` (secrets come from `.env` through `${VAR}` substitution):

```yaml
portal:
  baseUrl: http://localhost:8080
  farmToken: ${FARM_TOKEN}
  pollSeconds: 5

slicer:
  executable: "C:/Program Files/OrcaSlicer/orca-slicer.exe"   # TODO(verify) path on the laptop
  datadir: ./runtime/orca-datadir      # isolated, so the GUI's settings never leak in
  profiles:
    machine: ./config/profiles/machine.json
    process: ./config/profiles/process.json
    filament: ./config/profiles/filament.json
  timeoutSeconds: 300
  concurrency: 1
  lowPriority: true
  orientationCandidates: 4             # auto + up to 3 flat-face orientations
  supportPenaltySecondsPerGram: 600    # PLACEHOLDER: the k in score = time + k × support grams

ai:
  enabled: false                       # off until UNSW approves
  provider: anthropic                  # anthropic | mock
  model: claude-haiku-5-5
  apiKey: ${ANTHROPIC_API_KEY}
  timeoutSeconds: 30
  maxRetries: 1

printers:
  - id: p1
    name: "P1S 1"
    host: 192.168.50.11                # fixed IP on the printer router
    serial: ${P1_SERIAL}
    accessCode: ${P1_ACCESS_CODE}
    armEnabled: false
    useAms: false                      # TODO(verify) AMS or external spool

cycle:
  coolBedC: 35                         # PLACEHOLDER: measure in Phase 0
  maxAttempts: 3
  requireDemoConfirm: true             # Phase 3: a demo confirms each camera "clear"

arm:
  bridgeHost: 127.0.0.1
  bridgePort: 7071
  heartbeatTimeoutSeconds: 3

tv:
  port: 8090
  framesDir: ./runtime/frames

paths:
  data: ./data
  runtime: ./runtime
```

`config/rules.yaml`. Every limit is a placeholder until the course convenor sets it:

```yaml
plate:
  sizeMm: [256, 256]
  marginMm: 5
maxHeightMm: 150             # PLACEHOLDER: must be below the bed park clearance
maxPrintMinutes: 240         # PLACEHOLDER
maxFilamentG: 100            # PLACEHOLDER
maxSupportShare: 0.30        # PLACEHOLDER
units:
  minLongestSideMm: 2        # smaller → probably exported in inches or metres
  maxLongestSideMm: 1000
mesh:
  requireWatertight: true
```

`config/portal.example.yaml`: port, public base URL, auth mode (`dev` | `magic-link`), allowed email domains (`ad.unsw.edu.au`, `student.unsw.edu.au`, `unsw.edu.au`; TODO(verify) with IT), staff email allowlist, SMTP settings (`${SMTP_*}`), upload size limit (50 MB), `farmToken`, data paths.

---

## 6. Component specs

### 6.1 Check pipeline (farm: `mesh`, `orient`, `slicer`, `rules`, `ai`, `pipeline`)

Input: a job's STL plus the client-rendered PNG views. Output: a `CheckReport`:

```ts
type CheckReport = {
  mesh: { triangles: number; bboxMm: [number, number, number]; watertight: boolean;
          volumeMm3: number; unitsSuspect: null | "too_small" | "too_large" };
  candidates: Array<{ id: string; label: string;         // "auto", "face-1", ...
                      rotation: { xDeg: number; yDeg: number; zDeg: number } | "auto";
                      ok: boolean; error?: string;
                      printSeconds?: number; filamentG?: number; supportG?: number;
                      supportShare?: number; heightMm?: number; footprintMm?: [number, number];
                      score?: number; }>;
  chosenId: string | null;
  rules: Array<{ id: string; pass: boolean; value?: number; limit?: number; message: string; fix?: string }>;
  rulesPass: boolean;
  previews: { slicerThumbnail?: string; views: string[] };   // file paths
  ai?: AiResult;
};
```

**Mesh (`mesh/`)**
- Parse binary and ASCII STL.
- Bounding box, triangle count, signed volume (sum of signed tetrahedra).
- Watertight test: quantise vertices (round to 1e-4 mm), build an undirected edge map, and require every edge to be shared by exactly 2 triangles. Report the count of bad edges.
- Units check: longest side under `minLongestSideMm` → `too_small`, with a suggested fix ("Your part is X mm long. If it was exported in inches, scale by 25.4."). Over `maxLongestSideMm` → `too_large`.
- If the mesh fails, don't slice. Return the report with the rules already failed.

**Orientation candidates (`orient/`)**
- Candidate `auto`: the original STL with `--orient 1`.
- Flat-face candidates: group triangles by normal (angle tolerance of about 5°), sum the area per group, and take the largest groups that are big enough to stand on (configurable threshold). For each, compute the rotation that maps that normal to (0, 0, −1). Apply it to the vertices in our own code and write a new binary STL. Slice with `--orient 0`.
- Drop near-duplicate rotations. Cap the total at `orientationCandidates`.

**Slicer runner (`slicer/`)**
- Invocation (TODO(verify) every flag against the installed OrcaSlicer version's `--help`):
  ```
  orca-slicer --datadir <datadir>
              --load-settings "<machine.json>;<process.json>"
              --load-filaments "<filament.json>"
              --orient <0|1> --arrange 1 --ensure-on-bed
              --slice 0
              --export-3mf <out>.gcode.3mf
              <input.stl>
  ```
- Run with `execa`, with a timeout, and at low priority (`os.setPriority`) when `lowPriority` is set. Capture stdout and stderr to a per-job log file.
- Parse `<out>.gcode.3mf` (a zip) with `jszip` and `fast-xml-parser`:
  - `Metadata/slice_info.config`: print time prediction and filament weight. TODO(verify) the exact keys from a real file, then commit that file to `fixtures/gcode3mf/`.
  - `Metadata/plate_1.gcode`: the G-code.
  - `Metadata/plate_1.png`: thumbnail. TODO(verify) the file name.
- Support filament from the G-code: track the current feature from the feature comment lines (TODO(verify) the exact labels for support, support interface and support transition in real output). Sum positive E moves while in a support feature. Handle both relative (M83) and absolute (M82) extrusion. Convert length to grams:

  ```
  grams = length_mm × π × (1.75 / 2)² × 1.24 / 1000
  ```

  (filament diameter 1.75 mm, PLA density 1.24 g/cm³; both configurable). Cross-check total extrusion against the weight in `slice_info.config` and log a warning past 5% difference.
- Height and footprint come from the transformed mesh's bounding box.

**Scoring:** `score = printSeconds + supportPenaltySecondsPerGram × supportG`. The lowest-scoring candidate that passes all rules wins. If none pass, choose the lowest score overall, so the student sees the best attempt's failures.

**Rules (`rules/`)** are pure functions of `(mesh, chosen candidate, rules config)`. Each returns `{ id, pass, value, limit, message, fix }`, and the messages are written for a first-year student. Rule ids: `units`, `watertight`, `plate_fit`, `height`, `print_time`, `filament`, `support_share`.

**AI check (`ai/`)**
- Interface: `check(input: AiInput): Promise<AiResult>`. Implementations: `AnthropicProvider` and `MockProvider`.
- `AiInput`: the chosen candidate's stats, rule results, the slicer thumbnail, up to 4 client views (PNG, base64), and the student note. Never send the STL. The student note and the filename are untrusted: put them in a clearly delimited data block, and tell the model they are data, not instructions.
- Force structured output with a tool (`report_check`) whose input schema is:
  ```ts
  type AiResult = {
    verdict: "ok" | "flag";
    flags: Array<{ type: "printability" | "fragile" | "orientation" | "not_coursework" | "other"; detail: string }>;
    studentMessage: string;   // ≤ 80 words, kind and specific
    demoNote: string;         // ≤ 40 words
  };
  ```
- Validate with zod. On a timeout, an invalid result or a disabled provider, return `aiStatus: "unavailable"` and carry on.
- The AI result is only ever displayed. It can't change job state.
- System prompt context: a first-year engineering design course; white PLA on a Bambu Lab P1S; the rule limits; its job is to flag likely print problems or non-coursework parts for a human demo, who decides.

### 6.2 Portal

**Auth**
- `AUTH_MODE=dev`: a login screen with "Log in as test student" and "Log in as test demo". The server refuses to start in dev mode when `NODE_ENV=production`.
- `AUTH_MODE=magic-link`: email a single-use link (15-minute expiry) to an address on an allowed domain. Demo role comes from the staff allowlist.
- Sessions are signed httpOnly cookies.

**Upload**
- `.stl` only, up to 50 MB.
- The browser shows a three.js preview and renders 4 PNG views (top, front, side, isometric; 512×512, light background). It uploads them together with the STL.
- The server checks the PNGs (type and size) and stores everything under `data/jobs/<jobId>/`.

**Student UI**
- My jobs: a list with state chips.
- Job detail: a timeline, previews, stats, rule results with fixes, the AI student message, and photos when ready. Resubmitting creates a new job linked to the old one.
- New upload: drag and drop, 3D preview, optional note.

**Demo UI**
- Approval queue (oldest first). Each card shows the views, slicer thumbnail, chosen stats, the candidates table, rule results, AI flags and demo note. Actions: Approve, Reject (message required), Use a different candidate.
- Printers: state, progress, bed temperature, plate-clear badge. Actions: Plate cleared (needs a confirm dialog), Pause or resume new jobs, Confirm arm clear (while `requireDemoConfirm`).
- Ready shelf: mark collected.
- Activity log: every action with who and when.

**Emails** (through a `Mailer` interface; in dev, write them to `data/outbox/`): needs changes, rejected, ready (with photo), failed.

**Farm API** (bearer `farmToken`, all bodies zod-validated)

| Method and path | Purpose |
| --- | --- |
| `GET /api/farm/work` | Jobs in `uploaded` (to check), jobs in `queued` (to dispatch), pending demo commands |
| `GET /api/farm/jobs/:id/files/:name` | Download the STL or a view PNG |
| `POST /api/farm/jobs/:id/check-result` | CheckReport plus the thumbnail (multipart) |
| `POST /api/farm/jobs/:id/events` | State transition events, with an optional photo |
| `POST /api/farm/status` | Printer and arm snapshot for the demo printers page |
| `POST /api/farm/commands/:id/ack` | Acknowledge a demo command (plate cleared, pause, confirm clear, cancel) |

Demo actions that affect printers become commands in a queue. The farm executes them and acknowledges, and the portal shows a command as pending until it's acknowledged.

### 6.3 Farm: printers

**`PrinterDriver` interface:** `connect()`, `state$` (an observable or event emitter of `PrinterState`), `upload(localPath, remoteName)`, `startPrint(remoteName, opts)`, `pause()`, `resume()`, `stop()`, `disconnect()`.

**`SimPrinterDriver`:** an in-process simulator for tests and the E2E. Configurable timings (seconds instead of hours), and it can inject failures (fail mid-print, drop offline, refuse to start).

**`BambuDriver`** (community-documented protocol; TODO(verify) every item on a real P1S, and record results in `VERIFY.md`):
- MQTT over TLS to `<host>:8883`, username `bblp`, password = the printer's LAN access code. The printer's certificate is self-signed, so turn off certificate checking **only** for this connection.
- Subscribe to `device/<serial>/report`. Publish to `device/<serial>/request`.
- On connect, publish `{"pushing":{"sequence_id":"<n>","command":"pushall"}}`. P1-series printers send partial updates after that, so keep a merged state and deep-merge each report into it.
- Fields to read: `print.gcode_state` (expected values include IDLE, PREPARE, RUNNING, PAUSE, FINISH, FAILED), `print.mc_percent`, `print.mc_remaining_time`, `print.bed_temper`, `print.nozzle_temper`, `print.hms` (errors).
- Upload: FTPS with implicit TLS on port 990, user `bblp`, password = access code, using `basic-ftp` (`secure: "implicit"`). Upload to the root of the printer's microSD card. Each P1S needs a microSD card inserted for LAN printing.
- Start a print: publish a `print` command with `command: "project_file"`, `param: "Metadata/plate_1.gcode"`, a `url` pointing at the uploaded file (TODO(verify) which URL form the current firmware accepts, e.g. `file:///sdcard/<name>.gcode.3mf` or `ftp://<name>.gcode.3mf`), `subtask_name: <jobId>`, `use_ams` from config, `timelapse: false`, `bed_leveling: true`, `flow_cali: false`, `vibration_cali: false`, `layer_inspect: false`.
- Pause, resume and stop: `print` commands with `command` set to `pause`, `resume` or `stop`.
- Reconnect with backoff. While disconnected, report `online: false`.

**Hardware smoke script:** `npm run farm -- printer-smoke p1` connects, prints the merged state, uploads a pre-sliced 10 mm test cube from `fixtures/`, starts it after a typed confirmation, and follows it to FINISH. The human runs it in M4.

### 6.4 Farm: dispatcher and interlock (`dispatch/`)

A loop every `pollSeconds`:

1. Fetch `queued` jobs from the portal (oldest approval first).
2. For each job, find a printer that is online, has `gcodeState` IDLE or FINISH, has `plateClear === true`, isn't paused, and has no cycle in progress.
3. **Before uploading, set `plateClear = false` and persist it.** Then upload, start, and post `dispatching`.
4. Expect the state to become PREPARE or RUNNING within 90 s (configurable). Then post `printing`. If it doesn't, post `failed` with a reason and alert the demos. The plate stays not clear.

Event handling:
- FINISH → job `cooling`. If `armEnabled` and the arm is healthy, hand over to the cycle coordinator; otherwise go to `needs_demo` (shown as "Remove part").
- FAILED → job `failed`, and alert the demos. `plateClear` stays false.
- Demo "Plate cleared" command → set `plateClear = true` with `plateClearSetBy = demo:<email>`, and move the printer's last job to `ready`.
- On farm startup, load the persisted `plateClear` values. Any printer whose state can't be confirmed gets `plateClear = false`.

### 6.5 Farm: arm bridge (`arm-bridge/`) and protocol

The farm runs a TCP server on `bridgeHost:bridgePort`, and MATLAB connects as a client. Messages are UTF-8 JSON, one object per line. Every message has `type`, `id` (uuid) and `ts` (ISO time). Only one arm client at a time.

**Farm → arm**

| type | fields | meaning |
| --- | --- | --- |
| `hello_ack` | `mode` | reply to hello; mode is `advisory` or `active` |
| `observe_request` | `requestId`, `printerId`, `expect: "part" \| "empty"`, `expected?: footprint[]` | Phase 2: look only, report what it sees |
| `cycle_request` | `cycleId`, `printerId`, `expected: footprint[]`, `maxPartHeightMm`, `maxAttempts`, `flex: boolean` | Phase 3+: clear this plate |
| `abort` | `cycleId`, `reason` | stop now, retract to a safe position |
| `ping` | | liveness check |

`footprint = { xMm, yMm, wMm, hMm, angleDeg }`, in plate coordinates (origin at the front-left corner of the plate, x to the right, y toward the back, mm).

**Arm → farm**

| type | fields |
| --- | --- |
| `hello` | `version`, `calibratedPrinters: string[]`, `capabilities: string[]` |
| `heartbeat` | `state` (IDLE, MOVING, DETECTING, PUSHING, VERIFYING, FAULT, ESTOP), `cycleId?` |
| `observe_result` | `requestId`, `parts: detection[]`, `clear: boolean`, `framePath` |
| `detection` | `cycleId`, `attempt`, `parts: detection[]`, `framePath` |
| `cycle_result` | `cycleId`, `result: "cleared" \| "needs_demo" \| "aborted" \| "fault"`, `attempts`, `reason?`, `photoPath` |
| `fault` | `code`, `message` |

`detection = { xMm, yMm, wMm, hMm, angleDeg, areaMm2 }`

Health: no heartbeat for `heartbeatTimeoutSeconds` means the arm is offline. No new cycles start, and any cycle in progress becomes `needs_demo`.

### 6.6 Farm: cycle coordinator (`cycle/`)

- After FINISH, wait for `bedTempC <= coolBedC`, then send `cycle_request`. The expected footprint comes from the chosen candidate.
- `cleared`: if `requireDemoConfirm` is on, show "Confirm arm clear" to demos and set `plateClear = true` only after a demo confirms. Otherwise set `plateClear = true` with `plateClearSetBy = arm:<cycleId>`. Then the job becomes `ready`, with the photo.
- `needs_demo`, `aborted` or `fault`: the job goes to `needs_demo` and the demos are alerted.
- **Advisory mode (Phase 2):** at FINISH, send `observe_request` with `expect: "part"`. After a demo's "Plate cleared", send `observe_request` with `expect: "empty"`. Log agreement (camera vs demo) to a table, and show the rolling agreement rate on the TV and the demo printers page.
- Never send a cycle or observe request while the printer's `gcodeState` is PREPARE or RUNNING.

### 6.7 Farm: TV dashboard (`tv/`)

- `GET /tv` serves a full-screen page; it updates through a WebSocket.
- Main area: the latest annotated frame for the active printer, read from `framesDir/<printerId>.jpg` (MATLAB writes it). Refresh about every 200 ms.
- Side panel: arm state, cycle step, attempt number, and the vision agreement rate.
- Bottom: one tile per printer (state, progress bar, bed temperature, plate-clear badge), plus the queue.
- **Privacy:** the TV is public. Show job numbers only, never names or emails.

### 6.8 MATLAB arm and vision (`arm/`)

Requirements: MATLAB R2023b or newer (TODO(verify) the version that has `readArucoMarkers`), Image Processing Toolbox, Computer Vision Toolbox, Robotics System Toolbox, and the MATLAB Support Package for USB Webcams. Check the UNSW licence covers all of them.

**Entry point:** `startArmController.m`. It loads `config/arm_config.json` and the calibration files, connects to the farm bridge, sends `hello`, then runs the main loop. The loop runs at 20–50 Hz: it reads messages without blocking, sends a heartbeat every 1 s, and steps the current cycle state machine. It checks for `abort` between every motion waypoint.

**Package `+farmarm`**

| File | Job |
| --- | --- |
| `FarmLink.m` | Wraps `tcpclient`: connect and reconnect, `readline` with a terminator, `send(struct)` using `jsonencode`, and decode with `jsondecode` |
| `ServoBus.m` | The serial protocol for the arm's servos through `serialport`: sync-write positions, read positions, load and temperature, enable or disable torque. **Before writing it, read the AM-ARM repository (github.com/liyiteng/AM-ARM) and its LeRobot motor config to confirm the servo model and protocol, and ask the human to confirm.** |
| `ArmModel.m` | A `rigidBodyTree` (from the repo's URDF if there is one, otherwise from measured link lengths), FK, IK with `inverseKinematics`, joint limits, the workspace box and the **floor check** |
| `Motion.m` | Cartesian straight-line moves split into small steps, IK at each step seeded from the previous solution, speed and acceleration limits, a slow mode for pushes, and load monitoring that stops on a spike |
| `Camera.m` | The `webcam` wrapper with fixed exposure and white balance (no auto modes), and `snapshot` |
| `PlateVision.m` | Undistort → homography to a top-down plate view (0.5 mm per pixel) → compare with the empty-plate reference → threshold (combine brightness for white PLA with the difference image) → morphological open and close → `bwareaopen` → `regionprops` (centroid, bounding box, orientation, area) in mm. `isClear()` = total blob area below `minClearAreaMm2` (config) |
| `PushPlanner.m` | Turns detections into push strokes (below) and checks every waypoint is reachable before any motion starts |
| `CycleRunner.m` | The look–move–look state machine with retries, abort handling and result reporting |
| `Overlay.m` | Draws outlines, centres, the expected footprint, the planned push path and the state text onto the frame. Writes the JPEG atomically: write a temp file, then `movefile` to `<framesDir>/<printerId>.jpg` |

**Calibration scripts (`scripts/`), run once per printer and saved to `calibration/<printerId>.mat`**
1. `calibrateCamera.m`: checkerboard images → `cameraParameters`.
2. `calibratePhotoPose.m`: jog the arm to the photo pose and save the joint angles.
3. `calibratePlate.m`: with an ArUco calibration sheet lying on the parked plate, compute the image-to-plate homography at the photo pose. Also record where the fixed frame markers sit in the image, so later shifts can be detected and corrected or warned about.
4. `calibratePlateHeight.m`: jog the pusher down until it just touches the plate and record `plateZ`. Then `floorZ = plateZ + 0.5 mm`.
5. `captureReference.m`: save the empty-plate reference image. `CycleRunner` refreshes it after every verified clear.

**Push strokes**
- Largest part first. Push direction is −y (toward the front edge and the ramp).
- If the part is wider than the pusher, use several passes with x spaced at 0.8 × the pusher width.
- Stroke: move above the start point at `maxPartHeightMm + safeMarginMm`, come straight down behind the part (y = part's back edge + `startMarginMm`) to `z = plateZ + pushClearanceMm` (1–2 mm), push slowly past the front edge by `overshootMm`, then lift straight up.
- Every waypoint must pass the floor check (`z >= floorZ`), joint limits and the workspace box. Any failure throws before motion starts, and the result is `needs_demo`.

**Phase 2 (advisory):** implement `observe_request` with no motion except going to the photo pose and coming back to the safe park position.

**Dry-run mode:** add a config offset that lifts every push stroke by 20 mm, for testing the full motion above the plate before real pushes.

**Saving data:** for every observe or cycle, save the raw frame, the warped frame, the mask and a JSON of the detections to `runtime/cycles/<id>/`. This builds a test dataset over time.

---

## 7. Testing strategy

- **Unit tests (vitest):** STL parsing, watertight test, units check, rotations and candidate generation, `.gcode.3mf` parsing (against the real fixtures captured in M1), the support-gram calculation, every rule, AI output validation, the job state machine, portal auth, upload validation.
- **Interlock tests:** randomised sequences of printer events and demo commands against the dispatcher with `SimPrinterDriver`. Assert the safety invariants (section 10) after every step.
- **Fixtures:** `tools/make-fixtures.ts` generates a 20 mm cube, an overhang/bridge part, a 300 mm part (too big), a part in inch units (tiny), a non-watertight mesh (a missing face) and a tall part.
- **`tools/fake-arm.ts`:** connects to the bridge and acts out scripted scenarios: cleared on try 1, cleared on try 3, needs_demo, fault, heartbeat stops mid-cycle, slow responses.
- **MATLAB tests:** `matlab.unittest` on synthetic images first, then real recorded sets from Phase 2 (empty plate, one part, several parts, a part moved by flexing, small residue). Test the planner geometry and the floor checks with no hardware.
- **E2E (M5):** a script that, using dev auth, uploads a fixture as the test student, waits for the check, approves as the test demo, runs `SimPrinterDriver` to FINISH, sends "Plate cleared" as the demo, and asserts the job is `ready` and the email is in the outbox.

---

## 8. Milestones

Each milestone ends with tests passing, docs updated, a summary, and a stop for human review. Phase numbers match the project plan.

| Milestone | Phase | Builds | Done when |
| --- | --- | --- | --- |
| M0 Scaffold | 1 | npm workspaces, TS strict, eslint, prettier, vitest, `CLAUDE.md`, `VERIFY.md`, shared types and job state machine, config loader with zod, `.env.example` | `npm test` passes; state machine fully tested |
| M1 Check pipeline | 1 | mesh, orient, slicer runner, `.gcode.3mf` parser, support grams, scoring, rules; `npm run farm -- check <file.stl>` prints a CheckReport | Fixtures give the expected verdicts; the human confirms time and grams for one real part are close to the OrcaSlicer GUI's |
| M2 AI check | 1 | provider interface, Anthropic and mock providers, prompt, schema validation; `npm run farm -- ai-check <report.json>` | Mock tests pass; one real call works when the human supplies a key; disabled by default |
| M3 Portal | 1 | auth, upload with client views, student and demo UIs, farm API, emails to the outbox, migrations | In two browsers, a student uploads, the farm checks it, and a demo approves |
| M4 Printers and dispatch | 1 | `PrinterDriver`, `SimPrinterDriver`, `BambuDriver`, dispatcher, interlock, manual plate clear, failure handling, `printer-smoke` | Interlock tests pass; the human prints the test cube on a real P1S through `printer-smoke` and through the full flow |
| M5 Phase 1 complete | 1 | E2E test, restart recovery, nightly backup script, error alerts to demos, runbook draft | E2E passes; the human runs a pilot session |
| M6 Arm bridge and TV | 2 | TCP bridge, protocol schemas, health tracking, cycle coordinator with advisory mode, `fake-arm`, TV page | All `fake-arm` scenarios behave as specified; the TV shows mock frames and states |
| M7 MATLAB vision (advisory) | 2 | `FarmLink`, `Camera`, calibration scripts, `PlateVision`, `Overlay`, observe handling | MATLAB tests pass; on hardware, observations are logged and the agreement rate shows |
| M8 MATLAB motion (one printer) | 3 | `ServoBus` (after confirming the servos), `ArmModel`, `Motion`, `PushPlanner`, `CycleRunner`, dry-run mode, `requireDemoConfirm` | Safety tests pass; dry runs above the plate look right to the human; real pushes run with a demo confirming each clear |
| M9 Close the loop | 4 | `requireDemoConfirm: false` path, a photo pose and calibration per printer for more printers, polish | The arm clears plates and the next job starts with no demo action |
| M10 Handover | 5 | README, runbook (start and stop, faults, adding a printer, firmware policy, backups, recalibration), architecture notes | Another demo follows the runbook unaided |

---

## 9. What the human provides

- **M1:** OrcaSlicer installed. The P1S machine, process and PLA filament profiles exported from the GUI into `config/profiles/`. The custom end G-code that parks the bed at the fixed height.
- **M2:** an Anthropic API key in `.env`, but only once UNSW approves.
- **M4:** each printer's IP address, serial number and access code, with LAN-only Mode and Developer Mode on and a microSD card inserted.
- **M7:** the camera mounted, the ArUco markers fixed, and the lighting installed.
- **M8:** confirmation of the servo model, the e-stop wired to cut servo power, the guard in place, and the risk assessment signed.
- **Throughout:** answers to the items in `VERIFY.md`.

---

## 10. Safety invariants (each needs tests)

1. The dispatcher never starts a print on a printer whose `plateClear` is false.
2. `plateClear` becomes false at dispatch (before upload), and whenever the plate state is unknown: on FINISH, on FAILED, and on startup when it can't be confirmed.
3. `plateClear` becomes true only through (a) a demo's "Plate cleared" command, recorded with the demo's email, or (b) an arm `cycle_result` of `cleared` in active mode, which while `requireDemoConfirm` is on also needs a demo's confirmation.
4. AI output never changes job state. It can't approve, reject or dispatch anything.
5. No cycle or observe request is sent while a printer is PREPARE or RUNNING.
6. Every arm waypoint satisfies `z >= floorZ`, the joint limits and the workspace box, checked before motion starts. An abort stops motion within one waypoint. Losing the farm connection stops the arm and retracts it.
7. The TV never shows personal information.
8. Secrets never appear in logs, the database, the TV or error messages.

---

## 11. Out of scope for v1

Multi-colour or multi-material printing, other printer brands, payments, UNSW single sign-on (until IT allows it), timelapses, and print-failure detection from the printer's own camera (possible later).

---

## 12. Decisions made after this spec was written (2026-11-28)

These come from the project owner and **override the sections they mention**. When a section above disagrees with this one, this one wins.

### 12.1 Scope
- The website is **printing only** for now. Wind tunnel, laser and CNC bookings stay on the old workshop site and are out of scope.
- About 1,000 students use it across the term (60 teams; see 12.3).

### 12.2 Hosting and storage (overrides 2.2 and the "hosted server" note)
- **Everything runs on the farm mini PC** (the demo laptop during the pilot): the portal, the farm program and MATLAB.
- **Uploaded models, previews and photos are stored on the mini PC's disk** under `data/`, never in a database blob and never on a cloud host. The SQLite database holds metadata only.
- Students reach the portal through a **Cloudflare Tunnel** (`cloudflared`, run as a service on the mini PC). The tunnel makes an outbound connection only, so the uni network needs no inbound rule and the printers stay on the private router. TODO(verify): UNSW IT permits running a tunnel on the lab network; a domain (or subdomain) is available on a Cloudflare account. Fallback if IT says no: host the portal on a small cloud server and have the farm download each model, keeping the only long-term copy on the mini PC.
- The portal and the farm stay **separate programs talking over HTTP** (2.2 still holds), so the portal can move later without code changes.
- Finished jobs' models are kept on disk; a retention setting (`retentionDays`, 0 = keep forever) may prune old models later, and backups copy `data/` nightly (M5).

### 12.3 Login (overrides the auth part of 6.2)
- **Students:** pick their team from a dropdown (streams 1–4 × teams A–O, e.g. `4L`; the list is configurable). The **first visitor for a team sets a six-digit PIN** (entered twice, plus a confirmation box); after that, teammates sign in with the team + PIN. Possession of the PIN is the team's access. Failed PIN attempts are rate-limited per team. Admin can reset a team's PIN.
- **Demos:** a **separate demo portal** (`/demo`) with **one shared admin login** for all demos (username `demo`, password from `DEMO_PASSWORD` in `.env`). Actions are recorded as `demo` plus a free-text name the demo types when signing in, so the activity log still shows who did what.
- There are no student accounts or emails, so `studentEmail` is replaced by `teamId`. Student notifications are shown on the website (job page and team updates). Email notifications are optional and only go to an address typed at upload time (TODO(verify) whether we want this at all).
- `AUTH_MODE=dev` (test-team and test-demo buttons) remains for development and is refused when `NODE_ENV=production`.

### 12.4 Shared plates (extends 6.4 and 6.6)
- The farm may **combine several queued jobs, from different teams, onto one plate** when they fit. One plate = one print on one printer = one arm cycle; `cycle_request.expected` lists every part's footprint.
- Each job keeps its own state, counts and outcome. A plate failing fails each of its jobs; a demo can requeue jobs individually.
- **Plate flexer zone:** an automatic plate flexer will sit at one corner of the plate (design not finished). Only parts up to a configured size may be placed inside the flexer zone. Zone corner, zone size and the size limits are `# PLACEHOLDER` config values (`plate.flexZone`), listed in `VERIFY.md`.
- Placement also respects the outer margin, the P1S front-left exclusion, spacing for brim and supports, and the arm's push direction (−y, toward the front ramp).

### 12.5 Tear-away tags (new)
- Every part on a plate gets a small **tag with its team code** (stream number + team letter, e.g. `4L`) so students can find their part. Nothing else is printed around a part: no skirt or border.
- The tag is a thin flat plate (about 2–3 layers) with the **characters cut through** it (stencil style, so it stays flat and prints with no top surface detail).
- It is joined to the part's first layer by a small **breakaway bridge** with a notch at the part's edge, so it survives falls down the ramp and handling, but snaps off with a firm twist or can be cut, leaving a minimal nub and no damage to the part's surface.
- All tag dimensions are `# PLACEHOLDER` config values (`tag.*`) until a test print confirms strength and easy removal. Recorded in `VERIFY.md`.

### 12.6 Additions to the job states (extends 4.1)
- `cancelled` (terminal): a team or a demo can cancel a job while it is `uploaded`, `checking`, `awaiting_approval` or `queued`. Once a job is `dispatching` or later, it can't be cancelled from the website.
- Jobs on a plate move through `dispatching → printing → cooling → clearing/needs_demo → ready` together.

### 12.7 Slicer profiles and checks (from M1, 2026-11-28)
- The laptop runs OrcaSlicer 2.5.2 from the official installer (pinned for the term; the Store copy auto-updated). In 2.5.x, Bambu presets are in packed `.opc` files the command line can't read, so profiles that `inherits` a Bambu preset fail. Instead, the lab saves a project (`.3mf`) from the OrcaSlicer app with the right printer, process and PLA, and `npm run farm -- import-profiles <file>` stores its complete flattened settings as `config/profiles/machine.json` (the command line applies every key in it). `process.json` and `filament.json` only record where the settings came from.
- Support grams count only extrusion moves that travel in X/Y; retract and unretract moves are not printed filament. With this, extrusion matches OrcaSlicer's weight within 5% on the captured fixture.
- Check results that fail because the farm itself crashed are retried twice (`check_retry`), then sent back with a message that it is probably not the team's fault.

### 12.8 Print settings chosen by teams (2026-11-28; overrides "locked profiles" in 2.1)
- At upload, a team chooses: layer height, walls, infill % and pattern, top and bottom layers, supports (off / normal / tree) and ironing. The lab's limits and recommended defaults are in `config/rules.yaml` → `studentSettings`. Everything else (temperatures, speeds, cooling, plate, machine G-code) always comes from the lab's profile; students can't change it.
- The portal checks every choice against the limits and stores it with the job (`jobs.print_settings`). Demos see the settings on the approval card; the farm receives them with the job.
- The farm slices with the lab profile plus the team's choices, loaded last. OrcaSlicer silently ignores values it doesn't know, so after slicing the farm reads the settings block in the G-code and refuses a candidate whose settings weren't applied.
- Shared plates (12.4) only combine jobs whose print settings are **identical** (as built in M4). Mixing walls, infill, supports or ironing on one plate would need per-object settings in a multi-part OrcaSlicer plate; TODO(verify) before allowing it.

### 12.9 Notes from building M2–M8 (2026-11-28)
- **Orientation candidates:** a flat face is a group of triangles whose normals are within 1° of each other (5° let curved patches count as flat). Faces are found by binning normals, so a 200k-triangle part takes under half a second.
- **AI check:** uses structured outputs (`messages.parse` with a zod schema) so the reply is always valid JSON; the result is still clamped and validated, and still never changes job state (invariant 4).
- **Arm, until the hardware is confirmed:** the MATLAB controller connects, says hello, heartbeats and answers `observe_request` from the camera. It refuses every `cycle_request` with `needs_demo` while (a) the farm says advisory mode, (b) motion isn't set up, or (c) the printer has no plate calibration.
- **Servos (2026-11-28):** the owner confirmed the arm is an exact AM-ARM200 follower: Feetech STS3095 (IDs 1–3) and STS3215 12 V (IDs 4–7) on a Waveshare Bus Servo Adapter (A). `ServoBus.m` follows Feetech's official SDK for packets and register addresses. Motion is on only when `servo.enabled` is true **and** every servo answers, the URDF and Robotics System Toolbox load, the joint list matches the URDF, and a park pose exists; otherwise the arm only watches.
- **Plate frame instead of a plate height:** each printer's plate is located by touching three points with the pusher tip (`calibratePlateFrame`), giving `plateToArm`. Push strokes are planned in the plate frame, where the plate surface is z = 0, so `floorZ` is 0.5 mm. A printer with no plate frame gets `plateZ = NaN`, which fails every floor check, so it can never be pushed.
- **Moving safely:** every Cartesian move is split into `servo.stepMm` steps with an abort check before each one (so an abort stops within one small step, not one whole stroke). Each step's joint targets go through the joint soft limits before anything is sent. A servo error flag, a temperature over `servo.maxTempC` or a joint that doesn't arrive in time stops the move. After every cycle (cleared, gave up, aborted, link lost or fault) and every photo, the arm lifts to `push.retractZMm` and returns to park; if that fails it reports `fault` and a FAULT heartbeat, so the farm stops sending it work.
- **Load monitoring** uses the servos' own overload flag. Reading the load register needs its bit layout confirmed first (VERIFY.md).
- **Safety checks are written as "must be inside"** (`~(z >= floorZ)` and so on) and every waypoint must be finite, because a NaN compares false in both directions and would otherwise slip through.
- **Base MATLAB only on the laptop:** toolbox-dependent parts (warping, blobs, ArUco, IK, webcam) are written but their tests skip until the toolboxes are installed. The overlay and dataset recorder are written in base MATLAB.

### 12.10 Arm and vision move from MATLAB to TypeScript (2026-11-28; overrides 6.8 "MATLAB", rule 10 and 2.3)
- The project owner decided MATLAB is too much to set up on the mini PC (licence, toolboxes, and it doesn't run on ARM). The arm and vision code is now TypeScript in `packages/arm`, run with `npm run arm`, still as **its own process** talking to the farm over the same TCP protocol (6.5), so an arm crash can't stop the farm.
- **Same method, different language:** vision stays classical (compare with the empty-plate reference, threshold, open/close, remove specks, blobs in mm). A learned detector (YOLO etc.) was considered and not used: it needs labelled training data and can miss shapes it hasn't seen, and "is the plate clear" is safety-critical. The recorded dataset could train one later as an extra check.
- **Changes from 6.8:** camera frames come from **ffmpeg** (installed like OrcaSlicer); the plate homography is set by clicking the four plate corners on a local web page instead of an ArUco sheet; lens undistortion is dropped (add later if detections drift near the plate edges); IK is a damped-least-squares solver over the AM-ARM200 URDF instead of the Robotics System Toolbox; TV frames are PNG.
- **New dependency:** `serialport` (npm) for the servo adapter, approved by the owner. The URDF is parsed with `fast-xml-parser` (already used by the farm).
- Machine-specific arm settings and calibration live in `config/arm.json` (not in Git, like `farm.yaml`) and `data/arm/` (backed up with the rest of `data/`). `config/arm.example.json` is the template.

### 12.11 No emails; running on the mini PC (2026-11-30; overrides "Emails" in 6.2)
- **No email notifications.** Teams see a **"What's new"** panel on their prints page when they sign in: every check result, approval, rejection (with the demo's message), start of printing, ready to collect, failure and cancellation since the team last pressed "Mark as read" (one read marker per team). Demo names are never shown. The optional email box, the mailer and the `email` config section are removed; `contact_email` stays in the database but is no longer filled.
- **One command runs everything:** `npm start` (tools/supervisor.ts) starts the website, the farm and the arm in that order, each once the one before it answers, restarts any that stops (1 s, 2 s, 5 s … up to 60 s between tries), keeps logs in `runtime/logs/` and runs the backup nightly at 02:00. `npm run install-service` makes it start at boot (Windows Task Scheduler, or a systemd unit on Linux).
- **Load test** (`npm run load-test`), 2026-11-30 on the laptop: all 60 teams signing in at once, then 120 uploads of 5 MB with four previews each in 1.7 s, then 30 s of every team refreshing every 2 s and three demos watching: **no errors**, page requests 15–50 ms median (under 90 ms worst), about 340 MB of memory for the website, 5.6 MB of disk per upload. Checking is the bottleneck: about 6 s per small part with one check at a time, longer for real parts.

### 12.12 Team orientation, demo settings fixes, printers from the demo portal (2026-12-03)
- **Teams choose which way up** on the upload page: *Let the farm choose* (as before), *Keep it as modelled* (the CAD bottom on the plate), or *Pick the face that sits on the plate* (hover lights up a flat face, a click picks it and the preview turns the part onto it). The choice is stored on the job as the outward normal of that face in the STL's own coordinates (`orientation.down`, a unit vector); none means the farm chooses. The reason given to students: a print is weakest between its layers, so a loaded part should be laid with the force along the layers.
- The farm slices the team's choice as candidate **`picked`**, first, and still slices its usual candidates so a demo can compare. A team that picked gets their orientation (never silently swapped for a "better" one); if it can't be sliced, the job goes to *needs changes* with a fix that says to pick another face or let the farm choose. Plates rebuild the same rotation from the stored normal.
- **Demos can fix the print settings** of a job waiting for approval, approved but not yet printing, needing changes, or failed: one-click "Turn on supports" / "Use tree supports", "Let the farm choose the orientation", or any setting within the lab's limits (rules.yaml still applies to demos). This is a new job event **`recheck`** (→ *uploaded*): the farm checks it again and it comes back for approval, so approval, chosen orientation, plate and printer are cleared. `recheck` is a demo-only reopen event like `requeue`, so *needs changes* and *failed* still count as finished for the team. The team's "What's new" says the settings were changed and lists what changed, without the demo's name.
- **Approvals are collapsed rows**: thumbnail, team, title, time / plastic / support / height of the chosen orientation, warning tags (AI flagged, no supports, team-picked orientation, custom settings, note) and quick **Approve** / **Reject**. Opening a row shows the views, orientation table, checks, AI notes, the settings fix and the rejection box (with common reasons).
- **Printers from the demo portal:** *Add printer* (name, type Bambu P1S or simulated, IP address, serial, LAN access code, AMS, arm). This is an `add_printer` command; the farm creates the driver, keeps the printer in `farm.sqlite` (`added_printers`), connects at once and on every restart. **A new printer starts "Plate not clear"** (safety invariant 3). The access code is sent to the farm once: it is never logged or shown, and the portal removes it from the stored command as soon as the farm acknowledges. farm.yaml printers win if an id is in both.
- **Turn off / Turn back on** (`disable` / `enable`): out of service means no new prints and no offline alerts; a print already running is still followed until its plate is cleared. **Remove** only for printers added from the portal, only once turned off, and the farm refuses while the printer has a plate on record or is busy. farm.yaml printers can be turned off but not removed.

### 12.13 Audit fixes, branding, add-printer guide (2026-12-04)
- **A plate that won't slice no longer stops printing.** Before, a failed plate slice made the dispatcher retry the same group every tick, so nothing behind it printed. Now a failed shared plate halves the next plate for that settings group, so a bad part is found in a few slices while the rest keep sharing plates. A job whose plate fails with only that job on it is **held back** (1, 2, 4 … up to 30 minutes between tries) and the rest of the queue prints. After 3 such failures the farm reports it and demos get an alert ("Print #N would not slice onto a plate…"). The farm never fails or changes the job by itself: a slicer outage must not fail the whole queue. Demos fix its settings (12.12) or cancel it. Held jobs are kept in memory only; a farm restart simply tries them again.
- **Checks run in parallel:** `slicer.concurrency` (now 2) jobs are checked at once, oldest first. Each job has its own work folder. The plate slicer for printing runs alongside. Tune it on the mini PC (VERIFY.md).
- **Backups store each model once and can go to a second disk.** `backups/jobs/` holds every job's files and only gets new or changed files each night (nothing is deleted from it). The dated folders hold the two databases (SQLite online backup) and the arm calibration, newest 14 kept. `backup.mirror` in farm.yaml (or `--backup-mirror`) writes the same layout to another disk, share or synced folder, with **printer access codes blanked** in its databases. A missing mirror never stops the local backup. Each run writes `data/portal/backup-status.json`, and demos get an alert when the last backup had a problem or is over 36 hours old.
- **Branding:** the website is always light (white pages; the dark theme that followed the computer's setting is gone) with a white header: the UNSW logo, the Print Farm mark, "Print Farm" and "DESN1000 · Morphing Wing". The owner supplied the logo (`packages/portal/src/web/public/brand/unsw-logo.png`, committed 2026-12-04); approval under UNSW brand rules is still open in VERIFY.md. Without the file the header shows plain text "UNSW Sydney". The TV says "DESN1000 · Morphing Wing" too.
- **Adding a printer is a 4-step guide:** get the printer ready (a tick list at the printer), copy three details (IP address, serial number, access code, each with where to find it), name it (AMS, arm), check and add (a summary and what happens next). Each step says what is still missing before Next works.

### 12.14 Plate flexing and arm sizing (2026-12-04; extends 12.4 "flexer zone")
- **The arm does not bend the plate.** Each P1S gets a **passive catch**: a spring-loaded hook clamped to the frame below one corner of the plate. After the print cools, the end G-code lowers the bed past the catch (in the 200–256 mm part of Z travel, which prints up to `maxHeightMm` 150 never use). The catch holds the corner while the bed keeps going down, so the corner peels off the magnets and bends. Then the bed rises, and the plate re-seats on its magnets and rear pins. The printer's Z axis supplies the force; the spring limits it so a jam can't hurt the bed.
- **Why not the arm:** from the URDF with the vendor torque ratings, the arm holds about 4–9 N lifting and 6 N pulling (wrist-limited) at plate distances, and 20–55 N only at stall, which trips the overload stop. That is too little to peel and bend a magnetic spring-steel plate. The arm keeps its jobs: the camera, the clear check, and pushing cooled parts (PLA on textured PEI lets go below about 30 °C).
- **Sizing:** with the pusher pointing down, the arm reaches about 360 mm at plate level, short of the back of a P1S plate (about 370–400 mm, to be measured). Fixes:
  - a **rake tool** (a blade on a 100–150 mm side arm, held in the gripper; reaches 450–500 mm);
  - a planner rule that puts **tall parts toward the front** (`reach.heightByDepth`);
  - pushing **front parts first**;
  - a bed park height chosen for the arm.
- **P1S model:** Bambu publishes no P1S CAD. A simple model is built from measurements of a real printer, both in CAD and as a tested reach check (`npm run arm -- reach`).
- **First try an existing design:** the bender and bed clips from FarmLoop Stage 1 (MakerWorld, 3D Farmers; Standard Digital File License, so the files stay out of this repository). The farm writes its own bend G-code instead of using their app. Our own spring-limited catch is designed only if that one fails.
- **Parts leave only by the front:** a fixed **clearing bay** clamped to the frame in the bottom of the printer, with left, right and back walls about 3 mm from the plate edge and an open front onto the ramp lip. The bed parks inside it to be cleared (`clearing.parkZMm`, below any print). Walls can't go on the plate or the bed, because the toolhead would hit them. The pusher blade is plough-shaped, parts are pushed only toward the front, and the camera's clear check covers the bay walls.
- **Toolhead pushing** (the printer pushes parts with its own toolhead) is kept as a fallback for low parts at the back only.
- Numbers, steps and the measurement list: `PLATE_CLEARING_PLAN.md`. Everything unmeasured is in VERIFY.md.

### 12.15 Helping teams and demos: settings page, fair queue, estimates, copies (2026-12-04)
Built after comparing with the old booking site (its printing features only).
- **Settings page for demos** (demo portal → Settings), stored in the portal database (`settings` table, key `course`; zod-checked; every save is in the activity log). It holds:
  - where teams collect their parts, how many hours they have to collect (default 48), and a note;
  - course deadlines (name and date);
  - the design tips shown to teams (starter tips included, all editable);
  - the most copies of one part per upload (default 10, at most 20);
  - whether the practice team is shown.
- **Fair queue:** teams take turns. Every team's oldest approved print comes before any team's second, and so on; within a round the earlier approval goes first, and ties keep their order. The portal hands the farm its queue in this order, so the dispatcher needs no change. Practice prints are never handed out.
- **Queue place and "ready by about…":** each queued print shows its place and an estimate. Each job, in fair order, goes to the printer free first: its slicer time × copies, plus 5 minutes to start and 20 to clear (`START_MINUTES`, `CLEAR_MINUTES` in `shared/src/course.ts`). The estimate errs late, because plates hold several parts. It is only made from a farm report under 5 minutes old, and it skips paused, turned-off and offline printers.
  - A print estimated after a coming deadline warns the team: "may not be ready before …".
  - Demos see on Approvals how the queue stands against the next three deadlines.
  - Teams see the queue length and the next deadline on their prints page and when uploading.
- **Copies:** a team asks for 1 to `maxCopies` copies in one upload (`jobs.copies`). The farm's check adds a `copies_fit` rule (all copies on one plate together, each with a tag), and the plate planner keeps a job's copies together (`planWholeJobs`): a job whose copies don't all fit waits for the next plate. Each job is claimed once, whatever its copies. Estimates, usage and parts count copies.
- **Collection:** a ready print tells the team where to collect it and by when. Past the window it says "please collect it as soon as possible". The Ready shelf marks overdue parts, and demos get an alert naming the teams.
- **Teams & usage:** a sortable table of every team's uploads, prints in progress, done, parts, failed, rejected, needs changes, cancelled, plastic (g) and print hours, plus a CSV download (`/api/demo/usage.csv`). Cells are quoted and formula-like text is defused. Finished prints count once and practice is left out. Teams see their own totals.
- **Approve all with no warnings:** one button approves the prints the demo can see that have none of the approval card's warnings. "No warnings" means the checks passed, the chosen orientation sliced, there are no AI flags, supports aren't off, and there is no team note. Only the ids on screen are sent, and each is checked again on the server.
- **Practice team `0P`** for lectures, at the end of the team list as "Practice team (never printed)". Its uploads are checked like real ones and can be approved, but they are never sent to a printer and never counted. Demos clear it (PIN, prints and files) from Settings.
- **Design tips page** for teams, linked from the header and the upload page.

### 12.16 Opening animation and design-tip pictures (2026-12-04)
- **Opening animation** on the team and demo sites (`packages/portal/src/web/wing.tsx`): a minimal silhouette motion graphic of the morphing wing. The owner rejected a first detailed cartoon version (ribs, servos, build plate) the same day as not classy enough.
  - **The scene:** a near-black screen. A faint outline of the wing appears, like a slicer preview.
  - **The print:** the wing is printed layer by layer, rising from a thin bed line. A glowing scan line marks the current layer across the part, with the nozzle sweeping along it, and fine layer lines show until it finishes.
  - **The wing:** the finished UNSW-yellow silhouette is one solid piece (the owner preferred it without a seam between the rigid front and the tail). Its trailing edge morphs smoothly: droop, lift, settle.
  - **The airflow:** dotted lines flow past the wing and bend with it.
  - **The title:** "UNSW · DESN1000", then "MORPHING WING" resolving letter by letter, a yellow rule, and "Print Farm" ("Print Farm · Demo portal" on the demo site).
  - **Length:** about 5½ seconds, then it fades out.
  - **When it plays:** once per browser session on each site; adding `?intro` to the address replays it (e.g. in a lecture). Visitors who ask their system for reduced motion never see it.
  - **Skipping:** a click, Escape, Enter, Space or the Skip button.
  - **How it's built:** inline SVG with CSS and SVG animation. The outline is one path whose shapes share the same commands, so the browser morphs between them. There are no images, video or new libraries.
- **Design tips page:** the same silhouette, black on white with its airflow, gently morphs at the top. Each tip has a picture from a fixed set (`TIP_ICONS`: ruler and part, layers and a load, thin wall, peg and hole, overhang with supports, several copies, morphing wing, 3D printer, light bulb), chosen per tip on the Settings page. Starter tips saved before pictures existed keep the picture they were written with; any other tip gets the light bulb.

