export {
  ApprovalGate,
  type ApprovalGateOptions,
  type ExecuteOptions,
} from './gate.js';

export {
  ApprovalGateError,
  ApprovalRequiredError,
  ExecutionInProgressError,
  IdempotencyConflictError,
  PayloadHashMismatchError,
  ProposalExpiredError,
  ProposalNotFoundError,
  RejectionReasonRequiredError,
  SelfApprovalNotAllowedError,
  TaskVersionConflictError,
  UnauthorizedApproverError,
  UnauthorizedScopeError,
} from './errors.js';

export {
  canonicalSerialize,
  computeFieldDiffs,
  computePayloadHash,
  verifyExpectedState,
} from './hash.js';

export { InMemoryApprovalStore } from './stores/in-memory.js';
export { JsonFileApprovalStore } from './stores/json-file.js';

export {
  PostgresApprovalStore,
  type PgQueryable,
  type PgQueryResult,
} from './stores/postgres.js';

export type {
  ApprovalStore,
  ClaimExecutionParams,
  ClaimExecutionResult,
  CompleteExecutionParams,
  CreateProposalResult,
  FailExecutionParams,
  NewAuditEvent,
  TransitionProposalParams,
  TransitionProposalResult,
} from './stores/types.js';

export {
  ScopedMcpToolRegistry,
  createApprovalMcpGuard,
  type McpAuditEntry,
  type McpAuditEventType,
  type McpToolDefinition,
  type McpToolDescriptor,
  type McpToolInvocationResult,
  type ProposalStatusSnapshot,
  type ReadToolDefinition,
  type ScopedMcpGuardOptions,
  type ScopedTokenPrincipal,
  type TokenResolver,
  type WriteToolDefinition,
  type WriteToolProposalDraft,
} from './mcp/scoped-guard.js';

export type {
  ActionExecutor,
  ActionProposal,
  Actor,
  ActorType,
  ApprovalDecision,
  AuditEvent,
  AuditEventType,
  AuthorizerFn,
  ExecutionReceipt,
  FieldDiff,
  ProposalStatus,
  ProposeActionInput,
  ReadBackResult,
  ReadBackVerificationOutput,
  ReadBackVerifier,
  VerificationStatus,
} from './types.js';

export {
  DEFAULT_RETRY_POLICY,
  TaskRunner,
  type RetryPolicy,
  type TaskRunnerOptions,
} from './harness/runner.js';
export {
  DEFAULT_CONTEXT_BUDGET,
  createLlmSummarizer,
  type ContextBudget,
} from './harness/context.js';
export { InMemoryTaskStore, JsonFileTaskStore, PostgresTaskStore } from './harness/task-stores.js';
export { ScriptedLlmClient, type ScriptedReply } from './harness/scripted-llm.js';
export type {
  HarnessTool,
  LlmClient,
  LlmPurpose,
  LlmRequest,
  PlannedStep,
  ReadTool,
  Step,
  StepStatus,
  StepWrite,
  Summarizer,
  TaskState,
  TaskStatus,
  TaskStore,
  TimelineEvent,
  TimelineEventType,
  WriteIntent,
  WriteTool,
} from './harness/types.js';
