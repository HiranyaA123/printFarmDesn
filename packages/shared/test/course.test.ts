import { describe, expect, it } from 'vitest';
import {
  CLEAR_MINUTES,
  courseSettingsSchema,
  fairOrder,
  farmPrinterFreeIn,
  forecastQueue,
  jobMinutes,
  nextDeadline,
  START_MINUTES,
} from '../src/course.ts';

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min)).toISOString();

describe('fair queue (BUILD_SPEC 12.15)', () => {
  it('lets teams take turns, oldest approval first within a round', () => {
    const jobs = [
      { id: 'a1', teamId: '1A', approvedAt: at(0) },
      { id: 'a2', teamId: '1A', approvedAt: at(1) },
      { id: 'a3', teamId: '1A', approvedAt: at(2) },
      { id: 'b1', teamId: '2B', approvedAt: at(3) },
      { id: 'c1', teamId: '3C', approvedAt: at(4) },
      { id: 'b2', teamId: '2B', approvedAt: at(5) },
    ];
    expect(fairOrder(jobs).map((j) => j.id)).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
  });

  it('keeps the incoming order for ties and is stable for one team', () => {
    const same = ['x', 'y', 'z'].map((id) => ({ id, teamId: '1A', approvedAt: at(0) }));
    expect(fairOrder(same).map((j) => j.id)).toEqual(['x', 'y', 'z']);
    expect(fairOrder([])).toEqual([]);
  });
});

describe('ready-by estimate', () => {
  const now = new Date(at(0));
  it('gives each job to the printer that is free first', () => {
    const f = forecastQueue(
      [
        { id: 'j1', minutes: 60 },
        { id: 'j2', minutes: 30 },
        { id: 'j3', minutes: 10 },
      ],
      [{ freeInMin: 0 }, { freeInMin: 15 }],
      now
    );
    const mins = (id: string) => (Date.parse(f.get(id)!.readyAt) - now.getTime()) / 60_000;
    expect(mins('j1')).toBe(START_MINUTES + 60 + CLEAR_MINUTES);
    expect(mins('j2')).toBe(15 + START_MINUTES + 30 + CLEAR_MINUTES);
    // j3 waits for whichever is free first: printer 2 at 15+5+30+20 = 70, printer 1 at 85.
    expect(mins('j3')).toBe(70 + START_MINUTES + 10 + CLEAR_MINUTES);
    expect(f.get('j3')!.position).toBe(3);
  });

  it('gives no time without printers', () => {
    expect(forecastQueue([{ id: 'j', minutes: 5 }], [], now).size).toBe(0);
  });

  it('knows when a printer is free and how long a job prints', () => {
    const base = { remainingMin: null, currentPlateId: null, plateClear: true, paused: false };
    expect(farmPrinterFreeIn({ ...base, gcodeState: 'IDLE' })).toBe(0);
    expect(farmPrinterFreeIn({ ...base, gcodeState: 'RUNNING', remainingMin: 42 })).toBe(
      42 + CLEAR_MINUTES
    );
    expect(farmPrinterFreeIn({ ...base, gcodeState: 'FINISH', currentPlateId: 'plate-1' })).toBe(
      CLEAR_MINUTES
    );
    expect(farmPrinterFreeIn({ ...base, gcodeState: 'IDLE', plateClear: false })).toBe(
      CLEAR_MINUTES
    );
    expect(jobMinutes(1800, 3)).toBe(90);
    expect(jobMinutes(undefined, 2)).toBe(0);
  });
});

describe('course settings', () => {
  it('fill in defaults and find the next deadline', () => {
    const c = courseSettingsSchema.parse({});
    expect(c.collection.windowHours).toBe(48);
    expect(c.maxCopies).toBe(10);
    expect(c.tips.length).toBeGreaterThan(0);
    const deadlines = [
      { id: 'b', title: 'Final', dueAt: at(300) },
      { id: 'a', title: 'Past', dueAt: at(-60) },
      { id: 'c', title: 'Prototype', dueAt: at(100) },
    ];
    expect(nextDeadline(deadlines, new Date(at(0)))?.title).toBe('Prototype');
    expect(nextDeadline(deadlines, new Date(at(400)))).toBeNull();
  });

  it('give every tip a picture, keeping the starter ones saved before pictures existed', () => {
    const c = courseSettingsSchema.parse({
      tips: [
        { id: 'strength', title: 'Layers', body: '' },
        { id: 'mine', title: 'Our tip', body: '' },
        { id: 'w', title: 'Wing', body: '', icon: 'wing' },
      ],
    });
    expect(c.tips.map((t) => t.icon)).toEqual(['layers', 'idea', 'wing']);
    expect(courseSettingsSchema.parse({}).tips.every((t) => t.icon !== 'idea')).toBe(true);
    expect(
      courseSettingsSchema.safeParse({ tips: [{ id: 'x', title: 'X', body: '', icon: 'rocket' }] })
        .success
    ).toBe(false);
  });

  it('refuse values out of range', () => {
    expect(courseSettingsSchema.safeParse({ maxCopies: 0 }).success).toBe(false);
    expect(
      courseSettingsSchema.safeParse({ collection: { location: '', windowHours: 0, note: '' } })
        .success
    ).toBe(false);
    expect(
      courseSettingsSchema.safeParse({ deadlines: [{ id: 'd', title: '', dueAt: at(1) }] }).success
    ).toBe(false);
  });
});
