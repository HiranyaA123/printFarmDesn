// Pieces shared by the team and demo portals.
import { useEffect, useState, type ReactNode } from 'react';
import type { JobState } from '@print-farm/shared';
import type { CourseSettings } from '@print-farm/shared/course';
import { api } from './api.ts';

export const STATE_LABEL: Record<JobState, string> = {
  uploaded: 'Waiting for checks',
  checking: 'Being checked',
  needs_changes: 'Needs changes',
  awaiting_approval: 'Waiting for a demo',
  rejected: 'Not approved',
  queued: 'Approved, in the queue',
  dispatching: 'Sending to printer',
  printing: 'Printing',
  cooling: 'Cooling down',
  clearing: 'Being removed',
  needs_demo: 'Being removed',
  ready: 'Ready to collect',
  collected: 'Collected',
  failed: 'Print failed',
  cancelled: 'Cancelled',
};

const TONE: Record<JobState, 'neutral' | 'info' | 'good' | 'warn' | 'bad'> = {
  uploaded: 'neutral',
  checking: 'info',
  needs_changes: 'warn',
  awaiting_approval: 'info',
  rejected: 'bad',
  queued: 'info',
  dispatching: 'info',
  printing: 'info',
  cooling: 'info',
  clearing: 'info',
  needs_demo: 'info',
  ready: 'good',
  collected: 'neutral',
  failed: 'bad',
  cancelled: 'neutral',
};

export function StateChip({ state, label }: { state: JobState; label?: string }) {
  return (
    <span className={`chip chip-${TONE[state]}`}>
      <i aria-hidden="true" />
      {label ?? STATE_LABEL[state]}
    </span>
  );
}

/** Where the official UNSW logo goes (packages/portal/src/web/public/brand/); RUNBOOK "Branding". */
const UNSW_LOGO_FILES = ['/brand/unsw-logo.png', '/brand/unsw-logo.svg'];

/** The UNSW logo if its file is there; plain text until it is (BUILD_SPEC 12.13). */
export function UnswLogo() {
  const [i, setI] = useState(0);
  if (i >= UNSW_LOGO_FILES.length) return <span className="unsw-wordmark">UNSW Sydney</span>;
  return (
    <img
      className="unsw-logo"
      src={UNSW_LOGO_FILES[i]}
      alt="UNSW Sydney"
      onError={() => setI((n) => n + 1)}
    />
  );
}

/** The Print Farm mark: stacked print layers on UNSW yellow. */
export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#FFE600" />
      <rect x="7" y="20" width="18" height="4" rx="1.5" fill="#000" />
      <rect x="9" y="14" width="14" height="4" rx="1.5" fill="#000" />
      <rect x="11" y="8" width="10" height="4" rx="1.5" fill="#000" />
    </svg>
  );
}

export const formatTime = (iso: string) =>
  new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));

export const formatMinutes = (seconds?: number) => {
  if (seconds === undefined) return '—';
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

export function useHashRoute(): string {
  const [hash, setHash] = useState(() => location.hash.slice(1) || '/');
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || '/');
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}

/** Re-run `load` every `ms` while the tab is visible. */
export function usePoll(load: () => void, ms: number, deps: unknown[] = []) {
  useEffect(() => {
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), ms);
    return () => clearInterval(timer);
  }, deps);
}

export function Notice({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warn' | 'bad' | 'good';
  children: ReactNode;
}) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'bad' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Timeline({
  history,
}: {
  history: Array<{ state: JobState; at: string; by: string; reason: string | null }>;
}) {
  return (
    <ol className="timeline">
      {history.map((h, i) => (
        <li key={i}>
          <StateChip state={h.state} />
          <span className="muted">
            {formatTime(h.at)} · {h.by.startsWith('team:') ? 'your team' : h.by}
          </span>
          {h.reason && <p className="timeline-reason">{h.reason}</p>}
        </li>
      ))}
    </ol>
  );
}

/** The full-width UNSW-yellow band at the top of a page. */
export function Hero({
  eyebrow,
  title,
  children,
  actions,
}: {
  eyebrow?: string;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="hero">
      <div className="hero-text">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        {children && <div className="hero-lead">{children}</div>}
      </div>
      {actions && <div className="hero-actions">{actions}</div>}
    </section>
  );
}

export function Header({
  context,
  home = '#/',
  right,
}: {
  /** Who is signed in, e.g. "Team 4L" or "Demo · Sam". */
  context?: string;
  home?: string;
  right?: ReactNode;
}) {
  return (
    <header className="topbar">
      <a className="brand" href={home} aria-label="Print Farm home">
        <UnswLogo />
        <span className="brand-divider" aria-hidden="true" />
        <BrandMark />
        <span className="brand-text">
          <strong>Print Farm</strong>
          <span>DESN1000 · Morphing Wing</span>
        </span>
      </a>
      <div className="topbar-right">
        {context && <span className="context">{context}</span>}
        {right}
      </div>
    </header>
  );
}

// ---------- course settings (BUILD_SPEC 12.15) ----------
let courseCache: Promise<CourseSettings> | null = null;
/** Where to collect, deadlines and design tips; loaded once per page (reload after saving). */
export function loadCourse(fresh = false): Promise<CourseSettings> {
  if (!courseCache || fresh)
    courseCache = api<CourseSettings>('/api/course').catch((e: Error) => {
      courseCache = null;
      throw e;
    });
  return courseCache;
}
export function useCourse(): CourseSettings | null {
  const [course, setCourse] = useState<CourseSettings | null>(null);
  useEffect(() => {
    loadCourse().then(setCourse, () => undefined);
  }, []);
  return course;
}

/** "in 3 days", "in 5 hours", "2 days ago". */
export function fromNow(iso: string, now = Date.now()): string {
  const ms = Date.parse(iso) - now;
  const abs = Math.abs(ms);
  const unit =
    abs >= 2 * 86_400_000
      ? `${Math.round(abs / 86_400_000)} days`
      : abs >= 2 * 3_600_000
        ? `${Math.round(abs / 3_600_000)} hours`
        : `${Math.max(1, Math.round(abs / 60_000))} minutes`;
  return ms >= 0 ? `in ${unit}` : `${unit} ago`;
}

/** A short day and time, e.g. "Tue 3 Dec, 3:40 pm". */
export const formatDay = (iso: string) =>
  new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));

/** Hours and minutes of printing, e.g. "3 h 20 min". */
export const formatHours = (minutes: number) => {
  const m = Math.round(minutes);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
};
