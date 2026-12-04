import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { JobState, PrinterRecord } from '@print-farm/shared';
import type { DemoJobView } from '../../server/jobs.ts';
import type { TeamUsage } from '../../server/course.ts';
import {
  TIP_ICON_LABELS,
  TIP_ICONS,
  type CourseSettings,
  type Deadline,
  type Tip,
  type TipIcon as TipIconName,
} from '@print-farm/shared/course';
import { TipIcon } from '../tip-icons.tsx';
import { api, fileUrl } from '../api.ts';
import { describeSettings } from '@print-farm/shared/settings-labels';
import type { PrintSettings } from '@print-farm/shared/print-settings';
import { SettingsPicker, type PrintOptions } from '../team/SettingsPicker.tsx';
import {
  Field,
  formatDay,
  formatHours,
  formatMinutes,
  formatTime,
  fromNow,
  Header,
  loadCourse,
  Hero,
  Notice,
  STATE_LABEL,
  StateChip,
  Timeline,
  useHashRoute,
  usePoll,
} from '../common.tsx';

type Me = {
  auth: { kind: 'team'; teamId: string } | { kind: 'demo'; name: string } | null;
  authMode: 'pin' | 'dev';
};

export function DemoApp() {
  const [me, setMe] = useState<Me | null>(null);
  const refresh = useCallback(() => {
    api<Me>('/api/me').then(setMe, () => setMe({ auth: null, authMode: 'pin' }));
  }, []);
  useEffect(refresh, [refresh]);
  if (!me) return <p className="loading">Loading…</p>;
  if (me.auth?.kind !== 'demo')
    return <DemoLogin devMode={me.authMode === 'dev'} onDone={refresh} />;
  return <DemoHome name={me.auth.name} onLogout={refresh} />;
}

function DemoLogin({ devMode, onDone }: { devMode: boolean; onDone: () => void }) {
  const [username, setUsername] = useState('demo');
  const [password, setPassword] = useState('');
  const [name, setName] = useState(() => localStorage.getItem('pf-demo-name') ?? '');
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      await api('/api/demo/login', { body: { username, password, name } });
      try {
        localStorage.setItem('pf-demo-name', name);
      } catch {
        /* private browsing */
      }
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <main className="narrow">
      <Header context="Demo portal" />
      <Hero eyebrow="Staff only" title="Demo sign-in">
        Approve prints, run the printers and hand out parts.
      </Hero>
      <section className="card login">
        <form onSubmit={submit} className="stack">
          <Field label="Username">
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              required
            />
          </Field>
          <Field label="Password">
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </Field>
          <Field label="Your name" hint="Shown in the activity log next to what you do.">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
          </Field>
          {error && <Notice tone="bad">{error}</Notice>}
          <button className="primary">Sign in</button>
        </form>
        {devMode && (
          <div className="dev">
            <button
              onClick={() =>
                api('/api/dev/login', { body: { as: 'demo' } }).then(onDone, (e: Error) =>
                  setError(e.message)
                )
              }
            >
              Log in as test demo
            </button>
          </div>
        )}
      </section>
    </main>
  );
}

const TABS = [
  ['queue', 'Approvals'],
  ['printers', 'Printers'],
  ['shelf', 'Ready shelf'],
  ['jobs', 'All prints'],
  ['teams', 'Teams & usage'],
  ['activity', 'Activity'],
  ['settings', 'Settings'],
] as const;

function DemoHome({ name, onLogout }: { name: string; onLogout: () => void }) {
  const route = useHashRoute();
  const tab = route.split('/')[1] || 'queue';
  const [counts, setCounts] = useState<Record<JobState, number> | null>(null);
  usePoll(
    () => api<Record<JobState, number>>('/api/demo/counts').then(setCounts, () => undefined),
    15_000
  );
  const badge: Partial<Record<string, number>> = {
    queue: counts?.awaiting_approval,
    printers: counts ? counts.needs_demo : undefined,
    shelf: counts?.ready,
  };
  return (
    <main className="wide">
      <Header
        context={`Demo · ${name}`}
        right={
          <button
            className="ghost"
            onClick={() => api('/api/logout', { body: {} }).finally(onLogout)}
          >
            Sign out
          </button>
        }
      />
      <Alerts />
      <nav className="tabs" aria-label="Demo sections">
        {TABS.map(([id, label]) => (
          <a
            key={id}
            href={`#/${id}`}
            className={tab === id ? 'active' : ''}
            aria-current={tab === id ? 'page' : undefined}
          >
            {label}
            {!!badge[id] && <span className="badge">{badge[id]}</span>}
          </a>
        ))}
      </nav>
      {tab === 'queue' && <Queue />}
      {tab === 'printers' && <Printers />}
      {tab === 'shelf' && <Shelf />}
      {tab === 'jobs' && <AllJobs />}
      {tab === 'teams' && <Teams />}
      {tab === 'activity' && <Activity />}
      {tab === 'settings' && <Settings />}
    </main>
  );
}

// ---------- approval queue ----------
// Each print is one collapsed row with the facts a demo needs and quick Approve /
// Reject; expanding it shows the views, orientations, rules, AI notes and settings.
function Queue() {
  const [jobs, setJobs] = useState<DemoJobView[] | null>(null);
  const [options, setOptions] = useState<PrintOptions | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<DemoJobView[]>('/api/demo/queue').then(setJobs, (e: Error) => setError(e.message));
  usePoll(load, 20_000);
  useEffect(() => {
    api<PrintOptions>('/api/print-options').then(setOptions, () => undefined);
  }, []);
  const clean = jobs?.filter((j) => j.clean) ?? [];
  const approveClean = async () => {
    if (
      !confirm(
        `Approve ${clean.length} print${clean.length > 1 ? 's' : ''} with no warnings (#${clean.map((j) => j.number).join(', #')})?`
      )
    )
      return;
    try {
      const r = await api<{ approved: number[]; skipped: number[] }>('/api/demo/approve-clean', {
        body: { ids: clean.map((j) => j.id) },
      });
      if (r.skipped.length)
        setError(
          `Approved ${r.approved.length}. #${r.skipped.join(', #')} changed meanwhile; open them to check.`
        );
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!jobs)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  return (
    <div className="approvals">
      <Outlook />
      {error && <Notice tone="bad">{error}</Notice>}
      {!jobs.length && <p className="empty-line">Nothing waiting for approval.</p>}
      {jobs.length > 0 && (
        <div className="approvals-head">
          <p className="muted small">
            {jobs.length} waiting · oldest first · open a print to see its orientations, checks and
            settings
          </p>
          {clean.length > 0 && (
            <button className="primary" onClick={approveClean}>
              Approve {clean.length} with no warnings
            </button>
          )}
        </div>
      )}
      {jobs.map((j) => (
        <ApprovalCard
          key={j.id}
          job={j}
          options={options}
          open={open === j.id}
          onToggle={() => setOpen(open === j.id ? null : j.id)}
          onDone={() => {
            if (open === j.id) setOpen(null);
            load();
          }}
        />
      ))}
    </div>
  );
}

const REJECT_REASONS = [
  'This is not part of the DESN1000 coursework.',
  'The part is too big for the printers. Split it into smaller pieces that join together.',
  'Some walls are too thin to print. Make them at least 1 mm thick.',
  'Please talk to a demo in the lab before printing this.',
];

function ApprovalCard({
  job,
  options,
  open,
  onToggle,
  onDone,
}: {
  job: DemoJobView;
  options: PrintOptions | null;
  open: boolean;
  onToggle: () => void;
  onDone: () => void;
}) {
  const report = job.checkReport!;
  const [candidate, setCandidate] = useState(report.chosenId ?? '');
  const [rejecting, setRejecting] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (url: string, body: unknown) => {
    setError('');
    setBusy(true);
    try {
      await api(url, { body });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const flags = report.ai?.flags ?? [];
  const chosen = report.candidates.find((c) => c.id === candidate);
  const settings = job.printSettings;
  const custom =
    !!settings && !!options && JSON.stringify(settings) !== JSON.stringify(options.limits.defaults);
  const thumb =
    job.files.find((f) => f.kind === 'thumbnail') ?? job.files.find((f) => f.kind === 'view');
  const startReject = () => {
    if (!open) onToggle();
    setRejecting(true);
  };
  return (
    <article className={`card approval${open ? ' open' : ''}`}>
      <div className="approval-row">
        <button
          type="button"
          className="approval-toggle"
          aria-expanded={open}
          onClick={onToggle}
          title={open ? 'Hide details' : 'Show details'}
        >
          {thumb ? (
            <img
              className="approval-thumb"
              src={fileUrl(job.id, thumb.name)}
              alt=""
              loading="lazy"
            />
          ) : (
            <span className="approval-thumb" />
          )}
          <span className="team-code">{job.teamId}</span>
          <span className="approval-title">
            <strong>
              #{job.number} {job.title}
            </strong>
            <span className="muted small">
              {chosen
                ? `${formatMinutes(chosen.printSeconds)} · ${chosen.filamentG?.toFixed(0) ?? '—'} g${
                    chosen.supportG ? ` (${chosen.supportG.toFixed(0)} g support)` : ''
                  } · ${chosen.heightMm?.toFixed(0) ?? '—'} mm tall`
                : 'No orientation chosen'}{' '}
              · uploaded {formatTime(job.createdAt)}
            </span>
          </span>
          <span className="approval-flags">
            {job.copies > 1 && <Tag tone="info">{job.copies} copies</Tag>}
            {flags.length > 0 && <Tag tone="warn">AI flagged {flags.length}</Tag>}
            {settings?.supports === 'off' && <Tag tone="warn">No supports</Tag>}
            {job.orientation && <Tag tone="info">Team picked orientation</Tag>}
            {custom && <Tag tone="info">Custom settings</Tag>}
            {job.studentNote && <Tag tone="info">Note</Tag>}
          </span>
          <span className="chev" aria-hidden="true" />
        </button>
        <div className="approval-quick">
          <button
            className="primary"
            disabled={busy || !chosen?.ok}
            onClick={() => act(`/api/demo/jobs/${job.id}/approve`, { candidateId: candidate })}
          >
            Approve
          </button>
          <button disabled={busy} onClick={startReject}>
            Reject
          </button>
        </div>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {open && (
        <div className="approval-body">
          {job.studentNote && <p className="student-note">“{job.studentNote}”</p>}
          <div className="gallery small">
            {job.files
              .filter((f) => f.kind === 'view' || f.kind === 'thumbnail')
              .map((f) => (
                <a key={f.name} href={fileUrl(job.id, f.name)} target="_blank" rel="noreferrer">
                  <img src={fileUrl(job.id, f.name)} alt={f.name} loading="lazy" />
                </a>
              ))}
          </div>
          <h3 className="sub">Orientation</h3>
          <table className="candidates">
            <thead>
              <tr>
                <th>Use</th>
                <th>Orientation</th>
                <th>Time</th>
                <th>Filament</th>
                <th>Support</th>
                <th>Height</th>
              </tr>
            </thead>
            <tbody>
              {report.candidates.map((c) => (
                <tr key={c.id} className={c.ok ? '' : 'disabled'}>
                  <td>
                    <input
                      type="radio"
                      name={`cand-${job.id}`}
                      checked={candidate === c.id}
                      disabled={!c.ok}
                      onChange={() => setCandidate(c.id)}
                      aria-label={`Use ${c.label}`}
                    />
                  </td>
                  <td>
                    {c.label}
                    {c.id === report.chosenId && <span className="muted small"> (chosen)</span>}
                    {c.error && <div className="small bad-text">{c.error}</div>}
                  </td>
                  <td>{formatMinutes(c.printSeconds)}</td>
                  <td>{c.filamentG?.toFixed(1) ?? '—'} g</td>
                  <td>{c.supportG !== undefined ? `${c.supportG.toFixed(1)} g` : '—'}</td>
                  <td>{c.heightMm?.toFixed(0) ?? '—'} mm</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3 className="sub">Checks</h3>
          <ul className="rules compact">
            {report.rules.map((r) => (
              <li key={r.id} className={r.pass ? 'pass' : 'fail'}>
                <span aria-hidden="true">{r.pass ? '✓' : '✕'}</span>
                <span>{r.message}</span>
              </li>
            ))}
          </ul>
          {report.ai ? (
            <div className="ai-box">
              <strong>AI notes (advice only)</strong>
              {report.ai.demoNote && <p>{report.ai.demoNote}</p>}
              {flags.map((f, i) => (
                <p key={i} className="small">
                  <Tag tone="warn">{f.type.replace('_', ' ')}</Tag> {f.detail}
                </p>
              ))}
            </div>
          ) : (
            <p className="muted small">AI check {report.aiStatus ?? 'not run'}.</p>
          )}
          {options && <FixSettings job={job} options={options} onDone={onDone} />}
          {rejecting ? (
            <div className="stack reject-box">
              <div className="presets" role="group" aria-label="Common reasons">
                {REJECT_REASONS.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className="small-button"
                    onClick={() => setMessage(r)}
                  >
                    {r.split('.')[0]}
                  </button>
                ))}
              </div>
              <Field label="Message to the team (required)">
                <textarea
                  rows={3}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  autoFocus
                />
              </Field>
              <div className="actions">
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => act(`/api/demo/jobs/${job.id}/reject`, { message })}
                >
                  Send rejection
                </button>
                <button onClick={() => setRejecting(false)}>Back</button>
              </div>
            </div>
          ) : (
            <div className="actions">
              <button
                className="primary"
                disabled={busy || !chosen?.ok}
                onClick={() => act(`/api/demo/jobs/${job.id}/approve`, { candidateId: candidate })}
              >
                Approve{candidate !== report.chosenId ? ' with this orientation' : ''}
              </button>
              <button onClick={() => setRejecting(true)}>Reject…</button>
              <a className="button" href={fileUrl(job.id, 'model.stl')}>
                Download STL
              </a>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function Tag({ tone, children }: { tone: 'info' | 'warn' | 'bad' | 'good'; children: ReactNode }) {
  return (
    <span className={`chip chip-${tone}`}>
      <i aria-hidden="true" />
      {children}
    </span>
  );
}

/**
 * Fix a print's settings (e.g. turn supports on) and send it back to be checked again.
 * The farm slices it with the new settings and it returns for approval; the team's
 * updates feed says what changed (BUILD_SPEC 12.12).
 */
function FixSettings({
  job,
  options,
  onDone,
}: {
  job: DemoJobView;
  options: PrintOptions;
  onDone: () => void;
}) {
  const current = job.printSettings ?? options.limits.defaults;
  const [draft, setDraft] = useState<PrintSettings>(current);
  const [farmChooses, setFarmChooses] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (settings: PrintSettings, resetOrientation: boolean) => {
    setError('');
    setBusy(true);
    try {
      await api(`/api/demo/jobs/${job.id}/settings`, {
        body: { printSettings: settings, ...(resetOrientation ? { orientation: null } : {}) },
      });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const allowed = options.limits.supports;
  const dirty = JSON.stringify(draft) !== JSON.stringify(current) || farmChooses;
  return (
    <section className="fix">
      <h3 className="sub">Fix the print settings</h3>
      <p className="settings-line small">
        {describeSettings(current)
          .map(([k, v]) => `${k}: ${v}`)
          .join(' · ')}
      </p>
      <div className="actions">
        {current.supports === 'off' && allowed.includes('normal') && (
          <button disabled={busy} onClick={() => send({ ...current, supports: 'normal' }, false)}>
            Turn on supports and re-check
          </button>
        )}
        {current.supports !== 'tree' && allowed.includes('tree') && (
          <button disabled={busy} onClick={() => send({ ...current, supports: 'tree' }, false)}>
            Use tree supports and re-check
          </button>
        )}
        {job.orientation && (
          <button disabled={busy} onClick={() => send(current, true)}>
            Let the farm choose the orientation
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => setEditing(!editing)}>
          {editing ? 'Hide settings' : 'Change other settings…'}
        </button>
      </div>
      {editing && (
        <div className="stack">
          <SettingsPicker options={options} value={draft} onChange={setDraft} />
          {job.orientation && (
            <label className="check">
              <input
                type="checkbox"
                checked={farmChooses}
                onChange={(e) => setFarmChooses(e.target.checked)}
              />
              <span>Also let the farm choose the orientation</span>
            </label>
          )}
          <div className="actions">
            <button
              className="primary"
              disabled={busy || !dirty}
              onClick={() => send(draft, farmChooses)}
            >
              Re-check with these settings
            </button>
          </div>
        </div>
      )}
      <p className="field-hint">
        The farm slices it again (usually under a minute) and it comes back for approval. The team
        sees what you changed.
      </p>
      {error && <Notice tone="bad">{error}</Notice>}
    </section>
  );
}

// ---------- printers ----------
type PrintersResponse = {
  snapshot: {
    printers: PrinterRecord[];
    arm: {
      online: boolean;
      state: string | null;
      mode: string | null;
      agreementRate: number | null;
    } | null;
  } | null;
  updatedAt: string | null;
  stale: boolean;
  pending: Array<{
    id: string;
    type: string;
    printerId: string;
    by: string;
    createdAt: string;
    payload: { name?: string } | null;
  }>;
  recent: Array<{
    id: string;
    type: string;
    printerId: string;
    by: string;
    createdAt: string;
    ackedAt: string | null;
    ok: boolean | null;
    message: string | null;
    payload: { name?: string } | null;
  }>;
  jobs: Array<{
    id: string;
    number: number;
    teamId: string;
    title: string;
    state: JobState;
    printerId: string | null;
  }>;
};

function Printers() {
  const [data, setData] = useState<PrintersResponse | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const load = () =>
    api<PrintersResponse>('/api/demo/printers').then(setData, (e: Error) => setError(e.message));
  usePoll(load, 5_000);
  const command = async (type: string, printerId: string, question?: string) => {
    if (question && !confirm(question)) return;
    setError('');
    try {
      await api('/api/demo/commands', { body: { type, printerId, confirm: true } });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!data)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  const printers = data.snapshot?.printers ?? [];
  const adds = data.pending.filter((c) => c.type === 'add_printer');
  const recentAddFailures = data.recent.filter(
    (c) =>
      c.type === 'add_printer' &&
      c.ok === false &&
      Date.now() - new Date(c.createdAt).getTime() < 15 * 60_000
  );
  return (
    <div className="stack">
      <div className="section-head">
        <h2 className="section-title">Printers</h2>
        {!adding && (
          <button className="primary" onClick={() => setAdding(true)}>
            + Add printer
          </button>
        )}
      </div>
      {adding && (
        <AddPrinter
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            load();
          }}
        />
      )}
      {recentAddFailures.map((c) => (
        <Notice key={c.id} tone="bad">
          Could not add {c.payload?.name ?? c.printerId}: {c.message ?? 'the farm refused it'}
        </Notice>
      ))}
      {data.stale && (
        <Notice tone="warn">
          The farm has not reported {data.updatedAt ? `since ${formatTime(data.updatedAt)}` : 'yet'}
          . Check the farm computer is running.
        </Notice>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      {data.snapshot?.arm && (
        <p className="muted">
          Arm: {data.snapshot.arm.online ? (data.snapshot.arm.state ?? 'online') : 'offline'}
          {data.snapshot.arm.agreementRate !== null &&
            ` · camera agrees with demos ${Math.round(data.snapshot.arm.agreementRate * 100)}% of the time`}
        </p>
      )}
      <div className="printer-grid">
        {printers.map((p) => {
          const pending = data.pending.filter((c) => c.printerId === p.id);
          const onPlate = data.jobs.filter((j) => j.printerId === p.id);
          const busy = ['PREPARE', 'RUNNING', 'PAUSE'].includes(p.gcodeState ?? '');
          return (
            <article
              key={p.id}
              className={`card printer ${p.online ? '' : 'offline'}${p.disabled ? ' disabled' : ''}`}
            >
              <div className="printer-head">
                <h2>{p.name}</h2>
                {p.disabled ? (
                  <span className="chip chip-neutral">
                    <i aria-hidden="true" />
                    Out of service
                  </span>
                ) : (
                  <span className={`chip ${p.plateClear ? 'chip-good' : 'chip-warn'}`}>
                    <i aria-hidden="true" />
                    {p.plateClear ? 'Plate clear' : 'Plate not clear'}
                  </span>
                )}
              </div>
              <p>
                <strong>{p.online ? (p.gcodeState ?? 'Unknown') : 'Offline'}</strong>
                {p.paused && !p.disabled && (
                  <span className="chip chip-warn">
                    <i aria-hidden="true" />
                    New jobs paused
                  </span>
                )}
              </p>
              {p.progressPct !== null && (
                <div className="progress small" aria-label={`${p.progressPct}% done`}>
                  <span style={{ width: `${p.progressPct}%` }} />
                  <em>
                    {p.progressPct}%{p.remainingMin ? ` · ${p.remainingMin} min left` : ''}
                  </em>
                </div>
              )}
              <p className="muted small">
                Bed {p.bedTempC ?? '—'} °C · Nozzle {p.nozzleTempC ?? '—'} °C
                {p.armEnabled ? ' · arm' : ' · manual removal'}
              </p>
              {p.errors.length > 0 && <Notice tone="bad">{p.errors.join(', ')}</Notice>}
              {onPlate.length > 0 && (
                <ul className="on-plate">
                  {onPlate.map((j) => (
                    <li key={j.id}>
                      <span className="team-code">{j.teamId}</span> #{j.number} {j.title}
                    </li>
                  ))}
                </ul>
              )}
              {pending.map((c) => (
                <p key={c.id} className="small pending">
                  Waiting for farm: {c.type.replace('_', ' ')} ({c.by.replace('demo:', '')})
                </p>
              ))}
              <div className="actions">
                {!p.plateClear && !busy && (
                  <button
                    className="primary"
                    onClick={() =>
                      command(
                        'plate_cleared',
                        p.id,
                        `Is the plate of ${p.name} empty, clean and back on the printer? The next print may start straight away.`
                      )
                    }
                  >
                    Plate cleared
                  </button>
                )}
                {!p.disabled && (
                  <button onClick={() => command(p.paused ? 'resume' : 'pause', p.id)}>
                    {p.paused ? 'Resume new jobs' : 'Pause new jobs'}
                  </button>
                )}
                {p.armEnabled && p.awaitingConfirm && (
                  <button
                    className="primary"
                    onClick={() =>
                      command(
                        'confirm_clear',
                        p.id,
                        `Confirm the camera is right that ${p.name}'s plate is clear?`
                      )
                    }
                  >
                    Confirm arm clear
                  </button>
                )}
              </div>
              <div className="actions printer-admin">
                {p.disabled ? (
                  <button className="small-button" onClick={() => command('enable', p.id)}>
                    Turn back on
                  </button>
                ) : (
                  <button
                    className="small-button"
                    onClick={() =>
                      command(
                        'disable',
                        p.id,
                        `Take ${p.name} out of service? It gets no new prints and no offline alerts until you turn it back on. A print already running carries on.`
                      )
                    }
                  >
                    Turn off
                  </button>
                )}
                {p.disabled && p.removable && (
                  <button
                    className="small-button danger"
                    onClick={() =>
                      command(
                        'remove_printer',
                        p.id,
                        `Remove ${p.name} from the farm? You can add it again later.`
                      )
                    }
                  >
                    Remove
                  </button>
                )}
              </div>
            </article>
          );
        })}
        {adds.map((c) => (
          <article key={c.id} className="card printer adding">
            <div className="printer-head">
              <h2>{c.payload?.name ?? c.printerId}</h2>
              <span className="chip chip-info">
                <i aria-hidden="true" />
                Adding
              </span>
            </div>
            <p className="muted small">Waiting for the farm computer to connect to it…</p>
          </article>
        ))}
        {!printers.length && !adds.length && (
          <p className="empty-line">No printers reported yet.</p>
        )}
      </div>
      {data.recent.length > 0 && (
        <details>
          <summary>Recent printer commands</summary>
          <ul className="plain">
            {data.recent.map((c) => (
              <li key={c.id} className="small">
                {formatTime(c.createdAt)} · {c.type.replace('_', ' ')} on {c.printerId} by{' '}
                {c.by.replace('demo:', '')} ·{' '}
                {c.ackedAt ? (c.ok ? 'done' : `failed: ${c.message ?? ''}`) : 'waiting'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * Add a printer to the farm, one step at a time, so anyone can do it (BUILD_SPEC 12.12,
 * 12.13). The details go to the farm computer; the access code is never shown again.
 */
// TODO(verify): the P1S screen menu names below (VERIFY.md "Add-printer guide").
const ADD_STEPS = ['Get the printer ready', 'Copy three details', 'Name it', 'Check and add'];
const IP_RE = /^[A-Za-z0-9.-]+$/;
const SERIAL_RE = /^[A-Za-z0-9]{6,32}$/;

function AddPrinter({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [form, setForm] = useState({
    name: '',
    host: '',
    serial: '',
    accessCode: '',
    useAms: false,
    armEnabled: false,
    driver: 'bambu' as 'bambu' | 'sim',
  });
  const [step, setStep] = useState(0);
  const [ready, setReady] = useState([false, false, false, false]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) =>
    setForm({ ...form, [k]: v });
  const sim = form.driver === 'sim';

  // What still stops each step, in plain words; empty = the step is done.
  const problems = [
    sim || ready.every(Boolean) ? [] : ['Tick each item once it is done.'],
    [
      ...(IP_RE.test(form.host) ? [] : ['Type the IP address, e.g. 192.168.1.50.']),
      ...(SERIAL_RE.test(form.serial)
        ? []
        : ['The serial number is 6–32 letters and numbers, no spaces.']),
      ...(form.accessCode.length >= 4 && form.accessCode.length <= 32
        ? []
        : ['Type the access code exactly as the printer shows it.']),
    ],
    form.name.trim() ? [] : ['Give the printer a name.'],
    [],
  ];
  const go = (to: number) => {
    setError('');
    setStep(to);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (step < ADD_STEPS.length - 1) {
      if (!problems[step]!.length) go(step + 1);
      return;
    }
    setError('');
    setBusy(true);
    try {
      await api('/api/demo/printers', { body: { ...form, name: form.name.trim() } });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const tick = (i: number, label: ReactNode, detail?: ReactNode) => (
    <li>
      <label className="check">
        <input
          type="checkbox"
          checked={ready[i]}
          onChange={(e) => setReady(ready.map((r, k) => (k === i ? e.target.checked : r)))}
        />
        <span>
          {label}
          {detail && <span className="field-hint">{detail}</span>}
        </span>
      </label>
    </li>
  );

  return (
    <form className="card add-printer" onSubmit={submit}>
      <div className="section-head">
        <h2>Add a printer</h2>
        <button type="button" className="ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
      <ol className="stepper" aria-label="Steps">
        {ADD_STEPS.map((label, i) => (
          <li
            key={label}
            className={i === step ? 'current' : i < step ? 'done' : undefined}
            aria-current={i === step ? 'step' : undefined}
          >
            <button type="button" disabled={i > step} onClick={() => go(i)}>
              <span className="num">{i < step ? '✓' : i + 1}</span>
              <span className="label">{label}</span>
            </button>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div className="step-body">
          <p>Do these at the printer, using its touch screen. It takes about five minutes.</p>
          {sim ? (
            <Notice tone="info">
              A simulated printer needs nothing at a real printer. Go to the next step.
            </Notice>
          ) : (
            <ol className="step-list">
              {tick(
                0,
                'Plug it in, turn it on and connect it to the lab Wi-Fi.',
                'The same network as the farm computer. Ask whoever runs the lab router to give it a fixed IP address, so it keeps the same one.'
              )}
              {tick(
                1,
                'Turn on LAN Only Mode and Developer Mode.',
                'Settings → Network on the printer. The farm talks to the printer directly, never through the cloud.'
              )}
              {tick(
                2,
                'Put a microSD card in the slot on the front.',
                'The printer stores the print file there.'
              )}
              {tick(
                3,
                'Load filament and check the build plate is empty and clean.',
                'Nothing prints until a demo confirms the plate is clear, at the end.'
              )}
            </ol>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={sim}
              onChange={(e) => set('driver', e.target.checked ? 'sim' : 'bambu')}
            />
            <span>
              This is a simulated printer, for testing the farm without hardware
              <span className="field-hint">Leave this off for a real Bambu Lab P1S.</span>
            </span>
          </label>
        </div>
      )}

      {step === 1 && (
        <div className="step-body">
          <p>Copy these from the printer screen exactly as shown.</p>
          <div className="settings-grid">
            <Field
              label="IP address"
              hint={
                sim
                  ? 'Any address will do for a simulated printer.'
                  : 'Settings → Network, e.g. 192.168.1.50.'
              }
            >
              <input
                value={form.host}
                onChange={(e) => set('host', e.target.value.trim())}
                placeholder="192.168.1.50"
                inputMode="decimal"
                autoFocus
              />
            </Field>
            <Field label="Serial number" hint="Settings → Device. Letters and numbers only.">
              <input
                value={form.serial}
                onChange={(e) => set('serial', e.target.value.trim().toUpperCase())}
                placeholder="01S00A000000000"
              />
            </Field>
            <Field
              label="LAN access code"
              hint="Settings → Network, next to LAN Only Mode. Sent to the farm computer only and never shown again."
            >
              <input
                type="password"
                autoComplete="off"
                value={form.accessCode}
                onChange={(e) => set('accessCode', e.target.value.trim())}
              />
            </Field>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="step-body">
          <div className="settings-grid">
            <Field label="Name" hint="Shown to demos and on the TV. Write it on the printer too.">
              <input
                value={form.name}
                onChange={(e) => set('name', e.target.value)}
                maxLength={40}
                placeholder="P1S 4"
                autoFocus
              />
            </Field>
          </div>
          <label className="check">
            <input
              type="checkbox"
              checked={form.useAms}
              onChange={(e) => set('useAms', e.target.checked)}
            />
            <span>
              It has an AMS feeding the filament
              <span className="field-hint">The box on top that holds four spools.</span>
            </span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={form.armEnabled}
              onChange={(e) => set('armEnabled', e.target.checked)}
            />
            <span>
              The arm clears this printer
              <span className="field-hint">
                Only once the arm has been calibrated for it. If unsure, leave it off: a demo clears
                the plate.
              </span>
            </span>
          </label>
        </div>
      )}

      {step === 3 && (
        <div className="step-body">
          <dl className="add-summary">
            <dt>Name</dt>
            <dd>{form.name.trim()}</dd>
            <dt>Type</dt>
            <dd>{sim ? 'Simulated (testing only)' : 'Bambu Lab P1S'}</dd>
            <dt>IP address</dt>
            <dd>{form.host}</dd>
            <dt>Serial number</dt>
            <dd>{form.serial}</dd>
            <dt>Access code</dt>
            <dd>{'•'.repeat(form.accessCode.length)}</dd>
            <dt>AMS</dt>
            <dd>{form.useAms ? 'Yes' : 'No'}</dd>
            <dt>Cleared by</dt>
            <dd>{form.armEnabled ? 'The arm' : 'A demo'}</dd>
          </dl>
          <h3>What happens next</h3>
          <ol className="next-list">
            <li>
              It shows on this page as “Adding…”, then as a printer card within a few seconds.
            </li>
            <li>
              It starts as <strong>Plate not clear</strong>. Check the plate is empty, then press{' '}
              <strong>Plate cleared</strong> on its card.
            </li>
            <li>Approve a small test print and watch the first layers before students use it.</li>
            <li>
              If it doesn’t connect, the reason shows here. Most often the IP address or access code
              was typed wrong: remove it and add it again.
            </li>
          </ol>
        </div>
      )}

      {problems[step]!.length > 0 && (
        <ul className="step-problems">
          {problems[step]!.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      <div className="actions">
        {step > 0 && (
          <button type="button" onClick={() => go(step - 1)}>
            Back
          </button>
        )}
        <button className="primary" disabled={busy || problems[step]!.length > 0}>
          {step < ADD_STEPS.length - 1 ? 'Next' : busy ? 'Adding…' : 'Add printer'}
        </button>
      </div>
    </form>
  );
}

// ---------- ready shelf ----------
type ShelfJob = DemoJobView & { readyAt: string; overdue: boolean };

/** Ready parts, oldest first; overdue ones stand out (BUILD_SPEC 12.15). */
function Shelf() {
  const [jobs, setJobs] = useState<ShelfJob[] | null>(null);
  const [course, setCourse] = useState<CourseSettings | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<ShelfJob[]>('/api/demo/shelf').then(setJobs, (e: Error) => setError(e.message));
  usePoll(load, 20_000);
  useEffect(() => {
    loadCourse().then(setCourse, () => undefined);
  }, []);
  if (!jobs)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  const overdue = jobs.filter((j) => j.overdue).length;
  return (
    <>
      <p className="muted small">
        {course?.collection.location
          ? `Teams are told to collect from: ${course.collection.location}.`
          : 'Teams are not told where to collect yet: set it under Settings.'}{' '}
        Collection window: {course?.collection.windowHours ?? 48} hours.
        {overdue > 0 && ` ${overdue} overdue.`}
      </p>
      {!jobs.length && <p className="empty-line">The shelf is empty.</p>}
      <ul className="shelf">
        {jobs.map((j) => (
          <li key={j.id} className={`card${j.overdue ? ' overdue' : ''}`}>
            <span className="team-code big">{j.teamId}</span>
            <div>
              <strong>
                #{j.number} {j.title}
                {j.copies > 1 && ` × ${j.copies}`}
              </strong>
              <p className="muted small">
                Ready since {formatTime(j.readyAt)} ({fromNow(j.readyAt)})
              </p>
              {j.overdue && <Tag tone="warn">Overdue</Tag>}
            </div>
            <button
              className="primary"
              onClick={() =>
                api(`/api/demo/jobs/${j.id}/collected`, { body: {} }).then(load, (e: Error) =>
                  setError(e.message)
                )
              }
            >
              Collected
            </button>
          </li>
        ))}
      </ul>
      {error && <Notice tone="bad">{error}</Notice>}
    </>
  );
}

// ---------- all jobs ----------
function AllJobs() {
  const [state, setState] = useState('');
  const [team, setTeam] = useState('');
  const [jobs, setJobs] = useState<DemoJobView[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [options, setOptions] = useState<PrintOptions | null>(null);
  useEffect(() => {
    api<PrintOptions>('/api/print-options').then(setOptions, () => undefined);
  }, []);
  const query = new URLSearchParams({
    ...(state ? { state } : {}),
    ...(team ? { team } : {}),
  }).toString();
  const load = () =>
    api<DemoJobView[]>(`/api/demo/jobs${query ? `?${query}` : ''}`).then(setJobs, (e: Error) =>
      setError(e.message)
    );
  usePoll(load, 30_000, [query]);
  const cancel = async (j: DemoJobView) => {
    if (!confirm(`Cancel #${j.number} for team ${j.teamId}?`)) return;
    api(`/api/jobs/${j.id}/cancel`, { body: {} }).then(load, (e: Error) => setError(e.message));
  };
  const requeue = async (j: DemoJobView) => {
    if (!confirm(`Put #${j.number} for team ${j.teamId} back in the print queue?`)) return;
    api(`/api/demo/jobs/${j.id}/requeue`, { body: {} }).then(load, (e: Error) =>
      setError(e.message)
    );
  };
  return (
    <div className="stack">
      <div className="filters">
        <Field label="State">
          <select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">All</option>
            {(Object.keys(STATE_LABEL) as JobState[]).map((s) => (
              <option key={s} value={s}>
                {STATE_LABEL[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Team">
          <input
            value={team}
            onChange={(e) => setTeam(e.target.value.toUpperCase().slice(0, 2))}
            placeholder="e.g. 4L"
          />
        </Field>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {!jobs ? (
        <p className="loading">Loading…</p>
      ) : (
        <table className="jobs-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Team</th>
              <th>Print</th>
              <th>State</th>
              <th>Uploaded</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <JobRow
                key={j.id}
                job={j}
                open={open === j.id}
                onToggle={() => setOpen(open === j.id ? null : j.id)}
                onCancel={() => cancel(j)}
                onRequeue={() => requeue(j)}
                fix={
                  options && j.recheckable ? (
                    <FixSettings job={j} options={options} onDone={load} />
                  ) : null
                }
              />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function JobRow({
  job,
  open,
  onToggle,
  onCancel,
  onRequeue,
  fix,
}: {
  job: DemoJobView;
  open: boolean;
  onToggle: () => void;
  onCancel: () => void;
  onRequeue: () => void;
  fix: ReactNode;
}) {
  return (
    <>
      <tr onClick={onToggle} className="clickable">
        <td>{job.number}</td>
        <td>{job.teamId}</td>
        <td>{job.title}</td>
        <td>
          <StateChip state={job.state} label={job.state.replaceAll('_', ' ')} />
        </td>
        <td>{formatTime(job.createdAt)}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <Timeline history={job.history.map((h) => ({ ...h, by: h.by }))} />
            {job.failureReason && <Notice tone="bad">{job.failureReason}</Notice>}
            {fix}
            <div className="actions">
              {job.requeueable && (
                <button className="primary" onClick={onRequeue}>
                  Print again
                </button>
              )}
              {job.cancellable && (
                <button className="danger" onClick={onCancel}>
                  Cancel print
                </button>
              )}
              <a className="button" href={fileUrl(job.id, 'model.stl')}>
                Download STL
              </a>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

// ---------- teams ----------
type UsageKey = keyof TeamUsage;
const USAGE_COLUMNS: Array<[UsageKey, string]> = [
  ['teamId', 'Team'],
  ['uploads', 'Uploads'],
  ['inProgress', 'In progress'],
  ['done', 'Done'],
  ['parts', 'Parts'],
  ['failed', 'Failed'],
  ['rejected', 'Rejected'],
  ['needsChanges', 'Needs changes'],
  ['cancelled', 'Cancelled'],
  ['plasticG', 'Plastic (g)'],
  ['printHours', 'Print hours'],
];

/** Every team's prints and plastic, sortable, with a CSV for the course team (BUILD_SPEC 12.15). */
function Teams() {
  const [rows, setRows] = useState<TeamUsage[] | null>(null);
  const [sort, setSort] = useState<{ key: UsageKey; desc: boolean }>({
    key: 'teamId',
    desc: false,
  });
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const load = () =>
    api<TeamUsage[]>('/api/demo/usage').then(setRows, (e: Error) => setError(e.message));
  usePoll(load, 60_000);
  const reset = async (id: string) => {
    if (
      !confirm(
        `Reset team ${id}'s PIN? Everyone in ${id} is signed out, and the next person to choose ${id} sets a new PIN. Their prints are kept.`
      )
    )
      return;
    api(`/api/demo/teams/${id}/reset-pin`, { body: {} }).then(load, (e: Error) =>
      setError(e.message)
    );
  };
  if (!rows)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  const shown = rows
    .filter((r) => r.teamId.includes(filter.trim().toUpperCase()))
    .sort((a, b) => {
      const x = a[sort.key];
      const y = b[sort.key];
      const c =
        typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return sort.desc ? -c : c;
    });
  const total = (k: UsageKey) =>
    Math.round(
      rows.reduce((s, r) => s + (typeof r[k] === 'number' ? (r[k] as number) : 0), 0) * 10
    ) / 10;
  return (
    <section>
      {error && <Notice tone="bad">{error}</Notice>}
      <div className="usage-head">
        <Field label="Find a team">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="e.g. 4L" />
        </Field>
        <p className="muted small">
          All teams: {total('done')} prints done, {total('parts')} parts, {total('plasticG')} g of
          plastic, {total('printHours')} h of printing. Finished prints count once; the practice
          team is left out.
        </p>
        <a className="button" href="/api/demo/usage.csv" download>
          Download CSV
        </a>
      </div>
      <div className="table-wrap">
        <table className="usage">
          <thead>
            <tr>
              {USAGE_COLUMNS.map(([k, label]) => (
                <th
                  key={k}
                  aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : undefined}
                >
                  <button
                    type="button"
                    className="sort"
                    onClick={() =>
                      setSort({ key: k, desc: sort.key === k ? !sort.desc : k !== 'teamId' })
                    }
                  >
                    {label}
                    {sort.key === k ? (sort.desc ? ' ▼' : ' ▲') : ''}
                  </button>
                </th>
              ))}
              <th>PIN</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.teamId}>
                {USAGE_COLUMNS.map(([k]) => (
                  <td key={k} className={k === 'teamId' ? 'team-code' : 'num'}>
                    {String(r[k])}
                  </td>
                ))}
                <td>
                  {r.pinSet ? (
                    <button className="small-button" onClick={() => reset(r.teamId)}>
                      Reset PIN
                    </button>
                  ) : (
                    <span className="muted small">Not set</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------- activity log ----------
function Activity() {
  const [rows, setRows] = useState<Array<{
    id: number;
    at: string;
    actor: string;
    action: string;
    target: string;
    detail: Record<string, unknown>;
  }> | null>(null);
  usePoll(() => api<typeof rows>('/api/demo/activity').then(setRows, () => undefined), 30_000);
  if (!rows) return <p className="loading">Loading…</p>;
  return (
    <table className="jobs-table">
      <thead>
        <tr>
          <th>When</th>
          <th>Who</th>
          <th>What</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{formatTime(r.at)}</td>
            <td>{r.actor.replace('demo:', '')}</td>
            <td>{r.action.replace('.', ' · ').replaceAll('_', ' ')}</td>
            <td className="small">
              {typeof r.detail.number === 'number' ? `#${r.detail.number} ` : ''}
              {r.detail.reason ? String(r.detail.reason) : r.target.length < 10 ? r.target : ''}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Alerts() {
  const [alerts, setAlerts] = useState<Array<{ level: 'bad' | 'warn'; message: string }>>([]);
  usePoll(() => api<typeof alerts>('/api/demo/alerts').then(setAlerts, () => undefined), 20_000);
  if (!alerts.length) return null;
  return (
    <div className="alerts" aria-live="polite">
      {alerts.map((a, i) => (
        <Notice key={i} tone={a.level}>
          {a.message}
        </Notice>
      ))}
    </div>
  );
}

// ---------- deadline outlook (BUILD_SPEC 12.15) ----------
type OutlookData = {
  queued: number;
  printingMinutes: number;
  printers: number;
  endsAt: string | null;
  deadlines: Array<Deadline & { lateJobs: number }>;
};

/** How the print queue stands against the coming deadlines. */
function Outlook() {
  const [data, setData] = useState<OutlookData | null>(null);
  usePoll(() => api<OutlookData>('/api/demo/outlook').then(setData, () => undefined), 60_000);
  if (!data) return null;
  return (
    <section className="card outlook" aria-label="Queue and deadlines">
      <p>
        <strong>Print queue:</strong>{' '}
        {data.queued
          ? `${data.queued} approved print${data.queued > 1 ? 's' : ''}, about ${formatHours(data.printingMinutes)} of printing on ${data.printers} working printer${data.printers === 1 ? '' : 's'}${data.endsAt ? `; the last should be ready ${formatDay(data.endsAt)}` : ''}.`
          : 'empty.'}
      </p>
      {data.deadlines.map((d) => (
        <p key={d.id} className={d.lateJobs ? 'late' : undefined}>
          <strong>{d.title}</strong> {formatDay(d.dueAt)} ({fromNow(d.dueAt)}):{' '}
          {d.lateJobs
            ? `${d.lateJobs} print${d.lateJobs > 1 ? 's' : ''} may not be ready in time. Turn on more printers, or tell the teams.`
            : 'the queue should be done in time.'}
        </p>
      ))}
      {!data.deadlines.length && (
        <p className="muted small">No deadlines set. Add them under Settings.</p>
      )}
    </section>
  );
}

// ---------- settings (BUILD_SPEC 12.15) ----------
const newId = () => Math.random().toString(36).slice(2, 10);
/** ISO time ↔ the value of a datetime-local input, in this computer's time zone. */
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (value: string) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Things the course team changes during the term: collection, deadlines, tips, copies, practice. */
function Settings() {
  const [saved, setSaved] = useState<CourseSettings | null>(null);
  const [draft, setDraft] = useState<CourseSettings | null>(null);
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<CourseSettings>('/api/demo/settings').then(
      (c) => {
        setSaved(c);
        setDraft(c);
      },
      (e: Error) => setMessage({ tone: 'bad', text: e.message })
    );
  }, []);
  if (!draft || !saved)
    return message ? (
      <Notice tone="bad">{message.text}</Notice>
    ) : (
      <p className="loading">Loading…</p>
    );
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const set = (patch: Partial<CourseSettings>) => {
    setMessage(null);
    setDraft({ ...draft, ...patch });
  };
  const setDeadline = (i: number, patch: Partial<Deadline>) =>
    set({ deadlines: draft.deadlines.map((d, k) => (k === i ? { ...d, ...patch } : d)) });
  const setTip = (i: number, patch: Partial<Tip>) =>
    set({ tips: draft.tips.map((t, k) => (k === i ? { ...t, ...patch } : t)) });
  const moveTip = (i: number, by: number) => {
    const tips = [...draft.tips];
    const [t] = tips.splice(i, 1);
    tips.splice(Math.max(0, Math.min(tips.length, i + by)), 0, t!);
    set({ tips });
  };
  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const body = {
        ...draft,
        deadlines: [...draft.deadlines].sort((a, b) => a.dueAt.localeCompare(b.dueAt)),
      };
      const c = await api<CourseSettings>('/api/demo/settings', { body });
      setSaved(c);
      setDraft(c);
      await loadCourse(true).catch(() => undefined);
      setMessage({
        tone: 'good',
        text: 'Saved. Teams see the changes the next time a page loads.',
      });
    } catch (e) {
      setMessage({ tone: 'bad', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const resetPractice = async () => {
    if (
      !confirm(
        'Clear the practice team? Its PIN and every practice print are deleted, ready for the next lecture. Real teams are not touched.'
      )
    )
      return;
    try {
      const r = await api<{ removed: number }>('/api/demo/practice/reset', { body: {} });
      setMessage({
        tone: 'good',
        text: `Practice team cleared (${r.removed} print${r.removed === 1 ? '' : 's'} removed).`,
      });
    } catch (e) {
      setMessage({ tone: 'bad', text: (e as Error).message });
    }
  };
  return (
    <div className="settings-page stack">
      <section className="card stack">
        <h2>Collecting parts</h2>
        <Field
          label="Where teams collect their parts"
          hint="Shown to a team when its print is ready, e.g. “The shelf by the door of J17 G05”."
        >
          <textarea
            rows={2}
            maxLength={300}
            value={draft.collection.location}
            onChange={(e) => set({ collection: { ...draft.collection, location: e.target.value } })}
          />
        </Field>
        <Field
          label="Collect within (hours)"
          hint="After this a part shows as overdue, and demos get an alert."
        >
          <input
            type="number"
            min={1}
            max={336}
            value={draft.collection.windowHours}
            onChange={(e) =>
              set({
                collection: {
                  ...draft.collection,
                  windowHours: Math.max(1, Math.min(336, Math.round(Number(e.target.value) || 1))),
                },
              })
            }
          />
        </Field>
        <Field label="Anything else teams should know (optional)" hint="e.g. opening hours.">
          <textarea
            rows={2}
            maxLength={500}
            value={draft.collection.note}
            onChange={(e) => set({ collection: { ...draft.collection, note: e.target.value } })}
          />
        </Field>
      </section>

      <section className="card stack">
        <h2>Course deadlines</h2>
        <p className="muted small">
          Teams see the next one on their prints page and when uploading, and are warned when a
          print may not be ready in time. Times are in this computer's time zone.
        </p>
        {draft.deadlines.map((d, i) => (
          <div key={d.id} className="row-edit">
            <Field label="Name">
              <input
                value={d.title}
                maxLength={100}
                onChange={(e) => setDeadline(i, { title: e.target.value })}
                placeholder="e.g. Wing prototype due"
              />
            </Field>
            <Field label="Due">
              <input
                type="datetime-local"
                value={toLocalInput(d.dueAt)}
                onChange={(e) => {
                  const iso = fromLocalInput(e.target.value);
                  if (iso) setDeadline(i, { dueAt: iso });
                }}
              />
            </Field>
            <button
              type="button"
              className="small-button"
              onClick={() => set({ deadlines: draft.deadlines.filter((_, k) => k !== i) })}
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            set({
              deadlines: [
                ...draft.deadlines,
                {
                  id: newId(),
                  title: '',
                  dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
                },
              ],
            })
          }
        >
          + Add a deadline
        </button>
      </section>

      <section className="card stack">
        <h2>Design tips</h2>
        <p className="muted small">
          Shown to teams under “Design tips” and linked from the upload page. Blank lines start a
          new paragraph.
        </p>
        {draft.tips.map((t, i) => (
          <div key={t.id} className="tip-edit stack">
            <Field label={`Tip ${i + 1}`}>
              <input
                value={t.title}
                maxLength={120}
                onChange={(e) => setTip(i, { title: e.target.value })}
              />
            </Field>
            <textarea
              rows={3}
              maxLength={4000}
              value={t.body}
              aria-label={`Tip ${i + 1} text`}
              onChange={(e) => setTip(i, { body: e.target.value })}
            />
            <div className="tip-picture">
              <TipIcon icon={t.icon} />
              <Field label="Picture">
                <select
                  value={t.icon}
                  onChange={(e) => setTip(i, { icon: e.target.value as TipIconName })}
                >
                  {TIP_ICONS.map((icon) => (
                    <option key={icon} value={icon}>
                      {TIP_ICON_LABELS[icon]}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="small-button"
                disabled={i === 0}
                onClick={() => moveTip(i, -1)}
              >
                Move up
              </button>
              <button
                type="button"
                className="small-button"
                disabled={i === draft.tips.length - 1}
                onClick={() => moveTip(i, 1)}
              >
                Move down
              </button>
              <button
                type="button"
                className="small-button"
                onClick={() => set({ tips: draft.tips.filter((_, k) => k !== i) })}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            set({ tips: [...draft.tips, { id: newId(), title: '', body: '', icon: 'idea' }] })
          }
        >
          + Add a tip
        </button>
      </section>

      <section className="card stack">
        <h2>Uploads</h2>
        <Field
          label="Most copies of one part per upload"
          hint="1 to 20. All copies print on one plate."
        >
          <input
            type="number"
            min={1}
            max={20}
            value={draft.maxCopies}
            onChange={(e) =>
              set({ maxCopies: Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 1))) })
            }
          />
        </Field>
      </section>

      <section className="card stack">
        <h2>Practice team for lectures</h2>
        <p className="muted small">
          “Practice team (never printed)” appears at the end of the team list. Use it to show the
          upload in a lecture: its prints are checked like real ones but never sent to a printer,
          and they don't count in usage.
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.practiceTeam}
            onChange={(e) => set({ practiceTeam: e.target.checked })}
          />
          Show the practice team
        </label>
        <div>
          <button type="button" onClick={resetPractice}>
            Clear the practice team now
          </button>
        </div>
      </section>

      <div className="save-bar">
        {message && <Notice tone={message.tone}>{message.text}</Notice>}
        <button className="primary" disabled={!changed || busy} onClick={save}>
          {busy ? 'Saving…' : changed ? 'Save settings' : 'Saved'}
        </button>
        {changed && (
          <button type="button" onClick={() => (setDraft(saved), setMessage(null))}>
            Undo changes
          </button>
        )}
      </div>
    </div>
  );
}
