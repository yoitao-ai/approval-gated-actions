import { useEffect, useState } from 'react';
import { call, type Snapshot } from './api';
import { SidePanel } from './SidePanel';
import { Timeline } from './Timeline';

function statusOf(snap: Snapshot): { label: string; cls: string } {
  const task = snap.task!;
  if (snap.busy) return { label: 'Running', cls: 'text-resume border-resume' };
  if (task.status === 'completed') return { label: 'Completed', cls: 'text-ink border-ink' };
  if (task.status === 'failed') return { label: 'Failed', cls: 'text-fail border-fail' };
  if (task.status === 'awaiting_approval') return { label: 'Awaiting approval', cls: 'text-approve border-approve' };
  return task.steps.length ? { label: 'Interrupted', cls: 'text-fail border-fail' } : { label: 'Not started', cls: 'text-muted border-muted' };
}

export function App() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(() => { call('/api/task').then(setSnap, (e: Error) => setError(e.message)); }, []);

  async function post(path: string) {
    setWorking(true);
    setError(null);
    try { setSnap(await call(path, 'POST')); } catch (e) { setError((e as Error).message); } finally { setWorking(false); }
  }

  if (!snap?.task) return <p className="p-10 text-muted">{error ?? 'Loading task…'}</p>;
  const task = snap.task;
  const status = statusOf(snap);
  const current = task.steps.find((s) => ['running', 'awaiting_approval', 'pending'].includes(s.status));
  const interrupted = status.label === 'Interrupted';
  const canResume = !working && snap.pending.length === 0 && (task.status === 'running' || task.status === 'awaiting_approval');
  const count = (type: string) => task.events.filter((e) => e.type === type).length;
  const metrics: Array<[string, number]> = [
    ['steps', task.steps.length],
    ['retries', count('step.retry')],
    ['replans', task.replans],
    ['compactions', count('context.compacted')],
    ['approved writes', task.steps.filter((s) => s.write).length],
    ['crash resumes', task.events.filter((e) => e.type === 'task.resumed' && e.detail?.previousStatus === 'running').length],
  ];

  return (
    <main className="mx-auto max-w-[1320px] px-8 py-8">
      <header className="mb-8 border-b-2 border-ink pb-6">
        <div className="flex items-center justify-between text-[11px] uppercase tracking-[0.2em] text-muted">
          <span>approval-gated-actions / agent harness</span>
          <span>{task.id} · checkpoint v{task.version}</span>
        </div>
        <div className="mt-4 flex items-start justify-between gap-8">
          <h1 className="max-w-[1040px] font-display text-[36px] leading-[1.1]">
            <span className="italic text-muted">Goal:</span> {task.goal}
          </h1>
          <div className={`mt-2 shrink-0 rotate-[-4deg] border-2 px-4 py-2 text-[13px] font-semibold uppercase tracking-[0.2em] ${status.cls}`}>
            {status.label}
          </div>
        </div>
        <dl className="mt-6 flex flex-wrap gap-x-10 gap-y-2">
          {metrics.map(([label, value]) => (
            <div key={label} className="flex items-baseline gap-2">
              <dd className="font-display text-[34px] leading-none tabular-nums">{value}</dd>
              <dt className="text-[11px] uppercase tracking-[0.14em] text-muted">{label}</dt>
            </div>
          ))}
        </dl>
      </header>

      {(interrupted || snap.pending.length > 0 || error) && (
        <div className={`mb-6 flex items-center justify-between gap-6 border-l-4 bg-card px-5 py-4 ${interrupted ? 'border-fail' : 'border-approve'}`}>
          <div className="text-[13px] leading-relaxed">
            {interrupted && current && (
              <>
                <p className="font-semibold text-fail">The run that owned this task stopped at checkpoint v{task.version}.</p>
                <p>
                  Last saved state: <b>{current.id}</b> ({current.tool}) is <b>{current.status}</b>. Resuming re-proposes it with the same
                  idempotency key; an executed proposal returns its saved receipt instead of writing again.
                </p>
              </>
            )}
            {!interrupted && snap.pending.map((p) => (
              <p key={p.proposalId}>
                <b>{p.stepId}</b> waits for approval: {p.summary}{' '}
                <span className="text-muted">({p.diff.map((d) => `${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`).join(', ')})</span>
              </p>
            ))}
            {error && <p className="text-fail">{error}</p>}
          </div>
          <div className="flex shrink-0 gap-2">
            {snap.pending.length > 0 && (
              <button disabled={working} onClick={() => post('/api/approve')} className="border-2 border-approve bg-approve px-4 py-2 text-[12px] font-semibold uppercase tracking-[0.14em] text-paper disabled:opacity-50">
                Approve and continue
              </button>
            )}
            {canResume && (
              <button disabled={working} onClick={() => post('/api/resume')} className="border-2 border-ink bg-ink px-4 py-2 text-[12px] font-semibold uppercase tracking-[0.14em] text-paper hover:bg-resume hover:border-resume disabled:opacity-50">
                {working ? 'Running…' : 'Resume from checkpoint'}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)_380px] gap-8">
        <Timeline events={task.events} start={task.createdAt} />
        <SidePanel snap={snap} />
      </div>
    </main>
  );
}
