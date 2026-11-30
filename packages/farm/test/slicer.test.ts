import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  rulesConfigSchema,
  type CheckReport,
  type PrintSettings,
} from '@print-farm/shared';
import { parse } from 'yaml';
import { extrusionStats, filamentGrams } from '../src/slicer/gcode-stats.ts';
import { materialSummary, readGcode3mf } from '../src/slicer/gcode3mf.ts';
import { OrcaSlicer, type Slicer } from '../src/slicer/runner.ts';
import { importProfiles } from '../src/slicer/profiles.ts';
import { candidateRules, chooseCandidate, meshRules, score } from '../src/rules/rules.ts';
import { checkModel } from '../src/pipeline/check.ts';

const root = path.join(import.meta.dirname, '..', '..', '..');
const fixture = (...p: string[]) => path.join(root, 'fixtures', ...p);
const rules = rulesConfigSchema.parse(
  parse(await readFile(path.join(root, 'config', 'rules.yaml'), 'utf8'))
);
const silent = createLogger('test', { level: 'silent' });
const realOutput = new Uint8Array(
  await readFile(fixture('gcode3mf', 'overhang-probe-orca-2.5.2.gcode.3mf'))
);

describe('G-code extrusion stats', () => {
  it('sums printed filament per feature in relative mode, ignoring retracts', () => {
    const g = [
      'M83',
      ';TYPE:Outer wall',
      'G1 X10 Y0 E1.5',
      'G1 E-0.8 F2100',
      'G1 E0.8',
      ';TYPE:Support',
      'G1 X20 E2 ; support line',
      'G0 X30',
      ';TYPE:Support interface',
      'G1 Y5 E0.5',
    ].join('\n');
    const s = extrusionStats(g);
    expect(s.totalMm).toBeCloseTo(4);
    expect(s.supportMm).toBeCloseTo(2.5);
    expect(s.byFeature).toEqual({ 'Outer wall': 1.5, Support: 2, 'Support interface': 0.5 });
  });

  it('handles absolute mode and G92 resets', () => {
    const g = [
      'M82',
      'G92 E0',
      ';TYPE:Inner wall',
      'G1 X1 E2',
      'G1 X2 E5',
      'G92 E0',
      ';TYPE:Support',
      'G1 X3 E1',
      'G1 E0.2',
      'G1 X4 E1.4',
    ].join('\n');
    const s = extrusionStats(g);
    // E1 -> E0.2 is a retract (not printed); E0.2 -> E1.4 prints 1.2 mm.
    expect(s.totalMm).toBeCloseTo(5 + 1 + 1.2);
    expect(s.supportMm).toBeCloseTo(2.2);
  });

  it('converts length to grams for 1.75 mm PLA', () => {
    expect(filamentGrams(1000)).toBeCloseTo(2.9825, 4);
  });
});

describe('reading a real OrcaSlicer 2.5.2 .gcode.3mf', () => {
  it('gets time, weight, thumbnail, footprint and height', async () => {
    const plate = await readGcode3mf(realOutput);
    expect(plate.printSeconds).toBe(1422);
    expect(plate.weightG).toBe(2.96);
    expect(plate.supportUsed).toBe(true);
    expect(Buffer.from(plate.thumbnail!.subarray(1, 4)).toString()).toBe('PNG');
    expect(plate.objectsBbox![2] - plate.objectsBbox![0]).toBeCloseTo(34.3, 1);
    expect(plate.maxZMm).toBe(24);
    expect(plate.stats.byFeature['Support']).toBeGreaterThan(0);
  });

  it('support grams are positive and total extrusion agrees with the slicer within 5%', async () => {
    const m = materialSummary(await readGcode3mf(realOutput));
    expect(m.supportG).toBeGreaterThan(0.05);
    expect(m.supportG).toBeLessThan(m.totalG);
    expect(m.mismatch).toBeLessThan(0.05);
  });

  it('refuses a zip that is not slicer output', async () => {
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file('hello.txt', 'hi');
    await expect(readGcode3mf(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(
      /slice_info/
    );
  });
});

type Cand = CheckReport['candidates'][number];
const cand = (o: Partial<Cand>): Cand => ({
  id: 'auto',
  label: 'x',
  rotation: 'auto',
  ok: true,
  printSeconds: 1800,
  filamentG: 10,
  supportG: 1,
  supportShare: 0.1,
  heightMm: 20,
  footprintMm: [40, 40],
  ...o,
});

describe('rules and scoring', () => {
  it('each rule passes inside its limit and fails with a fix outside it', () => {
    const ok = candidateRules(cand({}), rules);
    expect(ok.every((r) => r.pass)).toBe(true);
    expect(ok.map((r) => r.id)).toEqual([
      'plate_fit',
      'height',
      'print_time',
      'filament',
      'support_share',
    ]);
    const bad = candidateRules(
      cand({
        footprintMm: [250, 30],
        heightMm: 200,
        printSeconds: 300 * 60,
        filamentG: 150,
        supportShare: 0.5,
      }),
      rules
    );
    expect(bad.every((r) => !r.pass && r.fix)).toBe(true);
    expect(candidateRules(cand({ footprintMm: [240, 100] }), rules)[0]!.pass).toBe(true); // 246 mm of room
    expect(candidateRules(cand({ footprintMm: [100, 240] }), rules)[0]!.pass).toBe(true);
  });

  it('mesh rules explain inch exports and holes', () => {
    const tiny = meshRules(
      {
        triangles: 12,
        bboxMm: [0.8, 0.8, 0.4],
        watertight: true,
        badEdges: 0,
        volumeMm3: 0.2,
        unitsSuspect: 'too_small',
      },
      rules
    );
    expect(tiny[0]).toMatchObject({ id: 'units', pass: false });
    expect(tiny[0]!.fix).toMatch(/25\.4/);
    const open = meshRules(
      {
        triangles: 10,
        bboxMm: [20, 20, 20],
        watertight: false,
        badEdges: 4,
        volumeMm3: 0,
        unitsSuspect: null,
      },
      rules
    );
    expect(open[1]).toMatchObject({ id: 'watertight', pass: false, value: 4 });
  });

  it('score = time + k × support grams; the cheapest passing candidate wins, else the cheapest overall', () => {
    expect(score(cand({ printSeconds: 1000, supportG: 2 }), 600)).toBe(2200);
    const fast = { ...cand({ id: 'a', printSeconds: 900, heightMm: 200 }), score: 900 };
    const slow = { ...cand({ id: 'b', printSeconds: 2000 }), score: 2600 };
    const failed = cand({ id: 'c', ok: false });
    expect(chooseCandidate([fast, slow, failed], rules)!.id).toBe('b');
    expect(chooseCandidate([fast, { ...slow, heightMm: 300 }], rules)!.id).toBe('a');
    expect(chooseCandidate([failed], rules)).toBeNull();
  });
});

/** Returns the real fixture for every slice, or fails on demand. */
const fakeSlicer = (fail = new Set<string>()): Slicer & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    async slice(input, opts) {
      calls.push(`${path.basename(input)}:${opts.autoOrient ? 1 : 0}`);
      if ([...fail].some((f) => input.includes(f)))
        return { ok: false, bytes: null, error: 'Slicer error: boom', seconds: 0 };
      return { ok: true, bytes: realOutput, error: null, seconds: 0 };
    },
  };
};
// The settings the saved fixture was actually sliced with, so the farm's
// "were my settings applied?" check passes when the fake slicer returns it.
const FIXTURE_SETTINGS: PrintSettings = {
  layerHeightMm: 0.2,
  wallLoops: 2,
  infillPercent: 20,
  infillPattern: 'crosshatch',
  topLayers: 4,
  bottomLayers: 3,
  supports: 'normal',
  ironing: false,
};
// The real fixture has over 30% support, so the fake-slicer tests relax that one limit.
const run = async (
  stl: string,
  slicer: Slicer,
  r = { ...rules, maxSupportShare: 1 },
  printSettings: PrintSettings = FIXTURE_SETTINGS
) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'farm-test-'));
  try {
    return await checkModel(stl, {
      rules: r,
      slicer,
      workDir,
      orientationCandidates: 4,
      minFaceAreaMm2: 25,
      supportPenaltySecondsPerGram: 600,
      log: silent,
      printSettings,
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};

describe('check pipeline (fake slicer)', () => {
  it('slices auto with --orient 1 and each flat face with --orient 0, and builds a valid report', async () => {
    const slicer = fakeSlicer();
    const { report, thumbnail } = await run(fixture('stl', 'bridge-overhang.stl'), slicer);
    expect(slicer.calls).toEqual([
      'bridge-overhang.stl:1',
      'face-1.stl:0',
      'face-2.stl:0',
      'face-3.stl:0',
    ]);
    expect(report.rulesPass).toBe(true);
    expect(report.candidates[0]).toMatchObject({
      id: 'auto',
      ok: true,
      printSeconds: 1422,
      filamentG: 2.96,
      heightMm: 24,
    });
    // With the real limits the same slice fails on support share, with a fix for the team.
    const strict = await run(fixture('stl', 'bridge-overhang.stl'), fakeSlicer(), rules);
    expect(strict.report.rules.find((r) => !r.pass)).toMatchObject({ id: 'support_share' });
    expect(report.chosenId).not.toBeNull();
    expect(thumbnail).not.toBeNull();
  });

  it('does not slice models that fail the mesh checks', async () => {
    for (const [file, rule] of [
      ['open-mesh.stl', 'watertight'],
      ['inches-tiny.stl', 'units'],
    ] as const) {
      const slicer = fakeSlicer();
      const { report } = await run(fixture('stl', file), slicer);
      expect(slicer.calls).toEqual([]);
      expect(report.rulesPass).toBe(false);
      expect(report.rules.find((r) => !r.pass)!.id).toBe(rule);
    }
  });

  it('keeps going when one candidate fails to slice, and fails clearly when all do', async () => {
    const partial = await run(
      fixture('stl', 'bridge-overhang.stl'),
      fakeSlicer(new Set(['face-1']))
    );
    expect(partial.report.candidates.find((c) => c.id === 'face-1')).toMatchObject({
      ok: false,
      error: 'Slicer error: boom',
    });
    expect(partial.report.rulesPass).toBe(true);
    const none = await run(fixture('stl', 'cube-20mm.stl'), fakeSlicer(new Set(['.stl'])));
    expect(none.report).toMatchObject({ rulesPass: false, chosenId: null });
  });
});

describe('job print settings', () => {
  it('flags a candidate when the sliced file does not use the chosen settings', async () => {
    const { report } = await run(fixture('stl', 'cube-20mm.stl'), fakeSlicer(), undefined, {
      ...FIXTURE_SETTINGS,
      wallLoops: 5,
      infillPattern: 'gyroid',
    });
    expect(report.rulesPass).toBe(false);
    expect(report.candidates[0]!.error).toMatch(
      /did not apply these settings: wall_loops, sparse_infill_pattern/
    );
  });

  it('reads the settings block OrcaSlicer writes', async () => {
    const plate = await readGcode3mf(realOutput);
    expect(plate.settings).toMatchObject({
      layer_height: '0.2',
      wall_loops: '2',
      sparse_infill_density: '20%',
      enable_support: '1',
    });
  });
});

describe('profile import', () => {
  it('turns a saved OrcaSlicer project into flattened settings files', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'farm-profiles-'));
    try {
      const info = await importProfiles(realOutput, dir, 'probe.3mf');
      expect(info).toMatchObject({
        printer: 'probe machine',
        process: 'probe process',
        filament: 'probe pla',
        filamentType: 'PLA',
        layerHeight: '0.2',
      });
      expect(info.warnings.join(' ')).toMatch(/not a P1S/); // the probe config isn't the lab's printer
      const machine = JSON.parse(await readFile(path.join(dir, 'machine.json'), 'utf8'));
      expect(machine).toMatchObject({
        type: 'machine',
        inherits: '',
        layer_change_gcode: 'G92 E0',
      });
      expect(Object.keys(machine).length).toBeGreaterThan(500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// Real OrcaSlicer, when installed (skipped elsewhere, e.g. CI). ORCA_SLICER overrides.
const orca = (() => {
  const candidates = [
    process.env.ORCA_SLICER,
    'C:/Program Files/OrcaSlicer/orca-slicer.exe', // official Windows installer
  ].filter((p): p is string => !!p);
  const found = candidates.find((p) => existsSync(p));
  if (found) return found;
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['orca-slicer'], {
      stdio: 'ignore',
    });
    return 'orca-slicer';
  } catch {
    return null;
  }
})();
describe.skipIf(!orca)('check pipeline with real OrcaSlicer (probe profile)', () => {
  const real = new OrcaSlicer({
    executable: orca!,
    datadir: path.join(os.tmpdir(), 'farm-test-orca-datadir'),
    profiles: {
      machine: fixture('orca-probe', 'machine.json'),
      process: fixture('orca-probe', 'process.json'),
      filament: fixture('orca-probe', 'filament.json'),
    },
    timeoutSeconds: 120,
    lowPriority: true,
  });
  it('applies the team settings: more walls and infill use more plastic and time', async () => {
    const light = {
      ...FIXTURE_SETTINGS,
      wallLoops: 1,
      infillPercent: 0,
      infillPattern: 'grid' as const,
      supports: 'off' as const,
    };
    const heavy = {
      ...FIXTURE_SETTINGS,
      wallLoops: 5,
      infillPercent: 60,
      infillPattern: 'gyroid' as const,
      layerHeightMm: 0.12,
      supports: 'off' as const,
    };
    const a = (await run(fixture('stl', 'cube-20mm.stl'), real, rules, light)).report;
    const b = (await run(fixture('stl', 'cube-20mm.stl'), real, rules, heavy)).report;
    const chosen = (r: typeof a) => r.candidates.find((c) => c.id === r.chosenId)!;
    expect(chosen(b).filamentG!).toBeGreaterThan(chosen(a).filamentG! * 1.5);
    expect(chosen(b).printSeconds!).toBeGreaterThan(chosen(a).printSeconds!);
  }, 120_000);

  it.each([
    ['cube-20mm.stl', true, null],
    ['bridge-overhang.stl', true, null],
    ['tall-180mm.stl', true, null], // laid on its side by the chosen orientation
    ['too-big-300mm.stl', false, 'plate_fit'],
    ['inches-tiny.stl', false, 'units'],
    ['open-mesh.stl', false, 'watertight'],
  ])(
    '%s gives the expected verdict',
    async (file, pass, failedRule) => {
      const { report } = await run(fixture('stl', file), real, rules);
      expect(report.rulesPass).toBe(pass);
      if (failedRule) expect(report.rules.find((r) => !r.pass)!.id).toBe(failedRule);
      else expect(report.candidates.filter((c) => c.ok).length).toBeGreaterThan(1);
    },
    120_000
  );
});
