import { describe, expect, it } from 'vitest';
import {
  aiResultSchema,
  checkReportSchema,
  jobRecordSchema,
  pinSchema,
  plateSchema,
  printerRecordSchema,
  teamCodeSchema,
  teamCodes,
} from '../src/index.ts';

const report = {
  mesh: {
    triangles: 12,
    bboxMm: [20, 20, 20],
    watertight: true,
    volumeMm3: 8000,
    unitsSuspect: null,
  },
  candidates: [
    {
      id: 'auto',
      label: 'Auto',
      rotation: 'auto',
      ok: true,
      printSeconds: 900,
      filamentG: 4.2,
      supportG: 0,
      score: 900,
    },
    {
      id: 'face-1',
      label: 'Face 1',
      rotation: { xDeg: 90, yDeg: 0, zDeg: 0 },
      ok: false,
      error: 'Slicer timed out',
    },
  ],
  chosenId: 'auto',
  rules: [{ id: 'height', pass: true, value: 20, limit: 150, message: 'Height is fine.' }],
  rulesPass: true,
  previews: { views: ['top.png', 'front.png'] },
  aiStatus: 'disabled',
};

describe('team codes and PINs', () => {
  it('builds the 60-team dropdown in order', () => {
    const teams = teamCodes([1, 2, 3, 4], 'ABCDEFGHIJKLMNO');
    expect(teams).toHaveLength(60);
    expect(teams.slice(0, 2)).toEqual(['1A', '1B']);
    expect(teams.at(-1)).toBe('4O');
    expect(teams.every((t) => teamCodeSchema.safeParse(t).success)).toBe(true);
  });
  it('rejects malformed team codes and PINs', () => {
    for (const bad of ['4l', '44', 'L4', '10A', '', '4L '])
      expect(teamCodeSchema.safeParse(bad).success).toBe(false);
    expect(pinSchema.safeParse('024680').success).toBe(true);
    for (const bad of ['12345', '1234567', 'abcdef', ' 12345'])
      expect(pinSchema.safeParse(bad).success).toBe(false);
  });
});

describe('records', () => {
  it('parses a check report and a team job record', () => {
    expect(checkReportSchema.parse(report).chosenId).toBe('auto');
    const job = jobRecordSchema.parse({
      id: 'j1',
      teamId: '4L',
      title: 'Wing rib',
      studentNote: '',
      createdAt: '2026-11-28T01:00:00.000Z',
      state: 'awaiting_approval',
      stateHistory: [
        { state: 'uploaded', event: 'created', at: '2026-11-28T01:00:00.000Z', by: 'team:4L' },
      ],
      files: { stl: 'jobs/j1/model.stl', views: [] },
      checkReport: report,
      photos: [],
    });
    expect(job.teamId).toBe('4L');
  });

  it('rejects an AI result that would try to do more than advise', () => {
    expect(
      aiResultSchema.safeParse({ verdict: 'approve', flags: [], studentMessage: '', demoNote: '' })
        .success
    ).toBe(false);
    expect(
      aiResultSchema.safeParse({
        verdict: 'flag',
        flags: [{ type: 'fragile', detail: 'Thin hinge' }],
        studentMessage: 'x',
        demoNote: 'y',
      }).success
    ).toBe(true);
  });

  it('only accepts plate-clear provenance from a demo or the arm', () => {
    const printer = {
      id: 'p1',
      name: 'P1S 1',
      online: true,
      gcodeState: 'IDLE',
      progressPct: null,
      remainingMin: null,
      bedTempC: 25,
      nozzleTempC: 25,
      errors: [],
      currentPlateId: null,
      plateClear: true,
      plateClearSetBy: 'demo:Sam',
      plateClearSetAt: '2026-11-28T01:00:00.000Z',
      paused: false,
      armEnabled: false,
    };
    expect(printerRecordSchema.safeParse(printer).success).toBe(true);
    expect(printerRecordSchema.safeParse({ ...printer, plateClearSetBy: 'ai' }).success).toBe(
      false
    );
    expect(printerRecordSchema.safeParse({ ...printer, plateClearSetBy: 'arm:c-1' }).success).toBe(
      true
    );
  });

  it('describes a shared plate with one tag per part', () => {
    const fp = { xMm: 10, yMm: 10, wMm: 20, hMm: 15, angleDeg: 0 };
    const plate = plateSchema.parse({
      id: 'plate-1',
      createdAt: '2026-11-28T01:00:00.000Z',
      printerId: null,
      status: 'planned',
      parts: [
        { jobId: 'j1', teamId: '4L', part: fp, tag: { ...fp, yMm: 0, hMm: 8 }, inFlexZone: false },
        {
          jobId: 'j2',
          teamId: '1A',
          part: { ...fp, xMm: 60 },
          tag: { ...fp, xMm: 60, yMm: 0, hMm: 8 },
          inFlexZone: true,
        },
      ],
    });
    expect(new Set(plate.parts.map((p) => p.teamId)).size).toBe(2);
    expect(plateSchema.safeParse({ ...plate, parts: [] }).success).toBe(false);
  });
});
