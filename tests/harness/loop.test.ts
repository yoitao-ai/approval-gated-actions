import { describe, expect, it } from 'vitest';
import { reviewer, runApprovingAll, setup, types } from './helpers.js';

describe('TaskRunner agent loop', () => {
  it('plans, runs reads directly, pauses writes for approval, and asks the model again after observing', async () => {
    const { runner, gate, llm, target } = setup((request) => {
      if (request.purpose === 'plan') {
        return { steps: [
          { tool: 'read_value', input: { key: 'a' }, description: 'look first' },
          { tool: 'set_value', input: { key: 'a', value: 1 }, description: 'write a' },
        ] };
      }
      // continue rounds: add one follow-up write the first time, then finish
      return request.prompt.includes('{"key":"b"')
        ? { steps: [] }
        : { steps: [{ tool: 'set_value', input: { key: 'b', value: 2 }, description: 'follow-up' }] };
    });
    await runner.create('set a then b', 'task-loop');

    const paused = await runner.run('task-loop');
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.steps.map((s) => [s.id, s.status])).toEqual([
      ['step-1', 'succeeded'],
      ['step-2', 'awaiting_approval'],
    ]);
    expect(target.applyCalls).toEqual([]);

    // Running again without a decision keeps waiting and does not write.
    expect((await runner.run('task-loop')).status).toBe('awaiting_approval');
    expect(target.applyCalls).toEqual([]);

    const done = await runApprovingAll(runner, gate, 'task-loop');
    expect(done.status).toBe('completed');
    expect(target.values).toEqual({ a: 1, b: 2 });
    expect(llm.requests.map((r) => r.purpose)).toEqual(['plan', 'continue', 'continue']);
    expect(llm.requests[1]?.prompt).toContain('step-2 set_value {"key":"a","value":1} -> succeeded');
    expect(done.steps.map((s) => s.write?.approvedBy ?? null)).toEqual([null, reviewer.id, reviewer.id]);
    expect(types(done)).toEqual(expect.arrayContaining([
      'task.created', 'plan.created', 'approval.requested', 'approval.approved', 'readback.checked', 'task.completed',
    ]));
    const proposalId = String(done.events.find((e) => e.type === 'approval.requested')?.detail?.proposalId);
    expect((await gate.getAuditTrail(proposalId)).map((e) => e.eventType)).toEqual([
      'proposal.created', 'proposal.approved', 'execution.started', 'execution.succeeded', 'verification.verified',
    ]);
  });

  it('treats a rejected proposal as a failed step and replans without writing', async () => {
    const { runner, gate, llm, target } = setup((request) =>
      request.purpose === 'plan'
        ? { steps: [{ tool: 'set_value', input: { key: 'a', value: 99 } }] }
        : request.purpose === 'replan'
          ? { steps: [{ tool: 'read_value', input: { key: 'a' } }] }
          : { steps: [] });
    await runner.create('risky write', 'task-reject');
    const paused = await runner.run('task-reject');
    const proposalId = String(paused.events.at(-1)?.detail?.proposalId);
    await gate.reject(proposalId, reviewer, 'value too high');

    const done = await runner.run('task-reject');
    expect(done.status).toBe('completed');
    expect(target.applyCalls).toEqual([]);
    expect(done.steps[0]).toMatchObject({ status: 'failed', error: 'approval rejected: value too high' });
    expect(llm.requests.find((r) => r.purpose === 'replan')?.prompt).toContain('approval rejected: value too high');
    expect(types(done)).toContain('approval.rejected');
  });

  it('fails the task with an audit event when the model names a tool that does not exist', async () => {
    const { runner } = setup(() => '```json\n{"steps":[{"tool":"drop_table","input":{}}]}\n```');
    await runner.create('bad plan', 'task-bad');
    const task = await runner.run('task-bad');
    expect(task.status).toBe('failed');
    expect(task.failureReason).toContain('unknown tool "drop_table"');
    expect(task.events.at(-1)).toMatchObject({ type: 'task.failed' });
  });

  it('stops after maxPlanRounds when the model keeps adding steps', async () => {
    const { runner } = setup(() => ({ steps: [{ tool: 'read_value', input: { key: 'x' } }] }), { maxPlanRounds: 3 });
    await runner.create('never done', 'task-rounds');
    const task = await runner.run('task-rounds');
    expect(task.status).toBe('failed');
    expect(task.failureReason).toBe('planning limit reached (3 rounds)');
    expect(task.steps).toHaveLength(3);
  });
});
