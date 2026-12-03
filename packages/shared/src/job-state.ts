// The job lifecycle (BUILD_SPEC 4.1, extended by 12.6). Pure functions only:
// (state, event) -> next state, throwing on anything not listed here.

export const JOB_STATES = [
  'uploaded',
  'checking',
  'needs_changes',
  'awaiting_approval',
  'rejected',
  'queued',
  'dispatching',
  'printing',
  'cooling',
  'clearing',
  'needs_demo',
  'ready',
  'collected',
  'failed',
  'cancelled',
] as const;
export type JobState = (typeof JOB_STATES)[number];

export const JOB_EVENTS = [
  'check_started', // farm picked the job up for checking
  'check_retry', // a check was interrupted (e.g. farm restart); check again
  'rules_failed', // a rule failed: the team must change the model and resubmit
  'check_passed', // rules passed (AI notes, if any, are advisory only)
  'approve', // demo approved
  'reject', // demo rejected, with a message
  'cancel', // team or demo cancelled before dispatch
  'dispatch_started', // plate clear confirmed, upload to printer begun
  'dispatch_failed', // printer never started (upload/start error or timeout)
  'print_started', // printer reported PREPARE or RUNNING
  'print_failed', // printer reported FAILED or the print was stopped
  'print_finished', // printer reported FINISH
  'arm_cycle_started', // bed cooled, arm cycle requested
  'manual_removal_required', // no arm on this printer, or the arm is unavailable
  'arm_cleared', // arm cleared the plate (and a demo confirmed, while required)
  'arm_needs_demo', // arm gave up, aborted or faulted
  'plate_cleared', // a demo removed the part and pressed "Plate cleared"
  'collected', // the team collected the part
  'requeue', // a demo put a failed job back in the queue (BUILD_SPEC 12.4)
  'recheck', // a demo changed the print settings; check again (BUILD_SPEC 12.12)
] as const;
export type JobEvent = (typeof JOB_EVENTS)[number];

const TRANSITIONS: Readonly<Record<JobState, Readonly<Partial<Record<JobEvent, JobState>>>>> = {
  uploaded: { check_started: 'checking', cancel: 'cancelled' },
  checking: {
    check_retry: 'uploaded',
    rules_failed: 'needs_changes',
    check_passed: 'awaiting_approval',
    cancel: 'cancelled',
  },
  needs_changes: { recheck: 'uploaded' },
  awaiting_approval: {
    approve: 'queued',
    reject: 'rejected',
    cancel: 'cancelled',
    recheck: 'uploaded',
  },
  rejected: {},
  queued: { dispatch_started: 'dispatching', cancel: 'cancelled', recheck: 'uploaded' },
  dispatching: { print_started: 'printing', dispatch_failed: 'failed' },
  printing: { print_finished: 'cooling', print_failed: 'failed' },
  cooling: { arm_cycle_started: 'clearing', manual_removal_required: 'needs_demo' },
  clearing: { arm_cleared: 'ready', arm_needs_demo: 'needs_demo' },
  needs_demo: { plate_cleared: 'ready' },
  ready: { collected: 'collected' },
  collected: {},
  failed: { requeue: 'queued', recheck: 'uploaded' },
  cancelled: {},
};

/** Events only a demo can send to a finished job; the job still counts as finished for the team. */
const DEMO_REOPEN_EVENTS: readonly JobEvent[] = ['requeue', 'recheck'];

export class IllegalTransitionError extends Error {
  readonly state: JobState;
  readonly event: JobEvent;
  constructor(state: JobState, event: JobEvent) {
    super(`Illegal job transition: "${event}" is not allowed in state "${state}".`);
    this.name = 'IllegalTransitionError';
    this.state = state;
    this.event = event;
  }
}

export function transition(state: JobState, event: JobEvent): JobState {
  const next = TRANSITIONS[state]?.[event];
  if (!next) throw new IllegalTransitionError(state, event);
  return next;
}

export function canTransition(state: JobState, event: JobEvent): boolean {
  return TRANSITIONS[state]?.[event] !== undefined;
}

/** Events that are legal from a state, e.g. to decide which buttons to show. */
export function allowedEvents(state: JobState): JobEvent[] {
  return Object.keys(TRANSITIONS[state]) as JobEvent[];
}

/** Finished from the team's point of view: nothing happens unless a demo reopens it. */
export const TERMINAL_STATES: readonly JobState[] = JOB_STATES.filter((s) =>
  allowedEvents(s).every((e) => DEMO_REOPEN_EVENTS.includes(e))
);
export const isTerminal = (state: JobState): boolean => TERMINAL_STATES.includes(state);

/** Every legal edge, for tests and documentation. */
export function legalEdges(): Array<{ from: JobState; event: JobEvent; to: JobState }> {
  return JOB_STATES.flatMap((from) =>
    allowedEvents(from).map((event) => ({ from, event, to: transition(from, event) }))
  );
}

export interface StateHistoryEntry {
  state: JobState;
  event: JobEvent | 'created';
  at: string; // ISO time
  by: string; // "team:4L", "demo:<name>", "farm", "arm:<cycleId>"
}

/** Apply an event to anything carrying a state and history, returning a new object. */
export function applyEvent<T extends { state: JobState; stateHistory: StateHistoryEntry[] }>(
  job: T,
  event: JobEvent,
  by: string,
  at: Date
): T {
  const state = transition(job.state, event);
  return {
    ...job,
    state,
    stateHistory: [...job.stateHistory, { state, event, at: at.toISOString(), by }],
  };
}
