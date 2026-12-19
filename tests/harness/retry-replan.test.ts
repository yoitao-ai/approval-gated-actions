import { describe, expect, it } from 'vitest';
import { runApprovingAll, setup, types } from './helpers.js';

const plan = (steps: unknown[]) => ({ steps });

describe('retry and replanning', () => {
  it('retries a failing write inside one approval with exponential backoff', async () => {
    const { runner, gate, target, delays } = setup(
      (request) => (request.purpose === 'plan' ? plan([{ tool: 'set_value', input: { key: 'a', value: 5 } }]) : plan([])),
      { failures: { a: ['timeout 1', 'timeout 2'] } },
    );
    await runner.create('flaky write', 'task-retry');
    const task = await runApprovingAll(runner, gate, 'task-retry');

    expect(task.status).toBe('completed');
    expect(target.applyCalls).toEqual(['a', 'a', 'a']);
    expect(delays).toEqual([100, 200]);
    expect(task.steps[0]).toMatchObject({ status: 'succeeded', attempts: 3 });
    expect(task.events.filter((e) => e.type === 'step.retry').map((e) => e.detail)).toEqual([
      { attempt: 1, error: 'timeout 1', delayMs: 100 },
      { attempt: 2, error: 'timeout 2', delayMs: 200 },
    ]);
    // One approval covered all three attempts.
    expect(types(task).filter((t) => t === 'approval.requested')).toHaveLength(1);
  });

  it('caps backoff at maxDelayMs and honours maxAttempts', async () => {
    const { runner, delays } = setup(
      (request) => (request.purpose === 'plan' ? plan([{ tool: 'read_value', input: { key: 'a' } }]) : plan([])),
      { retry: { maxAttempts: 4, initialDelayMs: 300, multiplier: 3, maxDelayMs: 1_000 }, tools: [
        { kind: 'read', name: 'read_value', description: 'always fails', run: () => { throw new Error('down'); } },
      ], maxReplans: 0 },
    );
    await runner.create('read', 'task-backoff');
    const task = await runner.run('task-backoff');
    expect(delays).toEqual([300, 900, 1_000]);
    expect(task.steps[0]).toMatchObject({ status: 'failed', attempts: 4, error: 'down' });
    expect(task.status).toBe('failed');
  });

  it('replans after retries are exhausted and passes the failure reason to the model', async () => {
    const { runner, gate, llm, target } = setup(
      (request) => {
        if (request.purpose === 'plan') {
          return plan([
            { tool: 'set_value', input: { key: 'a', value: 500 } },
            { tool: 'set_value', input: { key: 'z', value: 1 } },
          ]);
        }
        if (request.purpose === 'replan') return plan([{ tool: 'set_value', input: { key: 'a', value: 100 } }]);
        return plan([]);
      },
      { failures: { a: ['limit is 100', 'limit is 100', 'limit is 100'] } },
    );
    await runner.create('set a', 'task-replan');
    const task = await runApprovingAll(runner, gate, 'task-replan');

    expect(task.status).toBe('completed');
    expect(task.replans).toBe(1);
    expect(target.values).toEqual({ a: 100 });
    expect(task.steps.map((s) => [s.id, s.status])).toEqual([
      ['step-1', 'failed'], ['step-2', 'superseded'], ['step-3', 'succeeded'],
    ]);
    const replanPrompt = llm.requests.find((r) => r.purpose === 'replan')!.prompt;
    expect(replanPrompt).toContain('Step step-1 (set_value) failed after 3 attempt(s): limit is 100');
    expect(replanPrompt).toContain('step-2 set_value {"key":"z","value":1} -> pending');
    expect(task.events.find((e) => e.type === 'replan.created')?.detail).toMatchObject({
      round: 1, reason: 'limit is 100', supersededStepIds: ['step-2'], stepIds: ['step-3'],
    });
  });

  it('fails the task and writes task.failed once the replan limit is used up', async () => {
    const { runner, gate, llm } = setup(
      (request) =>
        request.purpose === 'continue' ? plan([]) : plan([{ tool: 'set_value', input: { key: 'a', value: 1 } }]),
      { failures: { a: Array(20).fill('target offline') }, maxReplans: 2, retry: { maxAttempts: 2 } },
    );
    await runner.create('never works', 'task-limit');
    const task = await runApprovingAll(runner, gate, 'task-limit');

    expect(task.status).toBe('failed');
    expect(task.replans).toBe(2);
    expect(llm.requests.filter((r) => r.purpose === 'replan')).toHaveLength(2);
    expect(task.steps.map((s) => s.status)).toEqual(['failed', 'failed', 'failed']);
    expect(task.failureReason).toBe('step-3 failed and the replan limit (2) is used up: target offline');
    expect(task.events.at(-1)).toMatchObject({ type: 'task.failed', detail: { reason: task.failureReason } });
    // Every attempt went through its own approved proposal, and each proposal ended failed.
    for (const step of task.steps) {
      const requested = task.events.find((e) => e.type === 'approval.requested' && e.stepId === step.id);
      expect((await gate.getProposal(String(requested?.detail?.proposalId)))?.status).toBe('failed');
    }
  });

  it('does not retry a write whose read-back mismatches; it replans instead', async () => {
    const { runner, gate, target } = setup(
      (request) => (request.purpose === 'plan' ? plan([{ tool: 'set_value', input: { key: 'a', value: 7 } }]) : plan([])),
      { maxReplans: 0 },
    );
    Object.assign(target.writeTool, { readBack: () => ({ observed: { a: 6 } }) });
    await runner.create('mismatch', 'task-mismatch');
    const task = await runApprovingAll(runner, gate, 'task-mismatch');
    expect(target.applyCalls).toEqual(['a']);
    expect(task.steps[0]?.write?.verification).toBe('mismatch');
    expect(task.steps[0]?.error).toContain('read-back mismatch');
    expect(task.status).toBe('failed');
  });
});
