import type { TimelineEvent, TimelineEventType } from '../../src/harness/types';

export type Tone = 'neutral' | 'approve' | 'retry' | 'fail' | 'replan' | 'compact' | 'resume' | 'done';

export const TONE: Record<TimelineEventType, Tone> = {
  'task.created': 'neutral',
  'task.resumed': 'resume',
  'plan.created': 'replan',
  'step.started': 'neutral',
  'step.retry': 'retry',
  'approval.requested': 'approve',
  'approval.approved': 'approve',
  'approval.rejected': 'fail',
  'readback.checked': 'approve',
  'step.succeeded': 'done',
  'step.failed': 'fail',
  'replan.created': 'replan',
  'context.compacted': 'compact',
  'task.completed': 'done',
  'task.failed': 'fail',
};

export const TONE_CLASS: Record<Tone, { text: string; bar: string; wash: string }> = {
  neutral: { text: 'text-muted', bar: 'bg-rule', wash: '' },
  approve: { text: 'text-approve', bar: 'bg-approve', wash: '' },
  retry: { text: 'text-retry', bar: 'bg-retry', wash: 'bg-retry/[0.06]' },
  fail: { text: 'text-fail', bar: 'bg-fail', wash: 'bg-fail/[0.07]' },
  replan: { text: 'text-replan', bar: 'bg-replan', wash: 'bg-replan/[0.05]' },
  compact: { text: 'text-compact', bar: 'bg-compact', wash: 'bg-compact/[0.06]' },
  resume: { text: 'text-resume', bar: 'bg-resume', wash: 'bg-resume/[0.07]' },
  done: { text: 'text-ink', bar: 'bg-ink', wash: '' },
};

export const FILTERS: Record<string, (e: TimelineEvent) => boolean> = {
  All: () => true,
  'Failures & replans': (e) => ['step.retry', 'step.failed', 'replan.created', 'approval.rejected', 'task.failed'].includes(e.type),
  'Approvals & read-back': (e) => e.type.startsWith('approval.') || e.type === 'readback.checked',
  'Recovery & context': (e) => ['task.resumed', 'context.compacted'].includes(e.type) || e.detail?.replayed === true,
};

const s = (v: unknown) => (Array.isArray(v) ? v.join(', ') : String(v));
export const shortHash = (h: unknown) => (typeof h === 'string' ? `${h.slice(0, 10)}…` : '');

export function describe(e: TimelineEvent): string {
  const d = e.detail ?? {};
  switch (e.type) {
    case 'task.created': return `Task created. Goal: ${s(d.goal)}`;
    case 'task.resumed': return `Resumed from checkpoint (stored status was ${s(d.previousStatus)})`;
    case 'plan.created': return `Model ${s(d.purpose)} round ${s(d.round)}: ${(d.stepIds as unknown[]).length} steps (${s(d.stepIds)})`;
    case 'step.started': return d.replayed ? `${s(d.tool)} restarted; proposal already executed, using its saved receipt` : `${s(d.tool)} started`;
    case 'step.retry': return `Attempt ${s(d.attempt)} failed: ${s(d.error)}. Backing off ${s(d.delayMs)} ms`;
    case 'approval.requested': return `Approval requested: ${s(d.summary)}`;
    case 'approval.approved': return `Approved by ${s(d.by)}`;
    case 'approval.rejected': return `Rejected by ${s(d.by)}: ${s(d.reason)}`;
    case 'readback.checked': return `Read-back ${s(d.status)}`;
    case 'step.succeeded': return d.replayed ? 'Succeeded from saved receipt; no second write' : `Succeeded after ${s(d.attempts)} attempt(s)`;
    case 'step.failed': return `Failed after ${s(d.attempts)} attempt(s): ${s(d.reason)}`;
    case 'replan.created': return `Replan ${s(d.round)}: new steps ${s(d.stepIds)}${(d.supersededStepIds as unknown[])?.length ? `, dropped ${s(d.supersededStepIds)}` : ''}`;
    case 'context.compacted': return `Compacted ${s(d.stepIds)} into a summary (${s(d.beforeChars)} to ${s(d.afterChars)} chars of raw history)`;
    case 'task.completed': return `Task completed with ${s(d.steps)} steps`;
    case 'task.failed': return `Task failed: ${s(d.reason)}`;
  }
}
