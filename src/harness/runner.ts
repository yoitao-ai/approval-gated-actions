import { randomUUID } from 'node:crypto';
import type { ApprovalGate } from '../gate.js';
import type { Actor } from '../types.js';
import {
  DEFAULT_CONTEXT_BUDGET,
  compactIfNeeded,
  createLlmSummarizer,
  parsePlan,
  renderContext,
  renderStep,
  type ContextBudget,
} from './context.js';
import type {
  HarnessTool,
  LlmClient,
  LlmPurpose,
  PlannedStep,
  ReadTool,
  Step,
  Summarizer,
  TaskState,
  TaskStore,
  TimelineEventType,
  WriteTool,
} from './types.js';

export interface RetryPolicy {
  /** Total attempts per step, including the first one. */
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly multiplier: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 200,
  multiplier: 2,
  maxDelayMs: 5_000,
};

export interface TaskRunnerOptions {
  readonly gate: ApprovalGate;
  readonly store: TaskStore;
  readonly llm: LlmClient;
  readonly tools: readonly HarnessTool[];
  /** Defaults to asking `llm` with purpose "summarize". */
  readonly summarizer?: Summarizer;
  readonly retry?: Partial<RetryPolicy>;
  /** Replans allowed per task after a step exhausts its retries. Default 2. */
  readonly maxReplans?: number;
  /** Initial plan plus "continue" rounds. Default 5. */
  readonly maxPlanRounds?: number;
  readonly context?: Partial<ContextBudget>;
  readonly agent?: Actor;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

type StepOutcome = 'succeeded' | 'paused' | { readonly failed: string } | { readonly fatal: string };

const SYSTEM_PROMPT = [
  'You plan steps for an agent. Use only the listed tools.',
  'Write tools run only after a human approves the exact payload.',
  'Reply with JSON only: {"steps":[{"tool":"name","input":{},"description":"why"}]}.',
  'Reply {"steps":[]} when the goal is done.',
].join(' ');

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Plan -> execute one step -> observe -> next, with every write routed through ApprovalGate.
 * State is saved after each transition so `run(taskId)` can pick up after a crash or an
 * approval pause. ponytail: one step at a time, one runner per task; no parallel steps.
 */
export class TaskRunner {
  private readonly gate: ApprovalGate;
  private readonly store: TaskStore;
  private readonly llm: LlmClient;
  private readonly tools: ReadonlyMap<string, HarnessTool>;
  private readonly summarizer: Summarizer;
  private readonly retry: RetryPolicy;
  private readonly maxReplans: number;
  private readonly maxPlanRounds: number;
  private readonly budget: ContextBudget;
  private readonly agent: Actor;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: TaskRunnerOptions) {
    this.gate = options.gate;
    this.store = options.store;
    this.llm = options.llm;
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]));
    this.summarizer = options.summarizer ?? createLlmSummarizer(options.llm);
    this.retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.maxReplans = options.maxReplans ?? 2;
    this.maxPlanRounds = options.maxPlanRounds ?? 5;
    this.budget = { ...DEFAULT_CONTEXT_BUDGET, ...options.context };
    this.agent = options.agent ?? { id: 'agent:harness', type: 'agent' };
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async create(goal: string, taskId = `task-${randomUUID()}`): Promise<TaskState> {
    const at = this.now().toISOString();
    const state: TaskState = {
      id: taskId,
      goal,
      status: 'running',
      version: 0,
      createdAt: at,
      updatedAt: at,
      steps: [],
      nextStepNumber: 1,
      planRounds: 0,
      replans: 0,
      context: { compactedStepIds: [] },
      events: [],
    };
    this.record(state, 'task.created', undefined, { goal });
    await this.persist(state);
    return state;
  }

  /** Runs until the task completes, fails, or waits for approval. Safe to call again after a crash. */
  async run(taskId: string): Promise<TaskState> {
    const state = await this.store.load(taskId);
    if (!state) throw new Error(`Task "${taskId}" not found.`);
    if (state.status === 'completed' || state.status === 'failed') return state;
    if (state.steps.length > 0) {
      this.record(state, 'task.resumed', this.currentStep(state)?.id, { previousStatus: state.status });
    }
    state.status = 'running';
    await this.persist(state);

    for (;;) {
      const step = this.currentStep(state);
      if (!step) {
        if (state.planRounds >= this.maxPlanRounds) {
          return this.fail(state, `planning limit reached (${this.maxPlanRounds} rounds)`);
        }
        const purpose = state.planRounds === 0 ? 'plan' : 'continue';
        const instruction =
          purpose === 'plan'
            ? 'Write the plan.'
            : 'Every planned step has finished. Add steps only if the goal still needs work.';
        let planned: PlannedStep[];
        try {
          planned = await this.askModel(state, purpose, instruction);
        } catch (error) {
          return this.fail(state, `model ${purpose} failed: ${message(error)}`);
        }
        state.planRounds += 1;
        if (planned.length === 0) {
          state.status = 'completed';
          this.record(state, 'task.completed', undefined, { steps: state.steps.length });
          await this.persist(state);
          return state;
        }
        const stepIds = this.appendSteps(state, planned);
        this.record(state, 'plan.created', undefined, { purpose, round: state.planRounds, stepIds, steps: planned });
        await this.persist(state);
        continue;
      }

      const outcome = await this.executeStep(state, step);
      if (outcome === 'succeeded') continue;
      if (outcome === 'paused') {
        state.status = 'awaiting_approval';
        await this.persist(state);
        return state;
      }
      if ('fatal' in outcome) return this.fail(state, outcome.fatal);

      if (state.replans >= this.maxReplans) {
        return this.fail(state, `${step.id} failed and the replan limit (${this.maxReplans}) is used up: ${outcome.failed}`);
      }
      const superseded = state.steps.filter((candidate) => candidate.status === 'pending');
      let planned: PlannedStep[];
      try {
        planned = await this.askModel(
          state,
          'replan',
          [
            `Step ${step.id} (${step.tool}) failed after ${step.attempts} attempt(s): ${outcome.failed}`,
            'Plan replacement steps for the remaining work. These pending steps will be dropped:',
            ...(superseded.length ? superseded.map(renderStep) : ['- none']),
          ].join('\n'),
        );
      } catch (error) {
        return this.fail(state, `model replan failed: ${message(error)}`);
      }
      state.replans += 1;
      for (const old of superseded) old.status = 'superseded';
      const stepIds = this.appendSteps(state, planned);
      this.record(state, 'replan.created', step.id, {
        round: state.replans,
        reason: outcome.failed,
        supersededStepIds: superseded.map((old) => old.id),
        stepIds,
        steps: planned,
      });
      await this.persist(state);
    }
  }

  private currentStep(state: TaskState): Step | undefined {
    return state.steps.find((step) => ['running', 'awaiting_approval', 'pending'].includes(step.status));
  }

  private appendSteps(state: TaskState, planned: readonly PlannedStep[]): string[] {
    return planned.map((plannedStep) => {
      const id = `step-${state.nextStepNumber++}`;
      state.steps.push({ id, ...plannedStep, status: 'pending', attempts: 0 });
      return id;
    });
  }

  private async askModel(state: TaskState, purpose: LlmPurpose, instruction: string): Promise<PlannedStep[]> {
    const compacted = await compactIfNeeded(state, this.budget, this.summarizer);
    if (compacted) {
      this.record(state, 'context.compacted', undefined, { ...compacted, summary: state.context.summary });
      await this.persist(state);
    }
    const prompt = `${renderContext(state, [...this.tools.values()])}\n\n${instruction}`;
    const reply = await this.llm.complete({ purpose, system: SYSTEM_PROMPT, prompt });
    return parsePlan(reply, [...this.tools.values()]);
  }

  private async executeStep(state: TaskState, step: Step): Promise<StepOutcome> {
    const tool = this.tools.get(step.tool);
    if (!tool) return { fatal: `${step.id} uses tool "${step.tool}", which this runner does not have` };
    return tool.kind === 'read' ? this.runRead(state, step, tool) : this.runWrite(state, step, tool);
  }

  private async runRead(state: TaskState, step: Step, tool: ReadTool): Promise<StepOutcome> {
    step.status = 'running';
    this.record(state, 'step.started', step.id, { tool: tool.name, kind: 'read' });
    await this.persist(state);
    try {
      step.observation = await this.withRetry(state, step, () => tool.run(step.input));
    } catch (error) {
      return this.failStep(state, step, message(error));
    }
    step.status = 'succeeded';
    this.record(state, 'step.succeeded', step.id, { observation: step.observation, attempts: step.attempts });
    await this.persist(state);
    return 'succeeded';
  }

  private async runWrite(state: TaskState, step: Step, tool: WriteTool): Promise<StepOutcome> {
    let proposal;
    try {
      // Idempotency key is stable per step, so a resumed run gets the same proposal back.
      proposal = await this.gate.propose({
        ...tool.propose(step.input),
        idempotencyKey: `${state.id}:${step.id}`,
        submittedBy: this.agent,
      });
    } catch (error) {
      return this.failStep(state, step, message(error));
    }
    const wasWaiting = step.status === 'awaiting_approval';

    switch (proposal.status) {
      case 'pending':
        if (!wasWaiting) {
          step.status = 'awaiting_approval';
          this.record(state, 'approval.requested', step.id, {
            proposalId: proposal.id,
            summary: proposal.summary,
            payloadHash: proposal.payloadHash,
            diff: proposal.diff,
          });
        }
        return 'paused';
      case 'rejected':
        this.record(state, 'approval.rejected', step.id, {
          proposalId: proposal.id,
          by: proposal.decision?.decidedBy,
          reason: proposal.decision?.reason,
        });
        return this.failStep(state, step, `approval rejected: ${proposal.decision?.reason ?? 'no reason'}`);
      case 'expired':
        return this.failStep(state, step, `proposal ${proposal.id} expired before execution`);
      case 'failed':
        return this.failStep(state, step, proposal.failureReason ?? `proposal ${proposal.id} failed`);
      case 'executing': {
        const reason = `write outcome unknown: proposal ${proposal.id} is still "executing" from an earlier run; reconcile the target before resuming`;
        await this.failStep(state, step, reason);
        return { fatal: reason };
      }
      case 'approved':
      case 'executed':
        break;
    }

    if (wasWaiting) {
      this.record(state, 'approval.approved', step.id, {
        proposalId: proposal.id,
        by: proposal.decision?.decidedBy,
        note: proposal.decision?.note,
      });
    }
    const replayed = proposal.status === 'executed';
    step.status = 'running';
    this.record(state, 'step.started', step.id, { tool: tool.name, kind: 'write', proposalId: proposal.id, replayed });
    await this.persist(state);

    let receipt;
    try {
      receipt = await this.gate.execute(
        proposal.id,
        (approved) => this.withRetry(state, step, () => tool.apply(approved.payload)),
        tool.readBack ? (approved, output) => tool.readBack!(approved.payload, output) : undefined,
        { executorActorId: this.agent.id },
      );
    } catch (error) {
      return this.failStep(state, step, message(error));
    }

    const { verification } = receipt;
    step.write = {
      proposalId: receipt.proposalId,
      payloadHash: receipt.payloadHash,
      approvedBy: receipt.approvedBy,
      verification: verification.status,
    };
    this.record(state, 'readback.checked', step.id, {
      proposalId: receipt.proposalId,
      status: verification.status,
      ...(verification.mismatches ? { mismatches: verification.mismatches } : {}),
    });
    if (verification.status === 'mismatch') {
      // The write happened, so retrying it is unsafe; hand the mismatch to the replanner instead.
      return this.failStep(state, step, `read-back mismatch: ${JSON.stringify(verification.mismatches)}`);
    }
    step.observation = receipt.output;
    step.status = 'succeeded';
    this.record(state, 'step.succeeded', step.id, {
      proposalId: receipt.proposalId,
      payloadHash: receipt.payloadHash,
      replayed,
      // A replayed step did not call the tool in this run, so it has no attempt count to report.
      ...(replayed ? {} : { attempts: step.attempts }),
    });
    await this.persist(state);
    return 'succeeded';
  }

  private async withRetry<T>(state: TaskState, step: Step, fn: () => Promise<T> | T): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      step.attempts = attempt;
      try {
        return await fn();
      } catch (error) {
        if (attempt >= this.retry.maxAttempts) throw error;
        const delayMs = Math.min(
          this.retry.initialDelayMs * this.retry.multiplier ** (attempt - 1),
          this.retry.maxDelayMs,
        );
        this.record(state, 'step.retry', step.id, { attempt, error: message(error), delayMs });
        await this.persist(state);
        await this.sleep(delayMs);
      }
    }
  }

  private async failStep(state: TaskState, step: Step, reason: string): Promise<StepOutcome> {
    step.status = 'failed';
    step.error = reason;
    this.record(state, 'step.failed', step.id, { reason, attempts: step.attempts });
    await this.persist(state);
    return { failed: reason };
  }

  private async fail(state: TaskState, reason: string): Promise<TaskState> {
    state.status = 'failed';
    state.failureReason = reason;
    this.record(state, 'task.failed', undefined, { reason });
    await this.persist(state);
    return state;
  }

  private record(state: TaskState, type: TimelineEventType, stepId?: string, detail?: Record<string, unknown>): void {
    state.events.push({
      seq: state.events.length + 1,
      at: this.now().toISOString(),
      type,
      ...(stepId !== undefined ? { stepId } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  private async persist(state: TaskState): Promise<void> {
    state.version += 1;
    state.updatedAt = this.now().toISOString();
    await this.store.save(state);
  }
}
