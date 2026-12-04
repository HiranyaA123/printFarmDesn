import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import type { JobState } from '@print-farm/shared';
import type { TeamJobView as BaseJobView } from '../../server/jobs.ts';
import type { TeamJobExtras } from '../../server/course.ts';
import type { TeamUsage } from '../../server/course.ts';
import { api, ApiError, fileUrl, uploadForm } from '../api.ts';
import {
  Field,
  formatDay,
  formatHours,
  formatMinutes,
  formatTime,
  fromNow,
  Header,
  Hero,
  Notice,
  StateChip,
  Timeline,
  useCourse,
  useHashRoute,
  usePoll,
} from '../common.tsx';
import { nextDeadline, PRACTICE_TEAM } from '@print-farm/shared/course';
import { prefersReducedMotion, WingArt } from '../wing.tsx';
import { TipIcon } from '../tip-icons.tsx';

/** A job as the team sees it, with its place in the queue and collection details (12.15). */
type TeamJobView = BaseJobView & TeamJobExtras;
type QueueStatus = {
  queued: number;
  printingMinutes: number;
  printers: number;
  endsAt: string | null;
};
import type { LoadedModel, Vec3 } from '../stl-preview.tsx';
import { describeSettings } from '@print-farm/shared/settings-labels';
import type { OrientationChoice, PrintSettings } from '@print-farm/shared/print-settings';
import { SettingsPicker, type PrintOptions } from './SettingsPicker.tsx';

// three.js is only needed on the upload page, so it loads on demand.
const preview = () => import('../stl-preview.tsx');
const StlPreview = lazy(() => preview().then((m) => ({ default: m.StlPreview })));

type Me = {
  auth: { kind: 'team'; teamId: string } | { kind: 'demo'; name: string } | null;
  authMode: 'pin' | 'dev';
};

export function TeamApp() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState('');
  const refresh = useCallback(() => {
    api<Me>('/api/me').then(setMe, (e: Error) => setError(e.message));
  }, []);
  useEffect(refresh, [refresh]);
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!me) return <p className="loading">Loading…</p>;
  if (me.auth?.kind !== 'team')
    return <TeamLogin devMode={me.authMode === 'dev'} onDone={refresh} />;
  return <TeamHome teamId={me.auth.teamId} onLogout={refresh} />;
}

// ---------- sign in: team dropdown + PIN; first visitor sets the PIN ----------
function TeamLogin({ devMode, onDone }: { devMode: boolean; onDone: () => void }) {
  const [teams, setTeams] = useState<Array<{ id: string; needsSetup: boolean }>>([]);
  const [teamId, setTeamId] = useState(() => localStorage.getItem('pf-team') ?? '');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<typeof teams>('/api/teams').then(setTeams, (e: Error) => setError(e.message));
  }, []);
  const team = teams.find((t) => t.id === teamId);
  const streams = useMemo(() => [...new Set(teams.map((t) => t.id[0]))], [teams]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (team?.needsSetup)
        await api('/api/team/setup', { body: { teamId, pin, confirmPin, confirmed } });
      else await api('/api/team/login', { body: { teamId, pin } });
      try {
        localStorage.setItem('pf-team', teamId);
      } catch {
        /* private browsing */
      }
      onDone();
    } catch (err) {
      setError((err as Error).message);
      if (err instanceof ApiError && err.status === 409)
        api<typeof teams>('/api/teams').then(setTeams, () => undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="narrow">
      <Header />
      <Hero eyebrow="DESN1000 · UNSW Sydney" title="Print your part.">
        Upload an STL. The farm checks it, prints it, and you collect it.
      </Hero>
      <section className="card login">
        <h2>Sign in with your team</h2>
        <form onSubmit={submit} className="stack">
          <Field label="Your team">
            <select
              value={teamId}
              onChange={(e) => (
                setTeamId(e.target.value),
                setPin(''),
                setConfirmPin(''),
                setError('')
              )}
              required
            >
              <option value="">Choose stream and team…</option>
              {streams.map((s) => (
                <optgroup key={s} label={s === '0' ? 'Practice (for lectures)' : `Stream ${s}`}>
                  {teams
                    .filter((t) => t.id[0] === s)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id === PRACTICE_TEAM ? 'Practice team (never printed)' : `Team ${t.id}`}
                        {t.needsSetup ? ' (new)' : ''}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </Field>
          {team?.needsSetup && (
            <Notice tone="info">
              Team {team.id} has no PIN yet. Choose one now and share it with your teammates. Only
              set it up if you are in team {team.id}.
            </Notice>
          )}
          {team && (
            <Field label={team.needsSetup ? 'Choose a six-digit PIN' : 'Team PIN'}>
              <input
                type="password"
                inputMode="numeric"
                autoComplete={team.needsSetup ? 'new-password' : 'current-password'}
                pattern="\d{6}"
                maxLength={6}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                required
              />
            </Field>
          )}
          {team?.needsSetup && (
            <>
              <Field label="Type the PIN again">
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  pattern="\d{6}"
                  maxLength={6}
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                  required
                />
              </Field>
              <label className="check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  required
                />
                <span>I am in team {team.id}.</span>
              </label>
            </>
          )}
          {error && <Notice tone="bad">{error}</Notice>}
          <button className="primary" disabled={!team || busy}>
            {team?.needsSetup ? 'Set PIN and sign in' : 'Sign in'}
          </button>
          {!team?.needsSetup && team && (
            <p className="muted small">
              Forgot the PIN? Ask a teammate, or ask a demo to reset it.
            </p>
          )}
        </form>
        {devMode && (
          <div className="dev">
            <button
              onClick={() =>
                api('/api/dev/login', { body: { as: 'team', teamId: teamId || '1A' } }).then(
                  onDone,
                  (e: Error) => setError(e.message)
                )
              }
            >
              Log in as test team
            </button>
          </div>
        )}
      </section>
    </main>
  );
}

// ---------- signed in ----------
function TeamHome({ teamId, onLogout }: { teamId: string; onLogout: () => void }) {
  const route = useHashRoute();
  const logout = () => api('/api/logout', { body: {} }).finally(onLogout);
  const [, page, id] = route.split('/');
  return (
    // The upload page fills the window: the 3D preview stays put and only the form scrolls.
    <main className={page === 'new' ? 'wide fit' : undefined}>
      <Header
        context={`Team ${teamId}`}
        right={
          <>
            <a className={`button ghost${page ? '' : ' current'}`} href="#/">
              My prints
            </a>
            <a className={`button ghost${page === 'tips' ? ' current' : ''}`} href="#/tips">
              Design tips
            </a>
            {page && page !== 'new' && page !== 'tips' && (
              <a className="button primary" href="#/new">
                New print
              </a>
            )}
            <button className="ghost" onClick={logout}>
              Sign out
            </button>
          </>
        }
      />
      {teamId === PRACTICE_TEAM && (
        <Notice tone="info">
          This is the <strong>practice team</strong> for lectures. Uploads are checked like real
          ones, but they are never printed, and a demo clears them after the lecture.
        </Notice>
      )}
      {page === 'new' ? (
        <NewPrint previousJobId={id ?? null} />
      ) : page === 'tips' ? (
        <Tips />
      ) : page === 'jobs' && id ? (
        <JobDetail id={id} />
      ) : (
        <JobList teamId={teamId} />
      )}
    </main>
  );
}

function JobList({ teamId }: { teamId: string }) {
  const [jobs, setJobs] = useState<TeamJobView[] | null>(null);
  const [error, setError] = useState('');
  usePoll(
    () => api<TeamJobView[]>('/api/jobs').then(setJobs, (e: Error) => setError(e.message)),
    20_000
  );
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!jobs) return <p className="loading">Loading your prints…</p>;
  const active = jobs.filter((j) => !['collected', 'cancelled', 'rejected'].includes(j.state));
  const ready = jobs.filter((j) => j.state === 'ready').length;
  const hero = (
    <Hero
      eyebrow={`Team ${teamId}`}
      title="Your prints"
      actions={
        <a className="button inverse big" href="#/new">
          + New print
        </a>
      }
    >
      {jobs.length === 0
        ? 'Nothing yet. Upload an STL of your part to get started.'
        : `${active.length} in progress${ready ? ` · ${ready} ready to collect` : ''}`}
    </Hero>
  );
  const farm = <FarmStatus />;
  if (!jobs.length)
    return (
      <>
        {hero}
        {farm}
        <section className="card empty">
          <h2>No prints yet</h2>
          <p>
            Upload an STL of your part. The farm checks it, a demo approves it, and you will see
            here when it is ready.
          </p>
          <a className="button primary" href="#/new">
            Upload your first print
          </a>
        </section>
      </>
    );
  return (
    <section>
      {hero}
      {farm}
      <Updates />
      <h2 className="section-title">All prints</h2>
      <ul className="job-list">
        {jobs.map((j) => (
          <li key={j.id}>
            <a href={`#/jobs/${j.id}`} className="job-row">
              {j.files.some((f) => f.name === 'view-3.png') ? (
                <img src={fileUrl(j.id, 'view-3.png')} alt="" width={56} height={56} />
              ) : (
                <span className="thumb-blank" />
              )}
              <span className="job-row-main">
                <strong>
                  #{j.number} {j.title}
                </strong>
                <span className="muted small">
                  Uploaded {formatTime(j.createdAt)}
                  {j.copies > 1 && ` · ${j.copies} copies`}
                </span>
                <JobWhen job={j} />
              </span>
              <StateChip state={j.state} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

type TeamUpdates = {
  unseen: number;
  items: Array<{
    id: number;
    jobId: string;
    state: JobState;
    at: string;
    message: string;
    reason: string | null;
    byTeam: boolean;
    unseen: boolean;
  }>;
};

/** What changed since the team last looked. Teams are told here, not by email. */
function Updates() {
  const [data, setData] = useState<TeamUpdates | null>(null);
  const [showAll, setShowAll] = useState(false);
  const load = () => api<TeamUpdates>('/api/team/updates').then(setData, () => undefined);
  usePoll(load, 30_000);
  if (!data) return null;
  // Changes the team made itself (uploads, cancels) aren't news to them.
  const news = data.items.filter((i) => i.unseen && !i.byTeam);
  const recent = data.items.filter((i) => !i.byTeam).slice(0, 8);
  const markRead = () => api('/api/team/updates/seen', { body: {} }).then(load);
  if (!news.length && !showAll)
    return recent.length ? (
      <p className="updates-quiet muted small">
        No news since your last visit.{' '}
        <button className="link" onClick={() => setShowAll(true)}>
          Show recent updates
        </button>
      </p>
    ) : null;
  const list = news.length && !showAll ? news : recent;
  return (
    <section className="card updates" aria-live="polite">
      <div className="updates-head">
        <h2>{news.length ? `What’s new (${news.length})` : 'Recent updates'}</h2>
        {news.length > 0 ? (
          <button onClick={markRead}>Mark as read</button>
        ) : (
          <button className="link" onClick={() => setShowAll(false)}>
            Hide
          </button>
        )}
      </div>
      <ul className="plain">
        {list.map((u) => (
          <li key={u.id} className={u.unseen ? 'update unseen' : 'update'}>
            <StateChip state={u.state} />
            <a href={`#/jobs/${u.jobId}`}>{u.message}</a>
            {u.reason && <span className="muted small"> {u.reason}</span>}
            <span className="muted small">{formatTime(u.at)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const EXPLAIN: Partial<Record<JobState, string>> = {
  uploaded:
    'The farm will check your model shortly: size, strength of the mesh, slicing and print time.',
  checking:
    'The farm is checking and slicing your model in a few orientations. This takes a few minutes.',
  needs_changes:
    'Your model did not pass the checks. Fix the problems below, then upload a new version.',
  awaiting_approval: 'Your model passed the checks. A demo will look at it soon.',
  rejected: 'A demo did not approve this print. Read their message, then upload a new version.',
  queued:
    'Approved. It will print as soon as a printer is free. Parts from several teams may share a plate.',
  dispatching: 'Sending to a printer now.',
  printing: 'Printing now.',
  cooling: 'Finished printing. Waiting for the bed to cool before removing it.',
  clearing: 'Being removed from the printer.',
  needs_demo: 'Being removed from the printer.',
  ready:
    'Ready to collect. Look for the small tag with your team code on it; twist the tag off once you have your part.',
  collected: 'Collected. Enjoy!',
  failed: 'The print failed. A demo will look into it; you may be asked to upload again.',
  cancelled: 'This print was cancelled.',
};

function JobDetail({ id }: { id: string }) {
  const [job, setJob] = useState<TeamJobView | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<TeamJobView>(`/api/jobs/${id}`).then(setJob, (e: Error) => setError(e.message));
  usePoll(load, 15_000, [id]);
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!job) return <p className="loading">Loading…</p>;
  const images = job.files.filter(
    (f) => f.kind === 'view' || f.kind === 'thumbnail' || f.kind === 'photo'
  );
  const cancel = async () => {
    if (!confirm(`Cancel print #${job.number}?`)) return;
    try {
      await api(`/api/jobs/${job.id}/cancel`, { body: {} });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const terminal = ['needs_changes', 'rejected', 'failed', 'cancelled', 'collected'].includes(
    job.state
  );
  return (
    <section className="detail">
      <a href="#/" className="back">
        ← All prints
      </a>
      <div className="detail-head">
        <h1>
          #{job.number} {job.title}
        </h1>
        <StateChip state={job.state} />
      </div>
      <Notice
        tone={
          job.state === 'ready'
            ? 'good'
            : job.state === 'needs_changes' || job.state === 'rejected' || job.state === 'failed'
              ? 'warn'
              : 'info'
        }
      >
        {EXPLAIN[job.state]}
      </Notice>
      {job.decisionMessage && (
        <Notice tone="warn">
          <strong>Message from the demo:</strong> {job.decisionMessage}
        </Notice>
      )}
      {job.failureReason && <Notice tone="bad">{job.failureReason}</Notice>}
      {job.queue && <QueueNotice queue={job.queue} />}
      {job.collection && <CollectNotice collection={job.collection} />}
      <div className="gallery">
        {images.map((f) => (
          <figure key={f.name}>
            <img
              src={fileUrl(job.id, f.name)}
              alt={
                f.kind === 'photo'
                  ? 'Photo of your finished part'
                  : f.kind === 'thumbnail'
                    ? 'Slicer preview'
                    : 'Preview view'
              }
              loading="lazy"
            />
            <figcaption>
              {f.kind === 'photo'
                ? 'Finished part'
                : f.kind === 'thumbnail'
                  ? 'As sliced'
                  : ['Top', 'Front', 'Side', '3D'][Number(f.name[5])]}
            </figcaption>
          </figure>
        ))}
      </div>
      {job.printSettings && (
        <SettingsSummary settings={job.printSettings} orientation={job.orientation} />
      )}
      {job.check && (
        <div className="grid2">
          <section className="card">
            <h2>Checks</h2>
            <ul className="rules">
              {job.check.rules.map((r) => (
                <li key={r.id} className={r.pass ? 'pass' : 'fail'}>
                  <span aria-hidden="true">{r.pass ? '✓' : '✕'}</span>
                  <div>
                    <p>{r.message}</p>
                    {!r.pass && r.fix && <p className="fix">How to fix: {r.fix}</p>}
                  </div>
                </li>
              ))}
            </ul>
            {job.check.aiMessage && <p className="ai-note">{job.check.aiMessage}</p>}
          </section>
          {job.check.chosen && (
            <section className="card">
              <h2>Print estimate</h2>
              <dl className="stats">
                {job.copies > 1 && (
                  <>
                    <dt>Copies</dt>
                    <dd>{job.copies}, on one plate</dd>
                  </>
                )}
                <dt>Print time{job.copies > 1 ? ' (each)' : ''}</dt>
                <dd>{formatMinutes(job.check.chosen.printSeconds)}</dd>
                <dt>Filament{job.copies > 1 ? ' (each)' : ''}</dt>
                <dd>{job.check.chosen.filamentG?.toFixed(1) ?? '—'} g</dd>
                <dt>Supports</dt>
                <dd>{job.check.chosen.supportG?.toFixed(1) ?? '—'} g</dd>
                <dt>Size</dt>
                <dd>{job.check.mesh.bboxMm.map((n) => n.toFixed(1)).join(' × ')} mm</dd>
                <dt>Orientation</dt>
                <dd>{job.check.chosen.label}</dd>
              </dl>
            </section>
          )}
        </div>
      )}
      <section className="card">
        <h2>History</h2>
        <Timeline history={job.history} />
        {job.studentNote && <p className="muted">Your note: {job.studentNote}</p>}
      </section>
      <div className="actions">
        {job.cancellable && <button onClick={cancel}>Cancel this print</button>}
        {terminal && job.state !== 'collected' && (
          <a className="button primary" href={`#/new/${job.id}`}>
            Upload a new version
          </a>
        )}
        <a className="button" href={fileUrl(job.id, 'model.stl')}>
          Download STL
        </a>
      </div>
    </section>
  );
}

const PLATE_MM = 256;

function NewPrint({ previousJobId }: { previousJobId: string | null }) {
  const [file, setFile] = useState<File | null>(null);
  const [model, setModel] = useState<LoadedModel | null>(null);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [copies, setCopies] = useState(1);
  const course = useCourse();
  const maxCopies = course?.maxCopies ?? 1;
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [options, setOptions] = useState<PrintOptions | null>(null);
  const [settings, setSettings] = useState<PrintSettings | null>(null);
  // Which way up (BUILD_SPEC 12.12): the farm's choice, as modelled, or a face the team picks.
  const [orient, setOrient] = useState<'auto' | 'modelled' | 'pick'>('auto');
  const [picked, setPicked] = useState<{ down: Vec3; areaMm2: number } | null>(null);
  const down: Vec3 | null =
    orient === 'modelled' ? [0, 0, -1] : orient === 'pick' ? (picked?.down ?? null) : null;
  const orientation: OrientationChoice | null = down ? { down } : null;
  const needsPick = orient === 'pick' && !picked;
  useEffect(() => {
    api<PrintOptions>('/api/print-options').then(
      (o) => {
        setOptions(o);
        setSettings(o.limits.defaults);
      },
      (e: Error) => setError(e.message)
    );
  }, []);

  async function choose(f: File | undefined) {
    setError('');
    setModel(null);
    setPicked(null);
    if (!f) return;
    if (!/\.stl$/i.test(f.name))
      return setError(
        'Only .stl files can be printed. Export your part as STL from your CAD program.'
      );
    const limitMb = options?.uploadLimitMb ?? 50;
    if (f.size > limitMb * 1024 * 1024)
      return setError(`The file is over ${limitMb} MB. Export it at a coarser resolution.`);
    setFile(f);
    if (!title) setTitle(f.name.replace(/\.stl$/i, '').slice(0, 80));
    try {
      const { loadStl } = await preview();
      setModel(loadStl(await f.arrayBuffer()));
    } catch (e) {
      setError(`Could not read this STL: ${(e as Error).message}`);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file || !model || needsPick) return;
    setError('');
    setProgress(0);
    try {
      const { renderViews } = await preview();
      const views = await renderViews(model);
      const form = new FormData();
      form.append('title', title);
      form.append('note', note);
      form.append('copies', String(copies));
      if (settings) form.append('settings', JSON.stringify(settings));
      if (orientation) form.append('orientation', JSON.stringify(orientation));
      if (previousJobId) form.append('previousJobId', previousJobId);
      form.append('model', file, file.name);
      views.forEach((v, i) => form.append('views', v, `view-${i}.png`));
      const job = await uploadForm<TeamJobView>('/api/jobs', form, setProgress);
      location.hash = `#/jobs/${job.id}`;
    } catch (err) {
      setError((err as Error).message);
      setProgress(null);
    }
  }

  const longest = model ? Math.max(...model.sizeMm) : 0;
  return (
    <section>
      <Hero eyebrow="Upload" title={previousJobId ? 'Upload a new version' : 'New print'}>
        White PLA only. One part per upload (ask for several copies below). Sizes are read in
        millimetres. New to 3D printing? Read the <a href="#/tips">design tips</a> first.
      </Hero>
      <UploadOutlook />
      <form onSubmit={submit} className="upload">
        <div
          className={`dropzone ${dragging ? 'dragging' : ''}`}
          onDragOver={(e) => (e.preventDefault(), setDragging(true))}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => (e.preventDefault(), setDragging(false), choose(e.dataTransfer.files[0]))}
        >
          {model ? (
            <Suspense fallback={<p className="loading">Loading 3D preview…</p>}>
              <StlPreview
                model={model}
                down={down}
                picking={needsPick}
                onPick={(d, areaMm2) => setPicked({ down: d, areaMm2 })}
              />
              {needsPick && (
                <p className="pick-banner" aria-live="polite">
                  Click the face that should sit on the plate
                </p>
              )}
            </Suspense>
          ) : (
            <label className="dropzone-empty">
              <strong>Drop your STL here</strong>
              <span className="muted">or</span>
              <span className="button">Choose a file</span>
              <input
                type="file"
                accept=".stl"
                className="visually-hidden"
                onChange={(e) => choose(e.target.files?.[0])}
              />
            </label>
          )}
        </div>
        <div className="stack">
          {model && (
            <>
              <p>
                <strong>{file?.name}</strong>
                <br />
                <span className="muted">
                  {model.sizeMm.map((n) => n.toFixed(1)).join(' × ')} mm ·{' '}
                  {model.triangles.toLocaleString('en-AU')} triangles
                </span>
              </p>
              {longest < 2 && (
                <Notice tone="warn">
                  This part is under 2 mm long. If you exported it in inches or metres, export it
                  again in millimetres.
                </Notice>
              )}
              {longest > PLATE_MM && (
                <Notice tone="warn">
                  This part is longer than the 256 mm plate. It may still fit diagonally or rotated;
                  the farm will check.
                </Notice>
              )}
              <label className="button small-link">
                Choose a different file
                <input
                  type="file"
                  accept=".stl"
                  className="visually-hidden"
                  onChange={(e) => choose(e.target.files?.[0])}
                />
              </label>
            </>
          )}
          <Field label="Name of the print">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={80}
              required
            />
          </Field>
          <Field
            label="How many copies?"
            hint={
              maxCopies > 1
                ? `Up to ${maxCopies}. All copies print together on one plate, each with your team tag.`
                : 'One copy per upload.'
            }
          >
            <input
              type="number"
              min={1}
              max={maxCopies}
              value={copies}
              onChange={(e) =>
                setCopies(Math.max(1, Math.min(maxCopies, Math.round(Number(e.target.value) || 1))))
              }
              required
            />
          </Field>
          <Field label="Note for the demo (optional)" hint={`${300 - note.length} characters left`}>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value.slice(0, 300))}
              rows={3}
            />
          </Field>
          {model && (
            <fieldset className="settings orientation">
              <legend>Which way up</legend>
              {(
                [
                  ['auto', 'Let the farm choose', 'The fastest print with the least support.'],
                  [
                    'modelled',
                    'Keep it as modelled',
                    'The bottom of your CAD model sits on the plate.',
                  ],
                  [
                    'pick',
                    'Pick the face that sits on the plate',
                    'Click a flat face on the 3D model.',
                  ],
                ] as const
              ).map(([value, label, hint]) => (
                <label key={value} className={`choice${orient === value ? ' on' : ''}`}>
                  <input
                    type="radio"
                    name="orient"
                    checked={orient === value}
                    onChange={() => {
                      setOrient(value);
                      if (value !== 'pick') setPicked(null);
                    }}
                  />
                  <span>
                    <strong>{label}</strong>
                    <small>{hint}</small>
                  </span>
                </label>
              ))}
              {orient === 'pick' && picked && (
                <div className="picked">
                  <span>
                    Face picked ({Math.round(picked.areaMm2)} mm²). The preview shows it on the
                    plate.
                  </span>
                  <button type="button" className="small-button" onClick={() => setPicked(null)}>
                    Pick again
                  </button>
                </div>
              )}
              {orient === 'pick' && picked && picked.areaMm2 < 25 && (
                <Notice tone="warn">
                  That face is very small or curved, so the part may not stand on it. The farm adds
                  supports if they are turned on.
                </Notice>
              )}
              <p className="field-hint">
                Why choose? A print is weakest between its layers. If your part takes a load, lay it
                so the force runs along the layers, not across them.
              </p>
            </fieldset>
          )}
          {options && settings && (
            <SettingsPicker options={options} value={settings} onChange={setSettings} />
          )}
          {error && <Notice tone="bad">{error}</Notice>}
          {progress !== null ? (
            <div
              className="progress"
              role="progressbar"
              aria-valuenow={Math.round(progress * 100)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${Math.round(progress * 100)}%` }} />
              <em>{progress < 1 ? `Uploading… ${Math.round(progress * 100)}%` : 'Saving…'}</em>
            </div>
          ) : (
            <button className="primary" disabled={!model || needsPick}>
              {needsPick ? 'Pick a face first' : 'Upload print'}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

export function SettingsSummary({
  settings,
  orientation,
}: {
  settings: PrintSettings;
  orientation?: OrientationChoice | null;
}) {
  const way = !orientation
    ? 'The farm chooses'
    : orientation.down[2] < -0.999
      ? 'As modelled'
      : 'Your picked face down';
  return (
    <section className="card">
      <h2>Your print settings</h2>
      <dl className="stats">
        {[['Which way up', way] as [string, string], ...describeSettings(settings)].map(
          ([k, v]) => (
            <Fragment key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </Fragment>
          )
        )}
      </dl>
    </section>
  );
}

// ---------- queue, deadlines, collection and tips (BUILD_SPEC 12.15) ----------

/** How busy the farm is, the next deadline and the team's own totals. */
function FarmStatus() {
  const [status, setStatus] = useState<QueueStatus | null>(null);
  const [usage, setUsage] = useState<TeamUsage | null>(null);
  const course = useCourse();
  usePoll(() => {
    api<QueueStatus>('/api/queue-status').then(setStatus, () => undefined);
    api<TeamUsage>('/api/team/usage').then(setUsage, () => undefined);
  }, 60_000);
  const next = course ? nextDeadline(course.deadlines, new Date()) : null;
  if (!status && !next) return null;
  return (
    <section className="card farm-status" aria-label="Farm status">
      {status && (
        <p>
          <strong>Print queue:</strong>{' '}
          {status.queued
            ? `${status.queued} print${status.queued > 1 ? 's' : ''} waiting, about ${formatHours(status.printingMinutes)} of printing on ${status.printers} printer${status.printers === 1 ? '' : 's'}.`
            : 'empty: new prints start as soon as they are approved.'}
          {status.queued > 0 &&
            status.endsAt &&
            ` The last should be ready ${formatDay(status.endsAt)}.`}
        </p>
      )}
      {next && (
        <p>
          <strong>Next deadline:</strong> {next.title}, {formatDay(next.dueAt)} (
          {fromNow(next.dueAt)}). Upload early: everyone prints in the last days.
        </p>
      )}
      {usage && usage.uploads > 0 && (
        <p className="muted small">
          Your team so far: {usage.done} print{usage.done === 1 ? '' : 's'} done ({usage.parts} part
          {usage.parts === 1 ? '' : 's'}, {usage.plasticG} g of plastic, {usage.printHours} h of
          printing).
        </p>
      )}
    </section>
  );
}

/** One line under a print in the list: its place in the queue, or when to collect it. */
function JobWhen({ job }: { job: TeamJobView }) {
  if (job.collection)
    return (
      <span className={`small ${job.collection.overdue ? 'late' : 'muted'}`}>
        {job.collection.overdue
          ? 'Waiting on the shelf: please collect it'
          : `Collect by ${formatDay(job.collection.collectBy)}`}
      </span>
    );
  if (!job.queue) return null;
  const { position, readyAt, lateFor } = job.queue;
  return (
    <span className={`small ${lateFor ? 'late' : 'muted'}`}>
      {position ? `Number ${position} in the queue` : 'On a printer'}
      {readyAt && ` · ready about ${formatDay(readyAt)}`}
      {lateFor && ` · may miss "${lateFor.title}"`}
    </span>
  );
}

function QueueNotice({ queue }: { queue: NonNullable<TeamJobView['queue']> }) {
  return (
    <>
      <Notice tone="info">
        {queue.position && (
          <>
            Your print is <strong>number {queue.position}</strong> in the queue. Teams take turns,
            so one team's many uploads can't hold yours up.{' '}
          </>
        )}
        {queue.readyAt ? (
          <>
            Estimated ready: <strong>{formatDay(queue.readyAt)}</strong> ({fromNow(queue.readyAt)}).
            This is a rough estimate; parts share plates, so it is often sooner.
          </>
        ) : (
          'No printers are reporting right now, so there is no estimate yet.'
        )}
      </Notice>
      {queue.lateFor && (
        <Notice tone="warn">
          This may not be ready before <strong>{queue.lateFor.title}</strong> (
          {formatDay(queue.lateFor.dueAt)}). If that matters, talk to a demo.
        </Notice>
      )}
    </>
  );
}

function CollectNotice({ collection }: { collection: NonNullable<TeamJobView['collection']> }) {
  return (
    <Notice tone={collection.overdue ? 'warn' : 'good'}>
      {collection.overdue ? (
        <>
          <strong>Please collect it as soon as possible.</strong> It has been waiting since{' '}
          {formatDay(collection.readyAt)}.{' '}
        </>
      ) : (
        <>
          Collect it by <strong>{formatDay(collection.collectBy)}</strong>.{' '}
        </>
      )}
      <strong>Where:</strong> {collection.location || 'ask a demo at the print farm'}.
      {collection.note && <> {collection.note}</>}
    </Notice>
  );
}

/** On the upload page: the next deadline and how long the queue is right now. */
function UploadOutlook() {
  const course = useCourse();
  const [status, setStatus] = useState<QueueStatus | null>(null);
  useEffect(() => {
    api<QueueStatus>('/api/queue-status').then(setStatus, () => undefined);
  }, []);
  const next = course ? nextDeadline(course.deadlines, new Date()) : null;
  const busy = status && status.queued > 0 && status.endsAt;
  if (!next && !busy) return null;
  return (
    <Notice tone="info">
      {next && (
        <>
          Next deadline: <strong>{next.title}</strong>, {formatDay(next.dueAt)} (
          {fromNow(next.dueAt)}).{' '}
        </>
      )}
      {busy && (
        <>
          Right now {status.queued} print{status.queued > 1 ? 's are' : ' is'} waiting; the queue
          should be done about {formatDay(status.endsAt!)}.
        </>
      )}
    </Notice>
  );
}

/** Design tips, written by the course team on the demo Settings page. */
function Tips() {
  const course = useCourse();
  if (!course) return <p className="loading">Loading…</p>;
  return (
    <section>
      <Hero eyebrow="Before you upload" title="Design tips">
        Short advice for parts that print well the first time, so your morphing wing flies.
      </Hero>
      <WingArt className="tips-hero-art" tone="light" animated={!prefersReducedMotion()} />
      {course.tips.length === 0 ? (
        <p className="empty-line">No tips yet.</p>
      ) : (
        <div className="tips">
          {course.tips.map((t) => (
            <article key={t.id} className="card tip">
              <TipIcon icon={t.icon} />
              <div>
                <h2>{t.title}</h2>
                <p className="pre-line">{t.body}</p>
              </div>
            </article>
          ))}
        </div>
      )}
      <p>
        <a className="button primary" href="#/new">
          Upload a print
        </a>
      </p>
    </section>
  );
}
