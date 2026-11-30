// Pieces shared by the team and demo portals.
import { useEffect, useState, type ReactNode } from 'react';
import type { JobState } from '@print-farm/shared';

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
  return <span className={`chip chip-${TONE[state]}`}>{label ?? STATE_LABEL[state]}</span>;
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

export function Header({
  title,
  subtitle,
  right,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
}) {
  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          ▦
        </span>
        <div>
          <strong>{title}</strong>
          {subtitle && <span className="muted"> · {subtitle}</span>}
        </div>
      </div>
      <div className="topbar-right">{right}</div>
    </header>
  );
}
