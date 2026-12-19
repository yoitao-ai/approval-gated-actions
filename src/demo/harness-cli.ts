import type { TaskState, TaskStore, TimelineEvent } from '../harness/types.js';
import { REVIEWER, TASK_ID, initScenario, openScenario, readInventory } from './harness-scenario.js';

const SHOWN: Partial<Record<TimelineEvent['type'], readonly string[]>> = {
  'task.resumed': ['previousStatus'],
  'plan.created': ['purpose', 'stepIds'],
  'step.started': ['tool', 'replayed'],
  'step.retry': ['attempt', 'error', 'delayMs'],
  'approval.requested': ['summary'],
  'approval.approved': ['by'],
  'approval.rejected': ['by', 'reason'],
  'readback.checked': ['status'],
  'step.succeeded': ['attempts', 'replayed'],
  'step.failed': ['attempts', 'reason'],
  'replan.created': ['round', 'supersededStepIds', 'stepIds'],
  'context.compacted': ['stepIds', 'beforeChars', 'afterChars'],
  'task.failed': ['reason'],
};

export function formatEvent(event: TimelineEvent): string {
  const fields = (SHOWN[event.type] ?? [])
    .filter((key) => event.detail?.[key] !== undefined)
    .map((key) => `${key}=${JSON.stringify(event.detail?.[key])}`);
  return [`#${event.seq}`, event.type, event.stepId ?? '', ...fields].filter(Boolean).join(' ');
}

/** Prints each newly saved timeline event; optionally hangs right before one checkpoint. */
function loggingStore(inner: TaskStore, pauseBeforeCheckpointOf?: string): TaskStore {
  let shownSeq: number | undefined;
  return {
    async load(id) {
      const task = await inner.load(id);
      shownSeq ??= task?.events.length ?? 0;
      return task;
    },
    async save(state: TaskState) {
      if (pauseBeforeCheckpointOf && state.steps.find((s) => s.id === pauseBeforeCheckpointOf)?.status === 'succeeded') {
        console.log(`PAUSED_BEFORE_CHECKPOINT ${pauseBeforeCheckpointOf} (write and receipt saved, task checkpoint not saved)`);
        await new Promise<void>(() => { setInterval(() => {}, 60_000); });
      }
      await inner.save(state);
      for (const event of state.events.slice(shownSeq ?? 0)) console.log(formatEvent(event));
      shownSeq = state.events.length;
    },
  };
}

async function main(): Promise<void> {
  const [command, dir, ...rest] = process.argv.slice(2);
  if (!command || !dir) throw new Error('Usage: harness-cli <init|run|approve|show> <dir> [--approve-as-reviewer] [--pause-before-checkpoint <step-id>]');
  if (command === 'init') {
    const task = await initScenario(dir);
    console.log(`Created ${task.id}: ${task.goal}`);
    return;
  }
  if (command === 'show') {
    const scenario = openScenario(dir);
    const task = await scenario.store.load(TASK_ID);
    const inventory = readInventory(dir);
    console.log(`status=${task?.status} steps=${task?.steps.map((s) => `${s.id}:${s.status}`).join(',')}`);
    console.log(`stock=${JSON.stringify(inventory.stock)} writes=${JSON.stringify(inventory.writes)}`);
    return;
  }
  if (command === 'approve') {
    const ids = await openScenario(dir).approvePending();
    console.log(ids.length ? `Approved ${ids.join(', ')} as ${REVIEWER.id}` : 'Nothing to approve');
    return;
  }
  if (command === 'run') {
    const pauseIndex = rest.indexOf('--pause-before-checkpoint');
    const pauseStep = pauseIndex >= 0 ? rest[pauseIndex + 1] : undefined;
    const scenario = openScenario(dir, (store) => loggingStore(store, pauseStep));
    let task = await scenario.runner.run(TASK_ID);
    while (task.status === 'awaiting_approval' && rest.includes('--approve-as-reviewer')) {
      const ids = await scenario.approvePending();
      console.log(`  (reviewer ${REVIEWER.id} approved ${ids.length} proposal(s))`);
      task = await scenario.runner.run(TASK_ID);
    }
    console.log(`TASK ${task.status}${task.failureReason ? `: ${task.failureReason}` : ''}`);
    return;
  }
  throw new Error(`Unknown command ${command}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
