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

A rough estimate shows the size of the force. Bending a 256 mm wide, 0.5 mm spring-steel sheet to a 150 mm radius takes about 3.6 N·m. The plate thickness is unconfirmed, and the real peel force must be measured (section 5).

### What the arm still does

- **Looking:** it holds the camera for the before and after photos and the "is the plate clear" check.
- **Pushing:** it pushes cooled parts toward the ramp at the front. On textured PEI, PLA usually lets go once the bed is below about 30 °C, so a push needs little force. The arm's continuous pull is about 6 N (20 N briefly), and section 5 has a test that checks this is enough.
- **Corner flexing is for the stubborn ones.** Parts in the flex zone, or a part the arm couldn't move, get loosened by the catch first, and then the arm pushes again.

### Existing design to try first: FarmLoop Stage 1

[FarmLoop Stage 1](https://makerworld.com/en/models/1776315-farmloop-stage-1-x1c-p1s-p1p-automatic-printing) by 3D Farmers on MakerWorld is the same idea: a passive bender for the X1C, P1S and P1P. The bed goes down onto it and one corner of the plate bends to release parts.

- **Track record:** 608 reviews averaging 4.8, released 2025-09-09.
- **Kit:** printed parts in PLA and TPU (7 plates). The kit includes:
  - the bender;
  - adjustable bed clips (updated 2025-12-10 for more bend);
  - a toolhead pusher with a soft TPU face;
  - tilted feet.

  **We only need the bender and the bed clips.** Our arm does the pushing and the ramp does the sliding.

- **The designer's own limits:**
  - **The bender takes up room, so the maximum print height drops to about 200 mm.** Fine: ours is 150 mm.
  - **Very large or strongly stuck flat parts may not release.** Pushing the bend too far can make the Z axis skip, which "might crush the plate against the bender" and scratch it.
  - **The door must stay open.** Fine: ours comes off.
- **A user review says only about a third of the plate bends,** so parts elsewhere don't release. This matches our flex-zone design: only small parts go in the bending corner, and the arm pushes the rest.
- **G-code:** their bend moves come from the FarmLoop web app (free tier). Our farm writes its own end G-code instead (step 6). We'll find the bend distance and speed by test (step 5), starting small, so the Z axis never skips.
- **Licence:** MakerWorld Standard Digital File License. Printing it for our own lab is fine, but we can't put the files in this repository or share changed copies.

If it scratches plates, skips Z, or doesn't fit the arm's ramp, we design our own catch with a spring that limits the force (step 4b).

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

These are estimates until we measure (section 5). The P1S is 389 mm deep and its plate is 256 mm. With the arm in front of the printer, the back of the plate is likely about **370–400 mm** from the arm's turning axis.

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

## 3. Keeping parts on the plate until they leave by the front

A part that slides off the side or back of the plate falls into the gap between the bed and the frame and lands on the chamber floor. The next time the bed comes down, it lands on that part, or the bender crushes it. So every part must leave by the front, onto the ramp, and nowhere else.

### Decision: a fixed clearing bay at the bottom of the printer

**The walls can't go on the plate or the bed.** Anything sticking up above the plate is hit by the toolhead when it prints near the edges, levels the bed or purges.

**But the bed only goes low when it's being cleared.** Prints are at most 150 mm tall, so while printing the bed never goes below Z 150. The bender already uses the very bottom of the travel. So walls fixed to the printer's frame in that low zone never meet the toolhead or a print.

- **Three walls: left, right and back.** They are printed and clamped to the frame like the bender, with no drilling.
  - When the bed is parked for clearing, their top edge is about 30–40 mm above the plate.
  - The gap between each wall and the plate edge is about 3 mm.
  - The walls never touch the bed, so they can't upset levelling.
  - They have slots where the bed's lead screws, guide rods and heater cable pass (measured in section 5).
  - Every part carries its tear-away tag (12.5), so nothing on the plate is smaller than the tag, about 10 mm. That is far wider than the gap.
- **The front is open, straight onto the ramp.**
  - The ramp's top lip is fixed to the front of the frame, 1–2 mm below the plate surface at the clearing height, with a gap of a few mm.
  - A part pushed past the plate's front edge drops onto the ramp.
  - The ramp has side walls that carry on from the bay's walls, and it slopes down into the bin outside the printer.
- **The bender's corner must lift freely.** Either the wall is cut down at that corner, or the bender acts on a front corner, next to the ramp. This is decided when the FarmLoop bender is fitted (step 4).
- **The clearing height** is the bed height where the plate sits inside the bay (`clearing.parkZMm`, a placeholder). It has to suit three things:
  - it is below any print (Z over 160);
  - it is above the bender (FarmLoop limits prints to about 200 mm);
  - the plate surface is above the bottom edge of the front opening, so parts can leave over it.

  The last one is the key measurement: if the opening's bottom edge is higher than the plate at Z 160, the bay can't sit low enough, and the tallest print allowed has to drop.

### Helping parts go the right way

- **Only push toward the front, front parts first** (section 2). Parts are pushed in −y, never sideways.
- **A plough-shaped blade:** the pusher blade has short side wings, a shallow U, so a part can't skid sideways off the blade. This is part of the rake tool (step 3).
- **Check every part left.** The arm's camera already checks the plate is clear. Its view is widened to include the bay's walls and corners, so a part pushed into a wall or corner shows up as "not clear".
- **Not planned yet:**
  - _Tilting the printer forward_ (FarmLoop lifts the back so loose parts slide out). The ramp has its own slope and the arm does the pushing, so tilting isn't needed. Try it only if parts stop on the plate's front edge.
  - _A light gate across the ramp that counts each part out._ It needs new sensor hardware. Add it only if the camera check misses parts.
  - _Brush strips_ to close the wall gap. Add them only if a part ever gets through a 3 mm gap.

## 4. Steps

| #   | Step                                                                                                                                                                                                                                                                                                                                                                                 | Who                                                                    | Done when                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Measure one P1S and the bench layout (section 5)                                                                                                                                                                                                                                                                                                                                     | Owner (about 30 min, tape measure, calipers, kitchen or luggage scale) | Numbers in VERIFY.md                                                                              |
| 2   | Build the P1S + arm CAD model and the `reach` check from those numbers                                                                                                                                                                                                                                                                                                               | Claude                                                                 | Reach map, height-by-depth table, park height and arm position chosen                             |
| 3   | Design the rake tool (held in the gripper) and set `tool.offsetMm`                                                                                                                                                                                                                                                                                                                   | Claude designs, owner prints                                           | Tool fits the gripper; the reach check passes for the whole plate                                 |
| 4   | Print and fit the FarmLoop Stage 1 bender and bed clips on one P1S (section 1)                                                                                                                                                                                                                                                                                                       | Owner downloads (MakerWorld login), prints and fits                    | Fitted; bed travels its full height with no rubbing                                               |
| 4b  | Only if 4 fails: our own catch, clamped to the frame (no drilling), with a spring or flexure that limits the force, height adjustable                                                                                                                                                                                                                                                | Claude designs from the measurements, owner prints and fits            | Fits one printer without touching the bed, plate or wiring                                        |
| 4c  | Design the clearing bay (left, right and back walls) and the ramp lip from the measurements (section 3)                                                                                                                                                                                                                                                                              | Claude designs, owner prints and fits                                  | Fits with the bender; the bed moves its full travel without touching; gap to the plate about 3 mm |
| 5   | Flex test by hand-run G-code: bed down slowly onto the catch, flex, back up                                                                                                                                                                                                                                                                                                          | Owner runs, Claude writes the G-code                                   | The corner peels and the plate re-seats flat on its pins 20 times in a row                        |
| 6   | Software, with tests: flex step in the end G-code (flex distance and speed as placeholders); "plate is seated flat" check in the vision step before a plate counts as clear; the clearing height (`clearing.parkZMm`) in the end G-code; the camera view widened to the bay walls; `reach.heightByDepth` in the plate planner; push order front first; flex zone corner and size set | Claude                                                                 | `npm run check` passes; dry run in the simulator                                                  |
| 7   | Dry run with the arm 20 mm above the plate, then slow real pushes on test plates                                                                                                                                                                                                                                                                                                     | Owner, with the e-stop at hand                                         | All parts cleared on 10 test plates with no crash, and every part left by the front               |

Step 4 can start now. Steps 2 and 4c (and 4b, if needed) need step 1. Step 6 needs steps 2 and 5.

## 5. What to measure on a P1S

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
11. **Gaps around the plate** with the bed at about Z 180: from the plate's left, right and back edges to the nearest frame part or wall, and what sits in each gap (lead screws, guide rods, the heater cable). This is where the bay walls go.
12. **Front opening's bottom edge:** its height relative to the plate surface with the bed at Z 160, 180 and 200. The plate has to be above it for parts to leave over it.

Every item is also listed in VERIFY.md ("Plate clearing: P1S measurements").

## 6. Still open

- Whether the P1S accepts a slow Z move to the bottom of travel from end G-code. P1S firmware handles some moves specially, so this is checked in step 5.
- Whether the bed's auto-levelling at the next print start covers a plate that re-seated slightly off. The vision "seated flat" check catches a visibly lifted corner first.
- Whether students' parts are mostly low (wing ribs, panels) or tall. The tall-parts-at-the-front rule matters more if they're tall.
