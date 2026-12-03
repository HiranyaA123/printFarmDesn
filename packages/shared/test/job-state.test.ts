import { describe, expect, it } from 'vitest';
import {
  JOB_EVENTS,
  JOB_STATES,
  IllegalTransitionError,
  TERMINAL_STATES,
  allowedEvents,
  applyEvent,
  canTransition,
  isTerminal,
  legalEdges,
  transition,
  type JobEvent,
  type JobState,
} from '../src/index.ts';

// Written out by hand from BUILD_SPEC 4.1 + 12.6, deliberately not derived from the code.
const EXPECTED: Array<[JobState, JobEvent, JobState]> = [
  ['uploaded', 'check_started', 'checking'],
  ['uploaded', 'cancel', 'cancelled'],
  ['checking', 'check_retry', 'uploaded'],
  ['checking', 'rules_failed', 'needs_changes'],
  ['checking', 'check_passed', 'awaiting_approval'],
  ['checking', 'cancel', 'cancelled'],
  ['awaiting_approval', 'approve', 'queued'],
  ['awaiting_approval', 'reject', 'rejected'],
  ['awaiting_approval', 'cancel', 'cancelled'],
  ['queued', 'dispatch_started', 'dispatching'],
  ['queued', 'cancel', 'cancelled'],
  ['dispatching', 'print_started', 'printing'],
  ['dispatching', 'dispatch_failed', 'failed'],
  ['printing', 'print_finished', 'cooling'],
  ['printing', 'print_failed', 'failed'],
  ['cooling', 'arm_cycle_started', 'clearing'],
  ['cooling', 'manual_removal_required', 'needs_demo'],
  ['clearing', 'arm_cleared', 'ready'],
  ['clearing', 'arm_needs_demo', 'needs_demo'],
  ['needs_demo', 'plate_cleared', 'ready'],
  ['ready', 'collected', 'collected'],
  ['failed', 'requeue', 'queued'],
  // A demo changed the print settings: check again (BUILD_SPEC 12.12).
  ['awaiting_approval', 'recheck', 'uploaded'],
  ['queued', 'recheck', 'uploaded'],
  ['needs_changes', 'recheck', 'uploaded'],
  ['failed', 'recheck', 'uploaded'],
];

describe('job state machine', () => {
  it.each(EXPECTED)('%s --%s--> %s', (from, event, to) => {
    expect(transition(from, event)).toBe(to);
    expect(canTransition(from, event)).toBe(true);
  });

  it('has exactly the expected legal edges and no others', () => {
    const key = ([a, e, b]: [string, string, string]) => `${a}|${e}|${b}`;
    expect(
      legalEdges()
        .map((x) => key([x.from, x.event, x.to]))
        .sort()
    ).toEqual(EXPECTED.map(key).sort());
  });

  it('throws on every illegal (state, event) pair', () => {
    const legal = new Set(EXPECTED.map(([s, e]) => `${s}|${e}`));
    let illegal = 0;
    for (const state of JOB_STATES)
      for (const event of JOB_EVENTS) {
        if (legal.has(`${state}|${event}`)) continue;
        illegal++;
        expect(canTransition(state, event)).toBe(false);
        expect(() => transition(state, event)).toThrow(IllegalTransitionError);
      }
    expect(illegal).toBe(JOB_STATES.length * JOB_EVENTS.length - EXPECTED.length);
  });

  it('marks the right states terminal', () => {
    expect([...TERMINAL_STATES].sort()).toEqual(
      ['cancelled', 'collected', 'failed', 'needs_changes', 'rejected'].sort()
    );
    for (const s of TERMINAL_STATES)
      // Only a demo can reopen a finished job.
      expect(allowedEvents(s)).toEqual(
        s === 'failed' ? ['requeue', 'recheck'] : s === 'needs_changes' ? ['recheck'] : []
      );
    expect(isTerminal('ready')).toBe(false);
  });

  it('only allows cancelling before dispatch', () => {
    const cancellable = JOB_STATES.filter((s) => canTransition(s, 'cancel'));
    expect(cancellable.sort()).toEqual(['awaiting_approval', 'checking', 'queued', 'uploaded']);
  });

  it('can only reach ready through a clear plate (arm or demo)', () => {
    const intoReady = EXPECTED.filter(([, , to]) => to === 'ready').map(([, e]) => e);
    expect(intoReady.sort()).toEqual(['arm_cleared', 'plate_cleared']);
  });

  it('every state is reachable from uploaded', () => {
    const seen = new Set<JobState>(['uploaded']);
    const queue: JobState[] = ['uploaded'];
    while (queue.length) {
      const s = queue.shift()!;
      for (const e of allowedEvents(s)) {
        const next = transition(s, e);
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect([...seen].sort()).toEqual([...JOB_STATES].sort());
  });

  it('applyEvent records history and never mutates the input', () => {
    const job = {
      id: 'j1',
      state: 'uploaded' as JobState,
      stateHistory: [
        {
          state: 'uploaded' as JobState,
          event: 'created' as const,
          at: '2026-11-28T00:00:00.000Z',
          by: 'team:4L',
        },
      ],
    };
    const frozen = structuredClone(job);
    const next = applyEvent(job, 'check_started', 'farm', new Date('2026-11-28T00:01:00Z'));
    expect(next.state).toBe('checking');
    expect(next.stateHistory.at(-1)).toEqual({
      state: 'checking',
      event: 'check_started',
      at: '2026-11-28T00:01:00.000Z',
      by: 'farm',
    });
    expect(job).toEqual(frozen);
    expect(() => applyEvent(next, 'collected', 'demo:Sam', new Date())).toThrow(
      /not allowed in state "checking"/
    );
  });
});
