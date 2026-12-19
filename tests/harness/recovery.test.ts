import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TASK_ID, initScenario, openScenario, readInventory } from '../../src/demo/harness-scenario.js';
import {
  ApprovalGate,
  InMemoryApprovalStore,
  InMemoryTaskStore,
  TaskRunner,
  type TaskState,
  type TaskStore,
} from '../../src/index.js';
import { approveWaiting, runApprovingAll, setup } from './helpers.js';

const twoWrites = (request: { purpose: string }) =>
  request.purpose === 'plan'
    ? { steps: [
        { tool: 'set_value', input: { key: 'a', value: 1 } },
        { tool: 'read_value', input: { key: 'a' } },
        { tool: 'set_value', input: { key: 'b', value: 2 } },
      ] }
    : { steps: [] };

/** Store wrapper that throws instead of saving once `when` matches: the process "dies" there. */
function crashingStore(inner: TaskStore, when: (state: TaskState) => boolean): TaskStore {
  let armed = true;
  return {
    load: (id) => inner.load(id),
    async save(state) {
      if (armed && when(state)) {
        armed = false;
        throw new Error('simulated crash before checkpoint');
      }
      await inner.save(state);
    },
  };
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('crash recovery', () => {
  it('resumes after a crash between the executed write and the task checkpoint without writing again', async () => {
    const approvals = new InMemoryApprovalStore();
    const tasks = new InMemoryTaskStore();
    const first = setup(twoWrites, {
      approvalStore: approvals,
      taskStore: crashingStore(tasks, (s) => s.steps[0]?.status === 'succeeded'),
    });
    await first.runner.create('two writes', 'task-crash');
    await approveWaiting(first.gate, await first.runner.run('task-crash'));
    await expect(first.runner.run('task-crash')).rejects.toThrow('simulated crash');
    expect(first.target.applyCalls).toEqual(['a']);
    expect((await tasks.load('task-crash'))?.steps[0]?.status).toBe('running');

    // Fresh runner and gate (new process), same durable stores and same target.
    const gate = new ApprovalGate({ store: approvals });
    const runner = new TaskRunner({ ...first.runnerOptions, gate, store: tasks });
    const done = await runApprovingAll(runner, gate, 'task-crash');

    expect(done.status).toBe('completed');
    expect(first.target.applyCalls).toEqual(['a', 'b']);
    expect(first.target.values).toEqual({ a: 1, b: 2 });
    const resumed = done.events.find((e) => e.type === 'task.resumed' && e.detail?.previousStatus === 'running');
    expect(resumed?.stepId).toBe('step-1');
    expect(done.events.find((e) => e.type === 'step.succeeded' && e.stepId === 'step-1')?.detail?.replayed).toBe(true);
    expect(done.steps[0]?.write?.approvedBy).toBe('reviewer-1');
  });

  it('skips steps that were checkpointed before the crash', async () => {
    const tasks = new InMemoryTaskStore();
    const approvals = new InMemoryApprovalStore();
    let reads = 0;
    const first = setup(twoWrites, {
      approvalStore: approvals,
      taskStore: crashingStore(tasks, (s) => s.steps[2]?.status === 'awaiting_approval'),
    });
    const { readTool, writeTool } = first.target;
    const counted = { ...readTool, run: (input: Record<string, unknown>) => { reads += 1; return readTool.run(input); } };
    const runnerOptions = { ...first.runnerOptions, tools: [counted, writeTool] };
    const crashing = new TaskRunner(runnerOptions);
    await crashing.create('two writes', 'task-skip');
    await approveWaiting(first.gate, await crashing.run('task-skip'));
    await expect(crashing.run('task-skip')).rejects.toThrow('simulated crash');
    expect(reads).toBe(1);

    const runner = new TaskRunner({ ...runnerOptions, gate: new ApprovalGate({ store: approvals }), store: tasks });
    const done = await runApprovingAll(runner, new ApprovalGate({ store: approvals }), 'task-skip');
    expect(done.status).toBe('completed');
    expect(reads).toBe(1);
    expect(first.target.applyCalls).toEqual(['a', 'b']);
  });

  it('refuses to continue when an earlier run died mid-write (proposal still executing)', async () => {
    const approvals = new InMemoryApprovalStore();
    const tasks = new InMemoryTaskStore();
    const first = setup(twoWrites, { approvalStore: approvals, taskStore: tasks });
    const hanging = { ...first.target.writeTool, apply: () => new Promise<never>(() => {}) };
    const dying = new TaskRunner({ ...first.runnerOptions, tools: [first.target.readTool, hanging] });
    await dying.create('two writes', 'task-stale');
    await approveWaiting(first.gate, await dying.run('task-stale'));
    void dying.run('task-stale'); // never settles: the "process" is stuck inside apply()
    await new Promise((resolve) => setTimeout(resolve, 10));

    const runner = new TaskRunner({ ...first.runnerOptions, gate: new ApprovalGate({ store: approvals }), store: tasks });
    const task = await runner.run('task-stale');
    expect(task.status).toBe('failed');
    expect(task.failureReason).toMatch(/write outcome unknown: proposal prop_\S+ is still "executing"/);
    expect(task.replans).toBe(0);
    expect(first.target.applyCalls).toEqual([]);
  });

  it('survives a real SIGKILL of the sample CLI and finishes with one write per SKU', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-kill-'));
    dirs.push(dir);
    await initScenario(dir);
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/demo/harness-cli.ts', 'run', dir, '--approve-as-reviewer', '--pause-before-checkpoint', 'step-4'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('PAUSED_BEFORE_CHECKPOINT')) child.kill('SIGKILL');
    });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timeout: ${stdout}`)); }, 15_000);
      child.on('close', (_code, sig) => { clearTimeout(timer); resolve(sig); });
    });
    expect(signal).toBe('SIGKILL');
    expect(readInventory(dir).writes).toEqual([{ sku: 'SKU-1001', quantity: 50 }, { sku: 'SKU-1002', quantity: 20 }]);

    const scenario = openScenario(dir);
    expect((await scenario.store.load(TASK_ID))?.steps[3]?.status).toBe('running');
    let task = await scenario.runner.run(TASK_ID);
    while (task.status === 'awaiting_approval') {
      await scenario.approvePending();
      task = await scenario.runner.run(TASK_ID);
    }
    expect(task.status).toBe('completed');
    expect(task.events.find((e) => e.type === 'step.succeeded' && e.stepId === 'step-4')?.detail?.replayed).toBe(true);
    expect(readInventory(dir).writes).toEqual([
      { sku: 'SKU-1001', quantity: 50 },
      { sku: 'SKU-1002', quantity: 20 },
      { sku: 'SKU-1003', quantity: 60 },
    ]);
  }, 30_000);
});
