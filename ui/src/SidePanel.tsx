import type { Step } from '../../src/harness/types';
import type { Snapshot } from './api';
import { shortHash } from './format';

const STEP_GLYPH: Record<Step['status'], { mark: string; cls: string }> = {
  pending: { mark: '○', cls: 'text-muted' },
  running: { mark: '◐', cls: 'text-resume' },
  awaiting_approval: { mark: '◇', cls: 'text-approve' },
  succeeded: { mark: '●', cls: 'text-ink' },
  failed: { mark: '✕', cls: 'text-fail' },
  superseded: { mark: '–', cls: 'text-muted line-through' },
};

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border border-rule bg-card">
      <h3 className="border-b border-rule px-4 py-2 text-[10.5px] uppercase tracking-[0.18em] text-muted">{title}</h3>
      <div className="px-4 py-3">{children}</div>
    </div>
  );
}

export function SidePanel({ snap }: { snap: Snapshot }) {
  const task = snap.task!;
  const compacted = new Set(task.context.compactedStepIds);
  const writesBySku = snap.inventory.writes.reduce<Record<string, number>>((acc, w) => ({ ...acc, [w.sku]: (acc[w.sku] ?? 0) + 1 }), {});

  return (
    <aside className="flex flex-col gap-4">
      <Card title="Plan and steps">
        <ul className="flex flex-col gap-1.5 text-[12px]">
          {task.steps.map((step) => {
            const glyph = STEP_GLYPH[step.status];
            return (
              <li key={step.id} className="grid grid-cols-[14px_52px_1fr] gap-x-2">
                <span className={glyph.cls}>{glyph.mark}</span>
                <span className="text-muted">{step.id}</span>
                <span className={step.status === 'superseded' ? 'text-muted line-through' : ''}>
                  {step.tool} <span className="text-muted">{Object.entries(step.input).map(([k, v]) => `${k}=${String(v)}`).join()}</span>
                  {step.attempts > 1 && <span className="ml-1 text-retry">×{step.attempts}</span>}
                  {step.write && <span className="block text-[11px] text-approve">approved by {step.write.approvedBy} · {shortHash(step.write.payloadHash)}</span>}
                  {step.error && <span className="block text-[11px] text-fail">{step.error}</span>}
                  {compacted.has(step.id) && <span className="block text-[10.5px] uppercase tracking-wider text-compact">in summary</span>}
                </span>
              </li>
            );
          })}
        </ul>
      </Card>

      <Card title="Model context">
        <p className="font-display text-[19px] leading-snug italic text-ink/90">
          {task.context.summary ? `“${task.context.summary}”` : 'No compaction yet. The model sees every finished step verbatim.'}
        </p>
        <p className="mt-2 text-[11px] text-muted">
          Write hashes and failure reasons are rendered from step records on every prompt, outside the summary.
        </p>
      </Card>

      <Card title="Sandbox inventory">
        <table className="w-full text-[12px]">
          <thead className="text-left text-[10.5px] uppercase tracking-wider text-muted">
            <tr><th className="font-normal">SKU</th><th className="font-normal">On hand</th><th className="font-normal">Writes</th></tr>
          </thead>
          <tbody>
            {Object.entries(snap.inventory.stock).map(([sku, qty]) => (
              <tr key={sku} className="border-t border-rule/60">
                <td className="py-1">{sku}</td>
                <td className="tabular-nums">{qty}</td>
                <td className={`tabular-nums ${(writesBySku[sku] ?? 0) > 1 ? 'font-semibold text-fail' : ''}`}>{writesBySku[sku] ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </aside>
  );
}
