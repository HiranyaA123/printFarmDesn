# Working rules

Copied from BUILD_SPEC.md section 0. BUILD_SPEC.md is the source of truth; **section 12 records later decisions that override earlier sections** (printing-only scope, everything on the mini PC behind a Cloudflare Tunnel, team dropdown + PIN login, one shared demo login, shared plates with a flexer zone, tear-away team tags).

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
12. **Decisions:** when the project owner changes a decision, record it in BUILD_SPEC.md section 12 before building on it.

## Commands

- `npm test` runs all vitest suites.
- `npm run typecheck` runs TypeScript in strict mode (no emit; code runs through tsx).
- `npm run check` runs typecheck, the Prettier check and the tests.
- Imports between files use explicit `.ts` extensions; the shared package is imported as `@print-farm/shared`.
