// The morphing wing as a silhouette (BUILD_SPEC 12.16). In the opening animation it is
// printed layer by layer behind a glowing scan line, then its trailing edge morphs
// (droops, lifts, settles) while airflow lines bend around it. The design tips page
// shows the morphing silhouette on its own. Pure SVG: no images or libraries.
import { useEffect, useId, useState } from 'react';

/** True when the visitor asked their system for less motion. */
export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

const f = (n: number) => Math.round(n * 10) / 10;

/**
 * The wing's outline with its trailing edge bent by `b` px (down is positive). The
 * leading half never changes, like the printed box; every shape has the same commands,
 * so the browser can morph between them smoothly.
 */
export function wingPath(b: number): string {
  const teX = 700 - Math.abs(b) * 0.08;
  const teY = 198 + b;
  return [
    'M100 200',
    'C100 171 152 151 245 147',
    `C372 ${f(143 + b * 0.04)} 548 ${f(166 + b * 0.5)} ${f(teX)} ${f(teY)}`,
    `C552 ${f(207 + b * 0.58)} 388 ${f(225 + b * 0.12)} 245 227`,
    'C152 229 100 223 100 200',
    'Z',
  ].join(' ');
}

/** An airflow line at height `y0`, deflected by the wing's bend `b` (`k` = how close). */
export function flowPath(y0: number, b: number, k: number, below = false): string {
  const bump = below ? 5 * k : -12 * k;
  return [
    `M-60 ${y0}`,
    `C140 ${y0} 210 ${f(y0 + bump)} 340 ${f(y0 + bump * 0.8)}`,
    `C500 ${f(y0 + bump * 0.5)} 640 ${f(y0 + b * 0.55 * k)} 860 ${f(y0 + b * 0.95 * k)}`,
  ].join(' ');
}

/** Bend of the trailing edge through one morph cycle: rest, droop, lift, rest. */
const BENDS = [0, 56, -28, 0];
const MORPH = {
  dur: '3.2s',
  keyTimes: '0;0.38;0.72;1',
  keySplines: '0.45 0 0.4 1;0.45 0 0.4 1;0.45 0 0.4 1',
};
/** Airflow lines: height, how strongly the wing bends them, below the wing or not. */
const FLOWS: Array<[number, number, boolean]> = [
  [44, 0.3, false],
  [82, 0.55, false],
  [118, 1, false],
  [268, 0.8, true],
  [306, 0.5, true],
  [344, 0.3, true],
];

/** Print timing in the intro (seconds) and the layer heights it sweeps. */
const PRINT_START = 0.45;
const PRINT_DUR = 1.9;
const PRINT_END = PRINT_START + PRINT_DUR;
const BED_Y = 234;
const TOP_Y = 140;

export function WingArt({
  intro = false,
  animated = true,
  tone = 'light',
  className = '',
}: {
  /** Print it first (the opening animation). */
  intro?: boolean;
  /** Morph the trailing edge; false = a still silhouette. */
  animated?: boolean;
  /** 'dark' = yellow wing on black; 'light' = black wing on white. */
  tone?: 'dark' | 'light';
  className?: string;
}) {
  // Ids are per drawing: the intro and the tips page can show two at once.
  const uid = useId().replace(/[^\w-]/g, '');
  const ids = {
    reveal: `wr-${uid}`,
    shape: `ws-${uid}`,
    layers: `wl-${uid}`,
  };
  const morphBegin = intro ? `${PRINT_END + 0.15}s` : '0s';
  const flat = wingPath(0);
  const morph = (values: string[]) =>
    animated ? (
      <animate
        attributeName="d"
        values={values.join(';')}
        keyTimes={MORPH.keyTimes}
        calcMode="spline"
        keySplines={MORPH.keySplines}
        dur={MORPH.dur}
        begin={morphBegin}
        repeatCount="indefinite"
      />
    ) : null;
  const sweep = (attr: string) => (
    <animate
      attributeName={attr}
      from={BED_Y}
      to={TOP_Y}
      begin={`${PRINT_START}s`}
      dur={`${PRINT_DUR}s`}
      fill="freeze"
    />
  );
  return (
    <svg
      className={`wing-art ${tone}${intro ? ' intro' : ''} ${className}`}
      viewBox="0 20 800 360"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        {/* what has been printed so far: grows up from the bed */}
        <clipPath id={ids.reveal}>
          <rect x={0} y={intro ? BED_Y : 0} width={800} height={intro ? 0 : 400}>
            {intro && (
              <>
                {sweep('y')}
                <animate
                  attributeName="height"
                  from={0}
                  to={BED_Y - TOP_Y}
                  begin={`${PRINT_START}s`}
                  dur={`${PRINT_DUR}s`}
                  fill="freeze"
                />
                {/* printed: let the morphing tail move outside the print area */}
                <set attributeName="y" to="0" begin={`${PRINT_END}s`} fill="freeze" />
                <set attributeName="height" to="400" begin={`${PRINT_END}s`} fill="freeze" />
              </>
            )}
          </rect>
        </clipPath>
        <clipPath id={ids.shape}>
          <path d={flat} />
        </clipPath>
        <pattern id={ids.layers} width={8} height={3.2} patternUnits="userSpaceOnUse">
          <rect width={8} height={1.1} className="wing-layer-line" />
        </pattern>
      </defs>

      {/* airflow around the wing, bending with it */}
      <g className="wing-flow">
        {FLOWS.map(([y, k, below]) => (
          <path key={y} d={flowPath(y, 0, k, below)} style={{ opacity: 0.25 + k * 0.5 }}>
            {morph(BENDS.map((b) => flowPath(y, b, k, below)))}
          </path>
        ))}
      </g>

      {intro && (
        <>
          {/* the slicer's preview of the outline, before printing */}
          <path className="wing-ghost" d={flat} pathLength={1000} />
          <line className="wing-bed" x1={86} x2={714} y1={BED_Y + 2} y2={BED_Y + 2} />
        </>
      )}

      <g clipPath={intro ? `url(#${ids.reveal})` : undefined}>
        <path className="wing-body" d={flat}>
          {morph(BENDS.map((b) => wingPath(b)))}
        </path>

        {intro && <path className="wing-layers" d={flat} fill={`url(#${ids.layers})`} />}
      </g>

      {intro && (
        // The print head's current layer: a glowing line across the part, and the nozzle.
        <g clipPath={`url(#${ids.shape})`} className="wing-scan">
          <line x1={80} x2={720} y1={BED_Y} y2={BED_Y} className="wing-scan-line">
            {sweep('y1')}
            {sweep('y2')}
          </line>
          <circle r={4} cx={100} cy={BED_Y} className="wing-nozzle">
            {sweep('cy')}
            <animate
              attributeName="cx"
              values="100;700;100"
              dur="0.34s"
              begin={`${PRINT_START}s`}
              repeatCount="indefinite"
            />
          </circle>
        </g>
      )}
    </svg>
  );
}

const SEEN = (site: string) => `pf-intro-${site}`;

/**
 * The opening animation: shown once per browser session on each site (or whenever the
 * address has "?intro"), about five seconds, skippable with a click, Escape or the Skip
 * button, and never shown to visitors who ask for reduced motion.
 */
export function Intro({ site }: { site: 'team' | 'demo' }) {
  const [phase, setPhase] = useState<'play' | 'leave' | 'done'>(() => {
    if (prefersReducedMotion()) return 'done';
    // "?intro" in the address plays it again, e.g. to show it in a lecture.
    if (new URLSearchParams(location.search).has('intro')) return 'play';
    try {
      return sessionStorage.getItem(SEEN(site)) ? 'done' : 'play';
    } catch {
      return 'play';
    }
  });
  useEffect(() => {
    if (phase !== 'play') return;
    try {
      sessionStorage.setItem(SEEN(site), '1');
    } catch {
      /* private browsing: it plays again next time, which is fine */
    }
    const timer = window.setTimeout(() => setPhase('leave'), 5400);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') setPhase('leave');
    };
    window.addEventListener('keydown', key);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', key);
    };
  }, [phase, site]);
  useEffect(() => {
    if (phase !== 'leave') return;
    const timer = window.setTimeout(() => setPhase('done'), 700);
    return () => window.clearTimeout(timer);
  }, [phase]);
  if (phase === 'done') return null;
  return (
    <div
      className={`intro-overlay${phase === 'leave' ? ' leaving' : ''}`}
      onClick={() => setPhase('leave')}
    >
      <div className="intro-stage">
        <WingArt intro tone="dark" />
        <div className="intro-title">
          <span className="intro-eyebrow">UNSW · DESN1000</span>
          <strong aria-label="Morphing wing">
            {'MORPHING WING'.split('').map((c, i) => (
              <span key={i} aria-hidden="true" style={{ animationDelay: `${2.55 + i * 0.045}s` }}>
                {c === ' ' ? ' ' : c}
              </span>
            ))}
          </strong>
          <span className="intro-rule" />
          <span className="intro-sub">
            {site === 'demo' ? 'Print Farm · Demo portal' : 'Print Farm'}
          </span>
        </div>
      </div>
      <button
        type="button"
        className="intro-skip"
        onClick={(e) => {
          e.stopPropagation();
          setPhase('leave');
        }}
      >
        Skip
      </button>
    </div>
  );
}
