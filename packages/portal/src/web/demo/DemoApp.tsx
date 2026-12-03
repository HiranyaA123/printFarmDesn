import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { JobState, PrinterRecord } from '@print-farm/shared';
import type { DemoJobView } from '../../server/jobs.ts';
import { api, fileUrl } from '../api.ts';
import { describeSettings } from '@print-farm/shared/settings-labels';
import {
  Field,
  formatMinutes,
  formatTime,
  Header,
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
  ['teams', 'Teams'],
  ['activity', 'Activity'],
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
    </main>
  );
}

// ---------- approval queue ----------
function Queue() {
  const [jobs, setJobs] = useState<DemoJobView[] | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<DemoJobView[]>('/api/demo/queue').then(setJobs, (e: Error) => setError(e.message));
  usePoll(load, 20_000);
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!jobs) return <p className="loading">Loading…</p>;
  if (!jobs.length) return <p className="empty-line">Nothing waiting for approval.</p>;
  return (
    <div className="stack">
      {jobs.map((j) => (
        <ApprovalCard key={j.id} job={j} onDone={load} />
      ))}
    </div>
  );
}

function ApprovalCard({ job, onDone }: { job: DemoJobView; onDone: () => void }) {
  const report = job.checkReport!;
  const [candidate, setCandidate] = useState(report.chosenId ?? '');
  const [rejecting, setRejecting] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const act = async (url: string, body: unknown) => {
    setError('');
    try {
      await api(url, { body });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const flags = report.ai?.flags ?? [];
  return (
    <article className="card approval">
      <div className="approval-head">
        <div>
          <span className="team-code">{job.teamId}</span>
          <h2>
            #{job.number} {job.title}
          </h2>
          <p className="muted small">Uploaded {formatTime(job.createdAt)}</p>
        </div>
        {flags.length > 0 && (
          <span className="chip chip-warn">
            <i aria-hidden="true" />
            AI flagged {flags.length}
          </span>
        )}
      </div>
      {job.studentNote && <p className="student-note">“{job.studentNote}”</p>}
      {job.printSettings && (
        <p className="settings-line small">
          {describeSettings(job.printSettings)
            .map(([k, v]) => `${k}: ${v}`)
            .join(' · ')}
        </p>
      )}
      <div className="gallery small">
        {job.files
          .filter((f) => f.kind === 'view' || f.kind === 'thumbnail')
          .map((f) => (
            <a key={f.name} href={fileUrl(job.id, f.name)} target="_blank" rel="noreferrer">
              <img src={fileUrl(job.id, f.name)} alt={f.name} loading="lazy" />
            </a>
          ))}
      </div>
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
                {c.id === report.chosenId && <span className="muted small"> (best)</span>}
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
              <span className="chip chip-warn">
                <i aria-hidden="true" />
                {f.type.replace('_', ' ')}
              </span>{' '}
              {f.detail}
            </p>
          ))}
        </div>
      ) : (
        <p className="muted small">AI check {report.aiStatus ?? 'not run'}.</p>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      {rejecting ? (
        <div className="stack">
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
    </article>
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
  pending: Array<{ id: string; type: string; printerId: string; by: string; createdAt: string }>;
  recent: Array<{
    id: string;
    type: string;
    printerId: string;
    by: string;
    createdAt: string;
    ackedAt: string | null;
    ok: boolean | null;
    message: string | null;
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
  const load = () =>
    api<PrintersResponse>('/api/demo/printers').then(setData, (e: Error) => setError(e.message));
  usePoll(load, 5_000);
  const command = async (type: string, printerId: string, question?: string) => {
    if (question && !confirm(question)) return;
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
  return (
    <div className="stack">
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
            <article key={p.id} className={`card printer ${p.online ? '' : 'offline'}`}>
              <div className="printer-head">
                <h2>{p.name}</h2>
                <span className={`chip ${p.plateClear ? 'chip-good' : 'chip-warn'}`}>
                  <i aria-hidden="true" />
                  {p.plateClear ? 'Plate clear' : 'Plate not clear'}
                </span>
              </div>
              <p>
                <strong>{p.online ? (p.gcodeState ?? 'Unknown') : 'Offline'}</strong>
                {p.paused && (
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
                <button onClick={() => command(p.paused ? 'resume' : 'pause', p.id)}>
                  {p.paused ? 'Resume new jobs' : 'Pause new jobs'}
                </button>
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
            </article>
          );
        })}
        {!printers.length && <p className="empty-line">No printers reported yet.</p>}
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

// ---------- ready shelf ----------
function Shelf() {
  const [jobs, setJobs] = useState<DemoJobView[] | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<DemoJobView[]>('/api/demo/jobs?state=ready').then(setJobs, (e: Error) =>
      setError(e.message)
    );
  usePoll(load, 20_000);
  if (!jobs)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  if (!jobs.length) return <p className="empty-line">The shelf is empty.</p>;
  return (
    <ul className="shelf">
      {jobs.map((j) => (
        <li key={j.id} className="card">
          <span className="team-code big">{j.teamId}</span>
          <div>
            <strong>
              #{j.number} {j.title}
            </strong>
            <p className="muted small">Ready since {formatTime(j.updatedAt)}</p>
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
      {error && <Notice tone="bad">{error}</Notice>}
    </ul>
  );
}

// ---------- all jobs ----------
function AllJobs() {
  const [state, setState] = useState('');
  const [team, setTeam] = useState('');
  const [jobs, setJobs] = useState<DemoJobView[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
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
}: {
  job: DemoJobView;
  open: boolean;
  onToggle: () => void;
  onCancel: () => void;
  onRequeue: () => void;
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
function Teams() {
  const [teams, setTeams] = useState<Array<{
    id: string;
    pinSetAt: string | null;
    jobs: number;
    completed: number;
  }> | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<typeof teams>('/api/demo/teams').then(setTeams, (e: Error) => setError(e.message));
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
  if (!teams)
    return error ? <Notice tone="bad">{error}</Notice> : <p className="loading">Loading…</p>;
  return (
    <div className="team-grid">
      {error && <Notice tone="bad">{error}</Notice>}
      {teams.map((t) => (
        <div key={t.id} className="card team-card">
          <span className="team-code">{t.id}</span>
          <span className="small muted">{t.pinSetAt ? 'PIN set' : 'No PIN yet'}</span>
          <span className="small">
            {t.jobs} prints · {t.completed} done
          </span>
          {t.pinSetAt && (
            <button className="small-button" onClick={() => reset(t.id)}>
              Reset PIN
            </button>
          )}
        </div>
      ))}
    </div>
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
