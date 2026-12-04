// Pictures for the design tips page (BUILD_SPEC 12.16): simple line drawings on a
// yellow disc, one per TIP_ICONS entry. Demos pick one per tip on the Settings page.
import type { TipIcon as Icon } from '@print-farm/shared/course';

const DRAWINGS: Record<Icon, React.ReactNode> = {
  // a part with a ruler under it
  size: (
    <>
      <rect x={10} y={8} width={20} height={18} rx={1} className="soft" />
      <path d="M30 8 L36 4 L36 22 L30 26 M10 8 L16 4 L36 4" />
      <rect x={4} y={32} width={36} height={8} rx={1} className="soft" />
      <path d="M10 32 v4 M16 32 v3 M22 32 v4 M28 32 v3 M34 32 v4" />
    </>
  ),
  // stacked layers and a force running along them
  layers: (
    <>
      <rect x={6} y={10} width={32} height={6} rx={1} className="soft" />
      <rect x={6} y={17} width={32} height={6} rx={1} className="soft" />
      <rect x={6} y={24} width={32} height={6} rx={1} className="soft" />
      <path d="M4 37 H40 M34 33 L40 37 L34 41" />
    </>
  ),
  // a wall measured with calipers
  walls: (
    <>
      <path d="M8 38 V12 H14 V38" className="soft" />
      <path d="M22 38 V8 H24 V38" className="soft" />
      <path d="M30 22 H40 M30 18 V26 M40 18 V26" />
      <path d="M8 6 H14 M24 6 H28" />
    </>
  ),
  // a peg going into a hole, with clearance
  fit: (
    <>
      <path d="M4 30 H16 V40 H28 V30 H40 V42 H4 Z" className="soft" />
      <rect x={18} y={8} width={8} height={26} rx={1} className="soft" />
      <path d="M22 4 V8" />
    </>
  ),
  // an overhang held up by supports
  overhang: (
    <>
      <path d="M6 40 V14 H38 V22 H16 V40 Z" className="soft" />
      <path d="M22 22 V40 M28 22 V40 M34 22 V40" strokeDasharray="2 3" />
      <path d="M4 40 H40" />
    </>
  ),
  // three copies on a plate, each with its tag
  copies: (
    <>
      {[6, 18, 30].map((x) => (
        <g key={x}>
          <rect x={x} y={14} width={9} height={18} rx={1} className="soft" />
          <rect x={x + 1} y={34} width={7} height={3} className="solid" />
        </g>
      ))}
      <path d="M2 40 H42" />
    </>
  ),
  // a morphing wing: printed nose, curling tail
  wing: (
    <>
      <path d="M20 14 C12 13 5 16 4 21 C4 26 12 29 20 28 Z" className="soft" />
      <path d="M20 14 C28 15 35 19 41 27 L39 29 C33 24 27 25 20 28" className="solid" />
      <path d="M26 29 v5 M32 28 v5 M37 28 v4 M20 33 C28 35 34 34 39 32" />
    </>
  ),
  // a 3D printer with a part on the bed
  printer: (
    <>
      <rect x={4} y={4} width={36} height={36} rx={2} className="soft" />
      <path d="M4 12 H40 M18 12 v6 h8 v-6" />
      <path d="M22 18 v3" />
      <rect x={17} y={28} width={10} height={6} className="solid" />
      <path d="M8 34 H36" />
    </>
  ),
  // a light bulb
  idea: (
    <>
      <path
        d="M22 6 C14 6 10 12 10 17 C10 22 14 25 16 28 V32 H28 V28 C30 25 34 22 34 17 C34 12 30 6 22 6 Z"
        className="soft"
      />
      <path d="M17 36 H27 M19 40 H25" />
    </>
  ),
};

export function TipIcon({ icon }: { icon: Icon }) {
  return (
    <svg className="tip-icon" viewBox="0 0 44 44" aria-hidden="true" focusable="false">
      {DRAWINGS[icon] ?? DRAWINGS.idea}
    </svg>
  );
}
