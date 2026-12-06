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
