import type { ReadBackVerificationOutput, VerificationStatus } from '../types.js';

/** What the harness is asking the model for. A real client can route on this or ignore it. */
export type LlmPurpose = 'plan' | 'continue' | 'replan' | 'summarize';

export interface LlmRequest {
  readonly purpose: LlmPurpose;
  readonly system: string;
  readonly prompt: string;
}

/** The only model dependency. Wrap any provider SDK behind this in the application layer. */
export interface LlmClient {
  complete(request: LlmRequest): Promise<string>;
}

export interface Summarizer {
  summarize(input: { readonly previousSummary?: string; readonly steps: readonly Step[] }): Promise<string>;
}

export interface ReadTool {
  readonly kind: 'read';
  readonly name: string;
  readonly description: string;
  run(input: Record<string, unknown>): Promise<unknown> | unknown;
}

/** Shape of the ApprovalGate proposal a write tool wants to make for a given step input. */
export interface WriteIntent {
  readonly actionType: string;
  readonly targetResource: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
  readonly beforeState?: Record<string, unknown>;
  readonly afterState?: Record<string, unknown>;
}

export interface WriteTool {
  readonly kind: 'write';
  readonly name: string;
  readonly description: string;
  propose(input: Record<string, unknown>): WriteIntent;
  /** Performs the side effect. Only called through ApprovalGate.execute after approval. */
  apply(payload: Record<string, unknown>): Promise<unknown> | unknown;
  readBack?(
    payload: Record<string, unknown>,
    output: unknown,
  ): Promise<ReadBackVerificationOutput> | ReadBackVerificationOutput;
}

export type HarnessTool = ReadTool | WriteTool;

export interface PlannedStep {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly description: string;
}

export type StepStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'superseded';

export interface StepWrite {
  readonly proposalId: string;
  readonly payloadHash: string;
  readonly approvedBy: string;
  readonly verification: VerificationStatus;
}

export interface Step extends PlannedStep {
  readonly id: string;
  status: StepStatus;
  attempts: number;
  observation?: unknown;
  error?: string;
  write?: StepWrite;
}

export type TaskStatus = 'running' | 'awaiting_approval' | 'completed' | 'failed';

export type TimelineEventType =
  | 'task.created'
  | 'task.resumed'
  | 'plan.created'
  | 'step.started'
  | 'step.retry'
  | 'approval.requested'
  | 'approval.approved'
  | 'approval.rejected'
  | 'readback.checked'
  | 'step.succeeded'
  | 'step.failed'
  | 'replan.created'
  | 'context.compacted'
  | 'task.completed'
  | 'task.failed';

/** Append-only. Compaction never touches this list; it only shortens what the model sees. */
export interface TimelineEvent {
  readonly seq: number;
  readonly at: string;
  readonly type: TimelineEventType;
  readonly stepId?: string;
  readonly detail?: Record<string, unknown>;
}

export interface TaskState {
  readonly id: string;
  readonly goal: string;
  status: TaskStatus;
  /** Incremented on every save; stores reject a save that skips or repeats a version. */
  version: number;
  readonly createdAt: string;
  updatedAt: string;
  steps: Step[];
  nextStepNumber: number;
  planRounds: number;
  replans: number;
  context: { summary?: string; compactedStepIds: string[] };
  failureReason?: string;
  events: TimelineEvent[];
}

export interface TaskStore {
  load(taskId: string): Promise<TaskState | null>;
  /** Persists `state` only if the stored version is `state.version - 1`. */
  save(state: TaskState): Promise<void>;
}
