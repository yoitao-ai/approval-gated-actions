import type { ProposalStatus } from './types.js';

export class ApprovalGateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ProposalNotFoundError extends ApprovalGateError {
  readonly proposalId: string;

  constructor(proposalId: string) {
    super('PROPOSAL_NOT_FOUND', `Proposal "${proposalId}" was not found.`);
    this.proposalId = proposalId;
  }
}

export class SelfApprovalNotAllowedError extends ApprovalGateError {
  readonly proposalId: string;
  readonly actorId: string;

  constructor(proposalId: string, actorId: string) {
    super(
      'SELF_APPROVAL_NOT_ALLOWED',
      `Actor "${actorId}" cannot approve proposal "${proposalId}" because they submitted it.`,
    );
    this.proposalId = proposalId;
    this.actorId = actorId;
  }
}

export class RejectionReasonRequiredError extends ApprovalGateError {
  readonly proposalId: string;

  constructor(proposalId: string) {
    super(
      'REJECTION_REASON_REQUIRED',
      `A non-empty rejection reason is required to reject proposal "${proposalId}".`,
    );
    this.proposalId = proposalId;
  }
}

export class UnauthorizedApproverError extends ApprovalGateError {
  readonly proposalId: string;
  readonly actorId: string;

  constructor(proposalId: string, actorId: string) {
    super(
      'UNAUTHORIZED_APPROVER',
      `Actor "${actorId}" is not authorized to decide on proposal "${proposalId}".`,
    );
    this.proposalId = proposalId;
    this.actorId = actorId;
  }
}

export class ApprovalRequiredError extends ApprovalGateError {
  readonly proposalId: string;
  readonly currentStatus: ProposalStatus;

  constructor(proposalId: string, currentStatus: ProposalStatus, message?: string) {
    super(
      'APPROVAL_REQUIRED',
      message ??
        `Proposal "${proposalId}" cannot be executed while in "${currentStatus}" status; approval is required.`,
    );
    this.proposalId = proposalId;
    this.currentStatus = currentStatus;
  }
}

export class ProposalExpiredError extends ApprovalGateError {
  readonly proposalId: string;
  readonly expiresAt?: string;

  constructor(proposalId: string, expiresAt?: string) {
    super(
      'PROPOSAL_EXPIRED',
      expiresAt
        ? `Proposal "${proposalId}" expired at ${expiresAt}.`
        : `Proposal "${proposalId}" has expired.`,
    );
    this.proposalId = proposalId;
    this.expiresAt = expiresAt;
  }
}

export class IdempotencyConflictError extends ApprovalGateError {
  readonly idempotencyKey: string;
  readonly existingProposalId: string;

  constructor(idempotencyKey: string, existingProposalId: string, detail?: string) {
    super(
      'IDEMPOTENCY_CONFLICT',
      detail ??
        `Idempotency key "${idempotencyKey}" is already bound to proposal "${existingProposalId}" with a different payload.`,
    );
    this.idempotencyKey = idempotencyKey;
    this.existingProposalId = existingProposalId;
  }
}

export class PayloadHashMismatchError extends ApprovalGateError {
  readonly proposalId: string;
  readonly expectedHash: string;
  readonly actualHash: string;

  constructor(proposalId: string, expectedHash: string, actualHash: string) {
    super(
      'PAYLOAD_HASH_MISMATCH',
      `Payload integrity check failed for proposal "${proposalId}": expected SHA-256 ${expectedHash}, computed ${actualHash}.`,
    );
    this.proposalId = proposalId;
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
  }
}

export class ExecutionInProgressError extends ApprovalGateError {
  readonly proposalId: string;

  constructor(proposalId: string) {
    super(
      'EXECUTION_IN_PROGRESS',
      `Proposal "${proposalId}" is currently being executed by another worker.`,
    );
    this.proposalId = proposalId;
  }
}

export class UnauthorizedScopeError extends ApprovalGateError {
  readonly requiredScopes: readonly string[];
  readonly grantedScopes: readonly string[];

  constructor(
    message: string,
    requiredScopes: readonly string[] = [],
    grantedScopes: readonly string[] = [],
  ) {
    super('UNAUTHORIZED_SCOPE', message);
    this.requiredScopes = requiredScopes;
    this.grantedScopes = grantedScopes;
  }
}

export class TaskVersionConflictError extends ApprovalGateError {
  readonly taskId: string;
  readonly expectedVersion: number;

  constructor(taskId: string, expectedVersion: number) {
    super(
      'TASK_VERSION_CONFLICT',
      `Task "${taskId}" was saved by another runner; expected stored version ${expectedVersion}.`,
    );
    this.taskId = taskId;
    this.expectedVersion = expectedVersion;
  }
}
