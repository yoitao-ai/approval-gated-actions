import type {
  ActionProposal,
  ApprovalDecision,
  AuditEvent,
  ExecutionReceipt,
  ProposalStatus,
  ReadBackResult,
} from '../types.js';

export type NewAuditEvent = Omit<AuditEvent, 'sequence'>;

export type CreateProposalResult =
  | { readonly created: true; readonly proposal: ActionProposal }
  | { readonly created: false; readonly proposal: ActionProposal };

export interface TransitionProposalParams {
  readonly proposalId: string;
  readonly expectedStatus: ProposalStatus | readonly ProposalStatus[];
  readonly nextStatus: 'approved' | 'rejected' | 'expired';
  readonly updatedAt: string;
  readonly decision?: ApprovalDecision;
  readonly event: NewAuditEvent;
}

export type TransitionProposalResult =
  | { readonly transitioned: true; readonly proposal: ActionProposal }
  | { readonly transitioned: false; readonly reason: 'not_found' }
  | {
      readonly transitioned: false;
      readonly reason: 'status_mismatch';
      readonly proposal: ActionProposal;
    };

export interface ClaimExecutionParams {
  readonly proposalId: string;
  readonly actorId: string;
  readonly now: string;
  readonly startedEventId: string;
  readonly expiredEventId: string;
}

export type ClaimExecutionResult =
  | { readonly outcome: 'claimed'; readonly proposal: ActionProposal }
  | { readonly outcome: 'already_executed'; readonly receipt: ExecutionReceipt }
  | { readonly outcome: 'in_progress'; readonly proposal: ActionProposal }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'invalid_status'; readonly proposal: ActionProposal }
  | { readonly outcome: 'expired'; readonly proposal: ActionProposal }
  | {
      readonly outcome: 'hash_mismatch';
      readonly proposal: ActionProposal;
      readonly expectedHash: string;
      readonly actualHash: string;
    };

export interface CompleteExecutionParams {
  readonly proposalId: string;
  readonly executedAt: string;
  readonly output?: unknown;
  readonly verification: ReadBackResult;
  readonly events: readonly NewAuditEvent[];
}

export interface FailExecutionParams {
  readonly proposalId: string;
  readonly failedAt: string;
  readonly failureReason: string;
  readonly event: NewAuditEvent;
}

export interface ApprovalStore {
  createProposal(
    proposal: ActionProposal,
    initialEvent: NewAuditEvent,
  ): Promise<CreateProposalResult>;

  getProposal(proposalId: string): Promise<ActionProposal | null>;

  getProposalByIdempotencyKey(idempotencyKey: string): Promise<ActionProposal | null>;

  transitionProposalStatus(
    params: TransitionProposalParams,
  ): Promise<TransitionProposalResult>;

  claimExecution(params: ClaimExecutionParams): Promise<ClaimExecutionResult>;

  completeExecution(params: CompleteExecutionParams): Promise<ExecutionReceipt>;

  failExecution(params: FailExecutionParams): Promise<ActionProposal>;

  getAuditTrail(proposalId: string): Promise<readonly AuditEvent[]>;
}
