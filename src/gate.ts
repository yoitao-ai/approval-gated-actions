import { randomUUID } from 'node:crypto';
import {
  ApprovalRequiredError,
  ExecutionInProgressError,
  IdempotencyConflictError,
  PayloadHashMismatchError,
  ProposalExpiredError,
  ProposalNotFoundError,
  RejectionReasonRequiredError,
  SelfApprovalNotAllowedError,
  UnauthorizedApproverError,
} from './errors.js';
import {
  canonicalSerialize,
  computeFieldDiffs,
  computePayloadHash,
  deepClone,
  deepFreeze,
  verifyExpectedState,
} from './hash.js';
import { InMemoryApprovalStore } from './stores/in-memory.js';
import type { ApprovalStore, NewAuditEvent } from './stores/types.js';
import type {
  ActionExecutor,
  ActionProposal,
  Actor,
  ApprovalDecision,
  AuditEvent,
  AuthorizerFn,
  ExecutionReceipt,
  ProposeActionInput,
  ReadBackResult,
  ReadBackVerificationOutput,
  ReadBackVerifier,
} from './types.js';

export interface ApprovalGateOptions {
  readonly store?: ApprovalStore;
  readonly isAuthorizedApprover?: AuthorizerFn;
  readonly defaultTtlMs?: number;
  readonly now?: () => Date;
  readonly generateId?: (prefix: string) => string;
  readonly inFlightPollIntervalMs?: number;
  readonly inFlightTimeoutMs?: number;
}

export interface ExecuteOptions {
  readonly executorActorId?: string;
}

const DEFAULT_IN_FLIGHT_POLL_INTERVAL_MS = 10;
const DEFAULT_IN_FLIGHT_TIMEOUT_MS = 5_000;

function defaultAuthorizer(actor: Actor): boolean {
  return actor.type === 'human';
}

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function normalizeSubmitter(submittedBy: Actor | string): Actor {
  if (typeof submittedBy === 'string') {
    const trimmed = submittedBy.trim();
    if (!trimmed) {
      throw new TypeError('submittedBy must be a non-empty string or Actor.');
    }
    return { id: trimmed, type: 'agent' };
  }
  if (!submittedBy || typeof submittedBy.id !== 'string' || submittedBy.id.trim().length === 0) {
    throw new TypeError('submittedBy.id must be a non-empty string.');
  }
  return {
    id: submittedBy.id.trim(),
    type: submittedBy.type,
    ...(submittedBy.name !== undefined ? { name: submittedBy.name } : {}),
    ...(submittedBy.roles !== undefined ? { roles: [...submittedBy.roles] } : {}),
  };
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

function isReadBackResult(value: ReadBackVerificationOutput): value is ReadBackResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    (value.status === 'verified' || value.status === 'mismatch' || value.status === 'skipped')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isExpiredAt(expiresAt: string | undefined, nowMs: number): boolean {
  if (!expiresAt) {
    return false;
  }
  return nowMs >= Date.parse(expiresAt);
}

export class ApprovalGate {
  private readonly store: ApprovalStore;
  private readonly isAuthorizedApprover: AuthorizerFn;
  private readonly defaultTtlMs?: number;
  private readonly now: () => Date;
  private readonly generateId: (prefix: string) => string;
  private readonly inFlightPollIntervalMs: number;
  private readonly inFlightTimeoutMs: number;
  private readonly inFlightExecutions = new Map<string, Promise<ExecutionReceipt>>();

  constructor(options: ApprovalGateOptions = {}) {
    this.store = options.store ?? new InMemoryApprovalStore();
    this.isAuthorizedApprover = options.isAuthorizedApprover ?? defaultAuthorizer;
    this.defaultTtlMs = options.defaultTtlMs;
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? defaultGenerateId;
    this.inFlightPollIntervalMs =
      options.inFlightPollIntervalMs ?? DEFAULT_IN_FLIGHT_POLL_INTERVAL_MS;
    this.inFlightTimeoutMs = options.inFlightTimeoutMs ?? DEFAULT_IN_FLIGHT_TIMEOUT_MS;
  }

  async propose<TPayload = Record<string, unknown>>(
    input: ProposeActionInput<TPayload>,
  ): Promise<ActionProposal<TPayload>> {
    const idempotencyKey = assertNonEmpty(input.idempotencyKey, 'idempotencyKey');
    const actionType = assertNonEmpty(input.actionType, 'actionType');
    const targetResource = assertNonEmpty(input.targetResource, 'targetResource');
    const summary = assertNonEmpty(input.summary, 'summary');
    const submitter = normalizeSubmitter(input.submittedBy);

    if (input.payload === undefined || input.payload === null) {
      throw new TypeError('payload is required.');
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    let expiresAt: string | undefined;
    if (input.expiresAt !== undefined) {
      if (Number.isNaN(Date.parse(input.expiresAt))) {
        throw new TypeError(`Invalid expiresAt timestamp: "${input.expiresAt}".`);
      }
      expiresAt = new Date(Date.parse(input.expiresAt)).toISOString();
    } else {
      const ttlMs = input.ttlMs ?? this.defaultTtlMs;
      if (ttlMs !== undefined) {
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
          throw new TypeError('ttlMs must be a positive finite number.');
        }
        expiresAt = new Date(nowDate.getTime() + ttlMs).toISOString();
      }
    }

    const payloadHash = computePayloadHash(input.payload);
    const diff = computeFieldDiffs(input.beforeState, input.afterState);
    const proposalId = this.generateId('prop');

    const proposal: ActionProposal<TPayload> = {
      id: proposalId,
      idempotencyKey,
      actionType,
      targetResource,
      summary,
      payload: deepClone(input.payload),
      payloadHash,
      ...(input.beforeState !== undefined ? { beforeState: deepClone(input.beforeState) } : {}),
      ...(input.afterState !== undefined ? { afterState: deepClone(input.afterState) } : {}),
      diff,
      submittedBy: submitter.id,
      submittedByActor: submitter,
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };

    const initialEvent: NewAuditEvent = {
      id: this.generateId('evt'),
      proposalId,
      eventType: 'proposal.created',
      actorId: submitter.id,
      timestamp: nowIso,
      payloadHash,
      details: {
        actionType,
        targetResource,
        idempotencyKey,
        diffCount: diff.length,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    };

    const result = await this.store.createProposal(proposal as ActionProposal, initialEvent);
    if (result.created) {
      return result.proposal as ActionProposal<TPayload>;
    }

    const existing = result.proposal;
    const sameAction =
      existing.payloadHash === payloadHash &&
      existing.actionType === actionType &&
      existing.targetResource === targetResource &&
      canonicalSerialize(existing.afterState ?? null) ===
        canonicalSerialize(input.afterState ?? null);

    if (!sameAction) {
      throw new IdempotencyConflictError(idempotencyKey, existing.id);
    }

    return existing as ActionProposal<TPayload>;
  }

  async approve(proposalId: string, actor: Actor, note?: string): Promise<ActionProposal> {
    const existing = await this.store.getProposal(proposalId);
    if (!existing) {
      throw new ProposalNotFoundError(proposalId);
    }

    if (actor.id === existing.submittedBy) {
      throw new SelfApprovalNotAllowedError(proposalId, actor.id);
    }

    const authorized = await this.isAuthorizedApprover(actor, existing);
    if (!authorized) {
      throw new UnauthorizedApproverError(proposalId, actor.id);
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    if (existing.status === 'expired') {
      throw new ProposalExpiredError(proposalId, existing.expiresAt);
    }

    if (existing.status !== 'pending') {
      throw new ApprovalRequiredError(
        proposalId,
        existing.status,
        `Proposal "${proposalId}" cannot be approved while in "${existing.status}" status.`,
      );
    }

    if (isExpiredAt(existing.expiresAt, nowDate.getTime())) {
      await this.expireProposalIfPending(existing, actor.id, nowIso);
      throw new ProposalExpiredError(proposalId, existing.expiresAt);
    }

    const trimmedNote = note !== undefined && note.trim().length > 0 ? note.trim() : undefined;
    const decision: ApprovalDecision = {
      status: 'approved',
      decidedBy: actor.id,
      decidedByActor: deepClone(actor),
      decidedAt: nowIso,
      ...(trimmedNote !== undefined ? { note: trimmedNote } : {}),
    };

    const transition = await this.store.transitionProposalStatus({
      proposalId,
      expectedStatus: 'pending',
      nextStatus: 'approved',
      updatedAt: nowIso,
      decision,
      event: {
        id: this.generateId('evt'),
        proposalId,
        eventType: 'proposal.approved',
        actorId: actor.id,
        timestamp: nowIso,
        payloadHash: existing.payloadHash,
        ...(trimmedNote !== undefined ? { details: { note: trimmedNote } } : {}),
      },
    });

    if (!transition.transitioned) {
      if (transition.reason === 'not_found') {
        throw new ProposalNotFoundError(proposalId);
      }
      if (transition.proposal.status === 'expired') {
        throw new ProposalExpiredError(proposalId, transition.proposal.expiresAt);
      }
      throw new ApprovalRequiredError(
        proposalId,
        transition.proposal.status,
        `Proposal "${proposalId}" cannot be approved while in "${transition.proposal.status}" status.`,
      );
    }

    return transition.proposal;
  }

  async reject(proposalId: string, actor: Actor, reason: string): Promise<ActionProposal> {
    const existing = await this.store.getProposal(proposalId);
    if (!existing) {
      throw new ProposalNotFoundError(proposalId);
    }

    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new RejectionReasonRequiredError(proposalId);
    }

    const authorized = await this.isAuthorizedApprover(actor, existing);
    if (!authorized) {
      throw new UnauthorizedApproverError(proposalId, actor.id);
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    if (existing.status === 'expired') {
      throw new ProposalExpiredError(proposalId, existing.expiresAt);
    }

    if (existing.status !== 'pending') {
      throw new ApprovalRequiredError(
        proposalId,
        existing.status,
        `Proposal "${proposalId}" cannot be rejected while in "${existing.status}" status.`,
      );
    }

    if (isExpiredAt(existing.expiresAt, nowDate.getTime())) {
      await this.expireProposalIfPending(existing, actor.id, nowIso);
      throw new ProposalExpiredError(proposalId, existing.expiresAt);
    }

    const trimmedReason = reason.trim();
    const decision: ApprovalDecision = {
      status: 'rejected',
      decidedBy: actor.id,
      decidedByActor: deepClone(actor),
      decidedAt: nowIso,
      reason: trimmedReason,
    };

    const transition = await this.store.transitionProposalStatus({
      proposalId,
      expectedStatus: 'pending',
      nextStatus: 'rejected',
      updatedAt: nowIso,
      decision,
      event: {
        id: this.generateId('evt'),
        proposalId,
        eventType: 'proposal.rejected',
        actorId: actor.id,
        timestamp: nowIso,
        payloadHash: existing.payloadHash,
        details: { reason: trimmedReason },
      },
    });

    if (!transition.transitioned) {
      if (transition.reason === 'not_found') {
        throw new ProposalNotFoundError(proposalId);
      }
      if (transition.proposal.status === 'expired') {
        throw new ProposalExpiredError(proposalId, transition.proposal.expiresAt);
      }
      throw new ApprovalRequiredError(
        proposalId,
        transition.proposal.status,
        `Proposal "${proposalId}" cannot be rejected while in "${transition.proposal.status}" status.`,
      );
    }

    return transition.proposal;
  }

  async execute<TPayload = Record<string, unknown>, TOutput = unknown>(
    proposalId: string,
    executor: ActionExecutor<TPayload, TOutput>,
    verifier?: ReadBackVerifier<TPayload, TOutput>,
    options?: ExecuteOptions,
  ): Promise<ExecutionReceipt<TOutput>> {
    const inFlight = this.inFlightExecutions.get(proposalId);
    if (inFlight) {
      return (await inFlight) as ExecutionReceipt<TOutput>;
    }

    const executionPromise = this.executeInternal(proposalId, executor, verifier, options);
    this.inFlightExecutions.set(proposalId, executionPromise);

    try {
      return await executionPromise;
    } finally {
      if (this.inFlightExecutions.get(proposalId) === executionPromise) {
        this.inFlightExecutions.delete(proposalId);
      }
    }
  }

  async getProposal(proposalId: string): Promise<ActionProposal | null> {
    return this.store.getProposal(proposalId);
  }

  async getAuditTrail(proposalId: string): Promise<readonly AuditEvent[]> {
    return this.store.getAuditTrail(proposalId);
  }

  private async expireProposalIfPending(
    proposal: ActionProposal,
    actorId: string,
    nowIso: string,
  ): Promise<void> {
    await this.store.transitionProposalStatus({
      proposalId: proposal.id,
      expectedStatus: 'pending',
      nextStatus: 'expired',
      updatedAt: nowIso,
      event: {
        id: this.generateId('evt'),
        proposalId: proposal.id,
        eventType: 'proposal.expired',
        actorId,
        timestamp: nowIso,
        payloadHash: proposal.payloadHash,
        details: { expiresAt: proposal.expiresAt },
      },
    });
  }

  private async executeInternal<TPayload, TOutput>(
    proposalId: string,
    executor: ActionExecutor<TPayload, TOutput>,
    verifier?: ReadBackVerifier<TPayload, TOutput>,
    options?: ExecuteOptions,
  ): Promise<ExecutionReceipt<TOutput>> {
    const actorId = options?.executorActorId ?? 'system:executor';
    const claimTimeIso = this.now().toISOString();

    const claim = await this.store.claimExecution({
      proposalId,
      actorId,
      now: claimTimeIso,
      startedEventId: this.generateId('evt'),
      expiredEventId: this.generateId('evt'),
    });

    switch (claim.outcome) {
      case 'not_found':
        throw new ProposalNotFoundError(proposalId);

      case 'already_executed':
        return claim.receipt as ExecutionReceipt<TOutput>;

      case 'expired':
        throw new ProposalExpiredError(proposalId, claim.proposal.expiresAt);

      case 'invalid_status':
        throw new ApprovalRequiredError(proposalId, claim.proposal.status);

      case 'hash_mismatch':
        throw new PayloadHashMismatchError(
          proposalId,
          claim.expectedHash,
          claim.actualHash,
        );

      case 'in_progress':
        return this.waitForExternalExecution<TOutput>(proposalId);

      case 'claimed':
        break;
    }

    const claimedProposal = claim.proposal as ActionProposal<TPayload>;

    // Defense-in-depth verification before running side effects
    const recomputedHash = computePayloadHash(claimedProposal.payload);
    if (recomputedHash !== claimedProposal.payloadHash) {
      await this.store.failExecution({
        proposalId,
        failedAt: this.now().toISOString(),
        failureReason: 'Payload hash mismatch detected before executor invocation.',
        event: {
          id: this.generateId('evt'),
          proposalId,
          eventType: 'execution.failed',
          actorId,
          timestamp: this.now().toISOString(),
          payloadHash: recomputedHash,
          details: {
            expectedHash: claimedProposal.payloadHash,
            actualHash: recomputedHash,
          },
        },
      });
      throw new PayloadHashMismatchError(
        proposalId,
        claimedProposal.payloadHash,
        recomputedHash,
      );
    }

    let executionOutput: TOutput;
    try {
      executionOutput = await executor(claimedProposal);
    } catch (error) {
      const failedAt = this.now().toISOString();
      const failureReason = error instanceof Error ? error.message : String(error);
      await this.store.failExecution({
        proposalId,
        failedAt,
        failureReason,
        event: {
          id: this.generateId('evt'),
          proposalId,
          eventType: 'execution.failed',
          actorId,
          timestamp: failedAt,
          payloadHash: claimedProposal.payloadHash,
          details: { error: failureReason },
        },
      });
      throw error;
    }

    const executedAt = this.now().toISOString();
    const verification = await this.runReadBackVerification(
      claimedProposal,
      executionOutput,
      verifier,
    );

    const succeededEvent: NewAuditEvent = {
      id: this.generateId('evt'),
      proposalId,
      eventType: 'execution.succeeded',
      actorId,
      timestamp: executedAt,
      payloadHash: claimedProposal.payloadHash,
    };

    const verificationEventType =
      verification.status === 'verified'
        ? 'verification.verified'
        : verification.status === 'mismatch'
          ? 'verification.mismatch'
          : 'verification.skipped';

    const verificationEvent: NewAuditEvent = {
      id: this.generateId('evt'),
      proposalId,
      eventType: verificationEventType,
      actorId,
      timestamp: verification.checkedAt ?? executedAt,
      payloadHash: claimedProposal.payloadHash,
      details: {
        status: verification.status,
        ...(verification.mismatches ? { mismatches: verification.mismatches } : {}),
      },
    };

    const receipt = await this.store.completeExecution({
      proposalId,
      executedAt,
      output: executionOutput,
      verification,
      events: [succeededEvent, verificationEvent],
    });

    return receipt as ExecutionReceipt<TOutput>;
  }

  private async runReadBackVerification<TPayload, TOutput>(
    proposal: ActionProposal<TPayload>,
    executionOutput: TOutput,
    verifier?: ReadBackVerifier<TPayload, TOutput>,
  ): Promise<ReadBackResult> {
    const checkedAt = this.now().toISOString();
    if (!verifier) {
      return deepFreeze({
        status: 'skipped',
        checkedAt,
      });
    }

    try {
      const verifierOutput = await verifier(proposal, executionOutput);
      if (isReadBackResult(verifierOutput)) {
        return deepFreeze(
          deepClone({
            ...verifierOutput,
            checkedAt: verifierOutput.checkedAt ?? checkedAt,
          }),
        );
      }

      const expected = verifierOutput.expected ?? proposal.afterState ?? {};
      return deepFreeze(verifyExpectedState(expected, verifierOutput.observed, checkedAt));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return deepFreeze({
        status: 'mismatch',
        mismatches: [
          {
            path: '$verifier',
            before: 'read-back verification succeeded',
            after: message,
          },
        ],
        checkedAt,
      });
    }
  }

  private async waitForExternalExecution<TOutput>(
    proposalId: string,
  ): Promise<ExecutionReceipt<TOutput>> {
    const deadline = Date.now() + this.inFlightTimeoutMs;

    while (Date.now() < deadline) {
      await sleep(this.inFlightPollIntervalMs);
      const latest = await this.store.getProposal(proposalId);
      if (!latest) {
        throw new ProposalNotFoundError(proposalId);
      }
      if (latest.status === 'executed' && latest.receipt) {
        return latest.receipt as ExecutionReceipt<TOutput>;
      }
      if (latest.status === 'failed') {
        throw new Error(
          latest.failureReason ?? `Execution failed for proposal "${proposalId}".`,
        );
      }
      if (latest.status !== 'executing') {
        throw new ApprovalRequiredError(proposalId, latest.status);
      }
    }

    throw new ExecutionInProgressError(proposalId);
  }
}
