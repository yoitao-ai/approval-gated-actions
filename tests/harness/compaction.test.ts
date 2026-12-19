import { describe, expect, it } from 'vitest';
import { runApprovingAll, setup } from './helpers.js';

describe('context compaction', () => {
  it('summarizes older steps but keeps every write hash, every failure reason and the last N steps verbatim', async () => {
    const summarized: string[][] = [];
    const { runner, gate, llm } = setup(
      (request) => {
        if (request.purpose === 'plan') {
          return { steps: [
            { tool: 'set_value', input: { key: 'a', value: 1 } },
            { tool: 'read_value', input: { key: 'a', note: 'x'.repeat(200) } },
            { tool: 'set_value', input: { key: 'bad', value: 2 } },
            { tool: 'read_value', input: { key: 'c' } },
          ] };
        }
        if (request.purpose === 'replan') {
          return { steps: [
            { tool: 'set_value', input: { key: 'b', value: 3 } },
            { tool: 'read_value', input: { key: 'b' } },
            { tool: 'read_value', input: { key: 'a' } },
          ] };
        }
        return { steps: [] };
      },
      {
        failures: { bad: ['disk quota exceeded', 'disk quota exceeded', 'disk quota exceeded'] },
        context: { maxChars: 300, keepRecent: 2 },
        // A deliberately lossy summarizer: facts must survive without its help.
        summarizer: { summarize: async ({ steps }) => { summarized.push(steps.map((s) => s.id)); return `${steps.length} earlier steps done`; } },
      },
    );
    await runner.create('compaction', 'task-compact');
    const task = await runApprovingAll(runner, gate, 'task-compact');
    expect(task.status).toBe('completed');

    const compactions = task.events.filter((e) => e.type === 'context.compacted');
    expect(compactions.length).toBeGreaterThan(0);
    // The write (step-1) and the failure (step-3) were both folded into the summary.
    expect(task.context.compactedStepIds).toEqual(expect.arrayContaining(['step-1', 'step-2', 'step-3']));
    expect(summarized.flat()).toEqual(expect.arrayContaining(['step-1', 'step-3']));
    for (const event of compactions) {
      expect(Number(event.detail?.afterChars)).toBeLessThan(Number(event.detail?.beforeChars));
    }

    const last = llm.requests.at(-1)!;
    expect(last.purpose).toBe('continue');
    // Raw text of the compacted read is gone from the prompt...
    expect(last.prompt).not.toContain('x'.repeat(200));
    expect(last.prompt).toContain('Summary of earlier steps: ');
    expect(last.prompt).toMatch(/\d+ earlier steps done/);
    // ...but every executed write (with its approved payload hash) and the failure reason remain.
    const writes = task.steps.filter((s) => s.write);
    expect(writes.map((s) => s.id)).toEqual(['step-1', 'step-5']);
    for (const step of writes) {
      expect(last.prompt).toContain(`${step.id} set_value proposal=${step.write!.proposalId} payloadHash=${step.write!.payloadHash} approvedBy=reviewer-1 readBack=verified`);
    }
    expect(last.prompt).toContain('step-3 set_value: disk quota exceeded');
    // The last two finished steps stay verbatim.
    const finished = task.steps.filter((s) => s.status === 'succeeded' || s.status === 'failed');
    for (const step of finished.slice(-2)) expect(last.prompt).toContain(`- ${step.id} ${step.tool} ${JSON.stringify(step.input)}`);
    expect(task.context.compactedStepIds).not.toContain(finished.at(-1)!.id);
    // The timeline (audit) is never compacted.
    expect(task.events.filter((e) => e.type === 'step.succeeded' || e.type === 'step.failed')).toHaveLength(finished.length);
  });

  it('does not summarize while the history is within budget', async () => {
    const { runner, gate, llm } = setup(
      (request) => (request.purpose === 'plan' ? { steps: [{ tool: 'read_value', input: { key: 'a' } }] } : { steps: [] }),
      { context: { maxChars: 10_000, keepRecent: 1 } },
    );
    await runner.create('small', 'task-small');
    const task = await runApprovingAll(runner, gate, 'task-small');
    expect(task.events.some((e) => e.type === 'context.compacted')).toBe(false);
    expect(llm.requests.some((r) => r.purpose === 'summarize')).toBe(false);
  });

  it('uses the injected model for summaries by default and chains the previous summary', async () => {
    const { runner, gate, llm } = setup(
      (request) => {
        if (request.purpose === 'summarize') return `S${llm.requests.filter((r) => r.purpose === 'summarize').length}`;
        if (request.purpose === 'plan') return { steps: [1, 2, 3].map((n) => ({ tool: 'read_value', input: { key: `k${n}`, pad: 'p'.repeat(80) } })) };
        const rounds = llm.requests.filter((r) => r.purpose === 'continue').length;
        return rounds < 3 ? { steps: [{ tool: 'read_value', input: { key: `more${rounds}`, pad: 'p'.repeat(80) } }] } : { steps: [] };
      },
      { context: { maxChars: 200, keepRecent: 1 } },
    );
    await runner.create('chain', 'task-chain');
    const task = await runApprovingAll(runner, gate, 'task-chain');
    const summaries = llm.requests.filter((r) => r.purpose === 'summarize');
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(summaries[1]!.prompt).toContain('Previous summary: S1');
    expect(task.context.summary).toBe(`S${summaries.length}`);
  });
});
