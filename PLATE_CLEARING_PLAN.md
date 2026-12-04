# Plate clearing plan: flexing the plate and sizing the arm (2026-12-04)

This plan covers two questions:

1. Can the AM-ARM200 bend the build plate, or does the farm need a separate bender?
2. Can the arm reach behind every part on a P1S plate, through the open front, to push it off?

The decision is recorded in BUILD_SPEC.md 12.14. This file holds the numbers behind it and the steps to build it.

## 1. Decision: a passive flexer driven by the printer's own bed

**The arm does not bend the plate.** Each P1S gets a **passive catch**: a small fixed hook on the printer frame, below one corner of the plate. After a print has cooled, the end G-code moves the bed down past the catch. The catch holds that corner of the plate while the bed keeps going down, so the corner peels off the magnetic bed and bends. Then the bed goes back up. The magnets pull the plate flat again, and the rear pins keep it in the same place.

Why this design:

- **The force comes from the printer's Z axis.** The bed's lead screws are far stronger than any servo on the arm. There is no new motor, wiring or electronics inside the hot chamber.
- **It is controlled by G-code the farm already sends.** The flex is part of the print's end G-code, so the printer reports "finished" only after the flex is done. The farm needs no new device protocol.
- **It is repeatable.** The flex distance is a number in G-code, the same every time.
- **It can't hurt the printer if it's built with a spring.** The catch is spring-loaded or a printed flexure that gives way above a set force. If the plate sticks or something is misaligned, the spring yields instead of the bed frame.
- **It only acts at the bottom of the bed's travel.** Prints are limited to 150 mm tall (`maxHeightMm`), so the bed never goes below Z 150 while printing. The catch sits in the 200–256 mm range of Z travel, which printing never uses.

### Why not the arm

These numbers come from the arm's own model (the URDF in `packages/arm/urdf`) with its link masses and the measured joint ranges. The torques are the vendor ratings: STS3095 22.5 kg·cm rated (continuous) and 95 kg·cm stall; STS3215 (12 V) 10 kg·cm rated and 30 kg·cm stall.

The tool points straight down with its tip 60 mm past the gripper. Each figure is the force the arm can hold at its continuous rating (stall in brackets).

| Tip position (from the arm's base) | Lift up                       | Pull toward the arm        | Press down |
| ---------------------------------- | ----------------------------- | -------------------------- | ---------- |
| 200 mm out, 50 mm up               | 9.4 N (55 N), elbow limits    | 6.4 N (20 N), wrist limits | 18.8 N     |
| 300 mm out, 50 mm up               | 3.8 N (33 N), shoulder limits | 6.4 N (20 N), wrist limits | 14.5 N     |

Peeling a magnetic spring-steel plate corner and bending it enough to pop a part needs far more than 4–9 N. The arm could only do it near stall, which overheats the servos and trips the overload stop (a safety stop). It would also need a second tool (a hook) and risk pulling the plate off its rear pins.

A rough estimate shows the size of the force. Bending a 256 mm wide, 0.5 mm spring-steel sheet to a 150 mm radius takes about 3.6 N·m. The plate thickness is unconfirmed, and the real peel force must be measured (section 4).

### What the arm still does

- **Looking:** it holds the camera for the before and after photos and the "is the plate clear" check.
- **Pushing:** it pushes cooled parts toward the ramp at the front. On textured PEI, PLA usually lets go once the bed is below about 30 °C, so a push needs little force. The arm's continuous pull is about 6 N (20 N briefly), and section 4 has a test that checks this is enough.
- **Corner flexing is for the stubborn ones.** Parts in the flex zone, or a part the arm couldn't move, get loosened by the catch first, and then the arm pushes again.

### Considered and not chosen

- **An active flexer** (a servo or linear actuator in each printer): needs a motor, wiring and control in a 40–60 °C chamber in every printer. The bed's Z axis already does the job.
- **Taking the plate out and bending it outside the printer:** the arm would have to lift a 300 g plate with parts on it, then put it back on the rear pins accurately. That is too much for this arm, and a badly seated plate crashes the next print.
- **Pushing parts with the printer's own toolhead** (what some commercial P1S kits do): it reaches the whole plate easily. But on a P1S the toolhead can only push near the top of tall parts, because the gantry is above the plate. Tall parts tip over or jam. This stays as a **fallback** for low parts at the back of the plate if the reach study (section 2) shows the arm can't get behind them.

## 2. Sizing: can the arm get behind every part?

### What the arm's model says

The arm pushes parts toward the front (−y, toward the ramp), so the pusher must come down **behind** each part, on the side away from the arm. Its tip has to clear the part's top on the way.

How far the arm can reach with the pusher pointing straight down, by height above the arm's base:

| Tool                                    | 0 mm up | 50 mm up | 100 mm up | 150 mm up |
| --------------------------------------- | ------- | -------- | --------- | --------- |
| Pusher in the gripper (tip at the jaws) | 360 mm  | 360 mm   | 340 mm    | 290 mm    |
| Pusher 60 mm past the jaws              | 360 mm  | 340 mm   | 260 mm    | –         |
| "Rake": blade on a 100 mm side arm      | 460 mm  | 450 mm   | 410 mm    | –         |
| "Rake": blade on a 150 mm side arm      | 510 mm  | 500 mm   | 450 mm    | –         |

These figures use the wrist zero at mid-range. The recorded wrist zero is wrong (VERIFY.md), so they will shift a little after recalibration.

### What this means for a P1S

These are estimates until we measure (section 4). The P1S is 389 mm deep and its plate is 256 mm. With the arm in front of the printer, the back of the plate is likely about **370–400 mm** from the arm's turning axis.

1. **A plain pusher can't reach the back 30–60 mm of the plate.** A **rake-style tool** fixes this: the blade hangs down from a short arm sticking out to the side or forward, held in the gripper. A 100–150 mm rake reaches 450–500 mm.
2. **Tall parts at the back are the hard case.** At about 400 mm out, the tip can't get more than about 100 mm above the plate. A part taller than about 80–90 mm near the back can't be reached over. Fixes, used together:
   - **The plate planner puts tall parts at the front.** A new rule gives the maximum part height for each depth on the plate (`reach.heightByDepth`, from the reach check). The planner already places parts by size; this adds one more limit.
   - **Push the front parts first.** Clearing from the ramp side backwards means the arm never reaches over a standing part to get a back one. The push planner currently pushes the largest part first (`packages/arm/src/planner.ts`), so this changes to front first in step 6.
   - **Choose the bed park height for the arm.** The end G-code sets where the bed stops for clearing. Parking the plate a little below the arm's shoulder gives the most reach, and the arm can sit on a block if needed.
3. **The front opening:** the forearm passes through the doorway, so the top of the opening and the toolhead (parked at the back) limit how high the arm can come in. Measure both.

### The P1S 3D model

Bambu Lab doesn't publish a CAD model of the P1S. The community frame models are for the P1P, and their makers warn that Bambu's frame template differs from the real printer. So **we build our own simple model from measurements of a real printer**: frame, front opening with no door, plate, bed travel, toolhead parked at the back, plus the arm from its URDF.

There will be two versions of it:

- **A CAD model** (in the SolidCraft CAD tool) to look at, and to design the catch and the rake tool against.
- **A reach check in code** (`npm run arm -- reach`) that uses the same measurements and the arm's URDF. It outputs:
  - the reach map;
  - the tallest part allowed at each plate depth;
  - the best bed park height and arm position;
  - and it checks the arm's links (forearm and wrist) against part boxes, so a reach over front parts is caught.

  It is a pure function with tests, like the rest of `packages/arm`.

## 3. Steps

| #   | Step                                                                                                                                                                                                                                                                           | Who                                                                    | Done when                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1   | Measure one P1S and the bench layout (section 4)                                                                                                                                                                                                                               | Owner (about 30 min, tape measure, calipers, kitchen or luggage scale) | Numbers in VERIFY.md                                                       |
| 2   | Build the P1S + arm CAD model and the `reach` check from those numbers                                                                                                                                                                                                         | Claude                                                                 | Reach map, height-by-depth table, park height and arm position chosen      |
| 3   | Design the rake tool (held in the gripper) and set `tool.offsetMm`                                                                                                                                                                                                             | Claude designs, owner prints                                           | Tool fits the gripper; the reach check passes for the whole plate          |
| 4   | Design the passive catch: clamps to the frame (no drilling), spring or flexure, adjustable height                                                                                                                                                                              | Claude designs, owner prints and fits                                  | Fits one printer without touching the bed, plate or wiring                 |
| 5   | Flex test by hand-run G-code: bed down slowly onto the catch, flex, back up                                                                                                                                                                                                    | Owner runs, Claude writes the G-code                                   | The corner peels and the plate re-seats flat on its pins 20 times in a row |
| 6   | Software, with tests: flex step in the end G-code (flex distance and speed as placeholders); "plate is seated flat" check in the vision step before a plate counts as clear; `reach.heightByDepth` in the plate planner; push order front first; flex zone corner and size set | Claude                                                                 | `npm run check` passes; dry run in the simulator                           |
| 7   | Dry run with the arm 20 mm above the plate, then slow real pushes on test plates                                                                                                                                                                                               | Owner, with the e-stop at hand                                         | All parts cleared on 10 test plates with no crash                          |

Steps 2 and 4 can start as soon as step 1 is done. Step 6 needs steps 2 and 5.

## 4. What to measure on a P1S

Take the door off. Measure on one printer, cold, with the plate in place:

1. **Front of the frame to the front edge of the plate**, and to the back edge.
2. **Front opening:** width, height, and how high its bottom edge is above the table.
3. **Plate height above the table** with the bed at the top (just after homing) and at the very bottom (Z 256). The printer's screen can move the bed.
4. **Toolhead:** with it parked at the back, how far its lowest point is above the plate at the park height you'd like.
5. **Does the plate overhang the heated bed anywhere** (a front tab, or the corners)? How far, and how big is the gap under it? This is where the catch grips. If it doesn't overhang anywhere, the catch needs a small clip on the plate edge instead.
6. **Space at each corner** between the bed's edge and the frame or walls, with the bed at the bottom. That is where the catch goes.
7. **Plate:** type (textured PEI?) and thickness (calipers).
8. **Peel force:** with the plate on the bed, hook a luggage scale (or press a kitchen scale) under a front corner and lift it 20 mm. Note the force.
9. **Push-off force:** print a few PLA test parts (small, medium and large footprint), let the bed cool below 30 °C, then push each one at its base with a stick pressing on a kitchen scale. Note the force at the moment it lets go. If any part needs more than about 6 N, the flexer must loosen it first.
10. **Bench layout:** where the arm will sit relative to each printer (distance from the printer's front, same table height or not), and where the ramp goes.

Every item is also listed in VERIFY.md ("Plate clearing: P1S measurements").

## 5. Still open

- Whether the P1S accepts a slow Z move to the bottom of travel from end G-code. P1S firmware handles some moves specially, so this is checked in step 5.
- Whether the bed's auto-levelling at the next print start covers a plate that re-seated slightly off. The vision "seated flat" check catches a visibly lifted corner first.
- Whether students' parts are mostly low (wing ribs, panels) or tall. The tall-parts-at-the-front rule matters more if they're tall.
