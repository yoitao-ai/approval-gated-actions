export type ProposalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executing'
  | 'executed'
  | 'failed';

export type ActorType = 'agent' | 'human' | 'service';

export interface Actor {
  readonly id: string;
  readonly type: ActorType;
  readonly name?: string;
  readonly roles?: readonly string[];
}

export interface FieldDiff {
  readonly path: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ApprovalDecision {
  readonly status: 'approved' | 'rejected';
  readonly decidedBy: string;
  readonly decidedByActor?: Actor;
  readonly decidedAt: string;
  readonly reason?: string;
  readonly note?: string;
}

export type VerificationStatus = 'verified' | 'mismatch' | 'skipped';

export interface ReadBackResult {
  readonly status: VerificationStatus;
  readonly mismatches?: readonly FieldDiff[];
  readonly observed?: Record<string, unknown>;
  readonly checkedAt?: string;
}

export type AuditEventType =
  | 'proposal.created'
  | 'proposal.approved'
  | 'proposal.rejected'
  | 'proposal.expired'
  | 'execution.started'
  | 'execution.succeeded'
  | 'execution.failed'
  | 'verification.verified'
  | 'verification.mismatch'
  | 'verification.skipped';

export interface AuditEvent {
  readonly id: string;
  readonly sequence: number;
  readonly proposalId: string;
  readonly eventType: AuditEventType;
  readonly actorId: string;
  readonly timestamp: string;
  readonly payloadHash?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ExecutionReceipt<TOutput = unknown> {
  readonly proposalId: string;
  readonly idempotencyKey: string;
  readonly actionType: string;
  readonly targetResource: string;
  readonly payloadHash: string;
  readonly approvedBy: string;
  readonly executedAt: string;
  readonly output?: TOutput;
  readonly verification: ReadBackResult;
  readonly auditTrail: readonly AuditEvent[];
}

export interface ActionProposal<TPayload = Record<string, unknown>> {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly actionType: string;
  readonly targetResource: string;
  readonly summary: string;
  readonly payload: TPayload;
  readonly payloadHash: string;
  readonly beforeState?: Record<string, unknown>;
  readonly afterState?: Record<string, unknown>;
  readonly diff: readonly FieldDiff[];
  readonly submittedBy: string;
  readonly submittedByActor?: Actor;
  readonly status: ProposalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly decision?: ApprovalDecision;
  readonly executedAt?: string;
  readonly failureReason?: string;
  readonly receipt?: ExecutionReceipt;
}

export interface ProposeActionInput<TPayload = Record<string, unknown>> {
  readonly idempotencyKey: string;
  readonly actionType: string;
  readonly targetResource: string;
  readonly summary: string;
  readonly payload: TPayload;
  readonly beforeState?: Record<string, unknown>;
  readonly afterState?: Record<string, unknown>;
  readonly submittedBy: Actor | string;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
}

export type AuthorizerFn = (
  actor: Actor,
  proposal: ActionProposal,
) => boolean | Promise<boolean>;

export type ActionExecutor<TPayload = Record<string, unknown>, TOutput = unknown> = (
  proposal: ActionProposal<TPayload>,
) => Promise<TOutput> | TOutput;

/**
 * Verifiers may return either:
 * 1. A complete ReadBackResult (for custom comparison logic), or
 * 2. Observed target state (`{ observed, expected? }`), which ApprovalGate compares
 *    against `expected ?? proposal.afterState` to compute field-level mismatches.
 */
export type ReadBackVerificationOutput =
  | ReadBackResult
  | {
      readonly observed: Record<string, unknown>;
      readonly expected?: Record<string, unknown>;
    };

export type ReadBackVerifier<TPayload = Record<string, unknown>, TOutput = unknown> = (
  proposal: ActionProposal<TPayload>,
  executionOutput: TOutput,
) => Promise<ReadBackVerificationOutput> | ReadBackVerificationOutput;
