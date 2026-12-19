import {
  ApprovalGate,
  InMemoryApprovalStore,
  InMemoryTaskStore,
  ScriptedLlmClient,
  TaskRunner,
  type ApprovalStore,
  type ReadTool,
  type WriteTool,
  type LlmRequest,
  type ScriptedReply,
  type TaskRunnerOptions,
  type TaskState,
  type TaskStore,
} from '../../src/index.js';

export const reviewer = { id: 'reviewer-1', type: 'human' as const };

/** In-memory key/value target. `applyCalls` counts every side-effect attempt. */
export function makeTarget(failures: Record<string, string[]> = {}) {
  const values: Record<string, number> = {};
  const applyCalls: string[] = [];
  const readTool: ReadTool = {
    kind: 'read',
    name: 'read_value',
    description: 'Read one key',
    run: (input) => ({ key: input.key, value: values[String(input.key)] ?? null }),
  };
  const writeTool: WriteTool = {
    kind: 'write',
    name: 'set_value',
    description: 'Set one key',
    propose: (input) => ({
      actionType: 'kv.set',
      targetResource: `kv:${String(input.key)}`,
      summary: `Set ${String(input.key)} to ${String(input.value)}`,
      payload: { key: input.key, value: input.value },
      afterState: { [String(input.key)]: input.value },
    }),
    apply: (payload) => {
      const key = String(payload.key);
      applyCalls.push(key);
      const error = failures[key]?.shift();
      if (error) throw new Error(error);
      values[key] = Number(payload.value);
      return { key, value: values[key] };
    },
    readBack: (payload) => ({ observed: { [String(payload.key)]: values[String(payload.key)] } }),
  };
  const target = { values, applyCalls, readTool, writeTool, tools: [readTool, writeTool] };
  return target;
}

export function setup(
  handler: (request: LlmRequest, index: number) => ScriptedReply,
  options: Partial<TaskRunnerOptions> & { failures?: Record<string, string[]>; approvalStore?: ApprovalStore; taskStore?: TaskStore } = {},
) {
  const target = makeTarget(options.failures);
  const gate = options.gate ?? new ApprovalGate({ store: options.approvalStore ?? new InMemoryApprovalStore() });
  const store = options.taskStore ?? new InMemoryTaskStore();
  const llm = new ScriptedLlmClient(handler);
  const delays: number[] = [];
  const runnerOptions: TaskRunnerOptions = {
    tools: target.tools,
    sleep: async (ms) => { delays.push(ms); },
    retry: { maxAttempts: 3, initialDelayMs: 100, multiplier: 2, maxDelayMs: 1_000 },
    ...options,
    gate,
    store,
    llm,
  };
  const runner = new TaskRunner(runnerOptions);
  return { target, gate, store, llm, runner, delays, runnerOptions };
}

/** Approves whatever the task waits on and runs again, until it stops waiting. */
export async function runApprovingAll(runner: TaskRunner, gate: ApprovalGate, taskId: string): Promise<TaskState> {
  let task = await runner.run(taskId);
  while (task.status === 'awaiting_approval') {
    await approveWaiting(gate, task);
    task = await runner.run(taskId);
  }
  return task;
}

export async function approveWaiting(gate: ApprovalGate, task: TaskState): Promise<void> {
  for (const event of task.events) {
    if (event.type !== 'approval.requested') continue;
    const proposalId = String(event.detail?.proposalId);
    if ((await gate.getProposal(proposalId))?.status === 'pending') await gate.approve(proposalId, reviewer);
  }
}

export const types = (task: TaskState) => task.events.map((event) => event.type);
