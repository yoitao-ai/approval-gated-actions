import { computePayloadHash, deepClone, deepFreeze } from '../hash.js';
import type { ActionProposal, AuditEvent, ExecutionReceipt, ProposalStatus } from '../types.js';
import type {
  ApprovalStore,
  ClaimExecutionParams,
  ClaimExecutionResult,
  CompleteExecutionParams,
  CreateProposalResult,
  FailExecutionParams,
  NewAuditEvent,
  TransitionProposalParams,
  TransitionProposalResult,
} from './types.js';

function isExpired(expiresAt: string | undefined, now: string): boolean {
  if (!expiresAt) {
    return false;
  }
  return Date.parse(now) >= Date.parse(expiresAt);
}

/**
 * Zero-dependency, concurrency-safe in-memory ApprovalStore suitable for local execution
 * and unit testing. All returned records and audit trails are deep-cloned and frozen so
 * external mutation cannot corrupt store state.
 */
export class InMemoryApprovalStore implements ApprovalStore {
  protected readonly proposalsById = new Map<string, ActionProposal>();
  protected readonly idByIdempotencyKey = new Map<string, string>();
  protected readonly auditByProposalId = new Map<string, AuditEvent[]>();

  async createProposal(
    proposal: ActionProposal,
    initialEvent: NewAuditEvent,
  ): Promise<CreateProposalResult> {
    const existingId = this.idByIdempotencyKey.get(proposal.idempotencyKey);
    if (existingId !== undefined) {
      const existing = this.proposalsById.get(existingId);
      if (existing) {
        return { created: false, proposal: deepFreeze(deepClone(existing)) };
      }
    }

    const storedProposal = deepFreeze(deepClone(proposal));
    this.proposalsById.set(storedProposal.id, storedProposal);
    this.idByIdempotencyKey.set(storedProposal.idempotencyKey, storedProposal.id);

    const firstEvent: AuditEvent = deepFreeze(
      deepClone({
        ...initialEvent,
        sequence: 1,
      }),
    );
    this.auditByProposalId.set(storedProposal.id, [firstEvent]);

    return { created: true, proposal: deepFreeze(deepClone(storedProposal)) };
  }

  async getProposal(proposalId: string): Promise<ActionProposal | null> {
    const proposal = this.proposalsById.get(proposalId);
    return proposal ? deepFreeze(deepClone(proposal)) : null;
  }

  async getProposalByIdempotencyKey(idempotencyKey: string): Promise<ActionProposal | null> {
    const proposalId = this.idByIdempotencyKey.get(idempotencyKey);
    if (!proposalId) {
      return null;
    }
    return this.getProposal(proposalId);
  }

  async transitionProposalStatus(
    params: TransitionProposalParams,
  ): Promise<TransitionProposalResult> {
    const existing = this.proposalsById.get(params.proposalId);
    if (!existing) {
      return { transitioned: false, reason: 'not_found' };
    }

    const allowed: readonly ProposalStatus[] = Array.isArray(params.expectedStatus)
      ? params.expectedStatus
      : [params.expectedStatus];

    if (!allowed.includes(existing.status)) {
      return {
        transitioned: false,
        reason: 'status_mismatch',
        proposal: deepFreeze(deepClone(existing)),
      };
    }

    const updated: ActionProposal = deepFreeze(
      deepClone({
        ...existing,
        status: params.nextStatus,
        updatedAt: params.updatedAt,
        decision: params.decision ?? existing.decision,
      }),
    );

    this.proposalsById.set(existing.id, updated);
    this.appendEventInternal(params.event);

    return {
      transitioned: true,
      proposal: deepFreeze(deepClone(updated)),
    };
  }

  async claimExecution(params: ClaimExecutionParams): Promise<ClaimExecutionResult> {
    const existing = this.proposalsById.get(params.proposalId);
    if (!existing) {
      return { outcome: 'not_found' };
    }

    if (existing.status === 'executed' && existing.receipt) {
      return {
        outcome: 'already_executed',
        receipt: deepFreeze(deepClone(existing.receipt)),
      };
    }

    if (existing.status === 'executing') {
      return {
        outcome: 'in_progress',
        proposal: deepFreeze(deepClone(existing)),
      };
    }

    if (existing.status === 'expired') {
      return {
        outcome: 'expired',
        proposal: deepFreeze(deepClone(existing)),
      };
    }

    if (
      (existing.status === 'pending' || existing.status === 'approved') &&
      isExpired(existing.expiresAt, params.now)
    ) {
      const expiredProposal: ActionProposal = deepFreeze(
        deepClone({
          ...existing,
          status: 'expired',
          updatedAt: params.now,
        }),
      );
      this.proposalsById.set(existing.id, expiredProposal);
      this.appendEventInternal({
        id: params.expiredEventId,
        proposalId: existing.id,
        eventType: 'proposal.expired',
        actorId: params.actorId,
        timestamp: params.now,
        payloadHash: existing.payloadHash,
        details: { expiresAt: existing.expiresAt },
      });

      return {
        outcome: 'expired',
        proposal: deepFreeze(deepClone(expiredProposal)),
      };
    }

    if (existing.status !== 'approved') {
      return {
        outcome: 'invalid_status',
        proposal: deepFreeze(deepClone(existing)),
      };
    }

    const actualHash = computePayloadHash(existing.payload);
    if (actualHash !== existing.payloadHash) {
      return {
        outcome: 'hash_mismatch',
        proposal: deepFreeze(deepClone(existing)),
        expectedHash: existing.payloadHash,
        actualHash,
      };
    }

    const claimed: ActionProposal = deepFreeze(
      deepClone({
        ...existing,
        status: 'executing',
        updatedAt: params.now,
      }),
    );

    this.proposalsById.set(existing.id, claimed);
    this.appendEventInternal({
      id: params.startedEventId,
      proposalId: existing.id,
      eventType: 'execution.started',
      actorId: params.actorId,
      timestamp: params.now,
      payloadHash: existing.payloadHash,
    });

    return {
      outcome: 'claimed',
      proposal: deepFreeze(deepClone(claimed)),
    };
  }

  async completeExecution(params: CompleteExecutionParams): Promise<ExecutionReceipt> {
    const existing = this.proposalsById.get(params.proposalId);
    if (!existing) {
      throw new Error(`Proposal "${params.proposalId}" does not exist.`);
    }
    if (existing.status !== 'executing') {
      throw new Error(
        `Cannot complete execution for proposal "${params.proposalId}" in "${existing.status}" status.`,
      );
    }

    for (const event of params.events) {
      this.appendEventInternal(event);
    }

    const auditTrail = this.getAuditTrailSync(existing.id);

    const receipt: ExecutionReceipt = deepFreeze(
      deepClone({
        proposalId: existing.id,
        idempotencyKey: existing.idempotencyKey,
        actionType: existing.actionType,
        targetResource: existing.targetResource,
        payloadHash: existing.payloadHash,
        approvedBy: existing.decision?.decidedBy ?? '',
        executedAt: params.executedAt,
        ...(params.output !== undefined ? { output: params.output } : {}),
        verification: params.verification,
        auditTrail,
      }),
    );

    const completed: ActionProposal = deepFreeze(
      deepClone({
        ...existing,
        status: 'executed',
        executedAt: params.executedAt,
        updatedAt: params.executedAt,
        receipt,
      }),
    );

    this.proposalsById.set(existing.id, completed);
    return deepFreeze(deepClone(receipt));
  }

  async failExecution(params: FailExecutionParams): Promise<ActionProposal> {
    const existing = this.proposalsById.get(params.proposalId);
    if (!existing) {
      throw new Error(`Proposal "${params.proposalId}" does not exist.`);
    }
    if (existing.status !== 'executing') {
      throw new Error(
        `Cannot mark failure for proposal "${params.proposalId}" in "${existing.status}" status.`,
      );
    }

    this.appendEventInternal(params.event);

    const failed: ActionProposal = deepFreeze(
      deepClone({
        ...existing,
        status: 'failed',
        failureReason: params.failureReason,
        updatedAt: params.failedAt,
      }),
    );

    this.proposalsById.set(existing.id, failed);
    return deepFreeze(deepClone(failed));
  }

  async getAuditTrail(proposalId: string): Promise<readonly AuditEvent[]> {
    return this.getAuditTrailSync(proposalId);
  }

  private appendEventInternal(event: NewAuditEvent): AuditEvent {
    const list = this.auditByProposalId.get(event.proposalId) ?? [];
    const stored: AuditEvent = deepFreeze(
      deepClone({
        ...event,
        sequence: list.length + 1,
      }),
    );
    list.push(stored);
    this.auditByProposalId.set(event.proposalId, list);
    return stored;
  }

  private getAuditTrailSync(proposalId: string): readonly AuditEvent[] {
    const events = this.auditByProposalId.get(proposalId) ?? [];
    return deepFreeze(deepClone(events));
  }
}
