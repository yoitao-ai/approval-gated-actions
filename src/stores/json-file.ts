import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ActionProposal, AuditEvent, ExecutionReceipt } from '../types.js';
import { InMemoryApprovalStore } from './in-memory.js';
import type {
  ClaimExecutionParams,
  ClaimExecutionResult,
  CompleteExecutionParams,
  CreateProposalResult,
  FailExecutionParams,
  NewAuditEvent,
  TransitionProposalParams,
  TransitionProposalResult,
} from './types.js';

/** Writes JSON to a temp file, fsyncs it, then renames it over the target (atomic per file). */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : null;
}

interface ApprovalSnapshot {
  readonly version: 1;
  readonly proposals: readonly ActionProposal[];
  readonly audit: Readonly<Record<string, AuditEvent[]>>;
}

/**
 * Single-process ApprovalStore that keeps the in-memory semantics and rewrites one JSON
 * file after every mutation, so a restarted process sees the same proposals and receipts.
 * ponytail: whole-file rewrite per mutation; fine for local runs, use PostgresApprovalStore
 * for shared or high-volume state.
 */
export class JsonFileApprovalStore extends InMemoryApprovalStore {
  constructor(private readonly path: string) {
    super();
    const snapshot = readJson<ApprovalSnapshot>(path);
    if (!snapshot) return;
    for (const proposal of snapshot.proposals) {
      this.proposalsById.set(proposal.id, proposal);
      this.idByIdempotencyKey.set(proposal.idempotencyKey, proposal.id);
    }
    for (const [proposalId, events] of Object.entries(snapshot.audit)) {
      this.auditByProposalId.set(proposalId, [...events]);
    }
  }

  override async createProposal(proposal: ActionProposal, initialEvent: NewAuditEvent): Promise<CreateProposalResult> {
    return this.flushAfter(super.createProposal(proposal, initialEvent));
  }

  override async transitionProposalStatus(params: TransitionProposalParams): Promise<TransitionProposalResult> {
    return this.flushAfter(super.transitionProposalStatus(params));
  }

  override async claimExecution(params: ClaimExecutionParams): Promise<ClaimExecutionResult> {
    return this.flushAfter(super.claimExecution(params));
  }

  override async completeExecution(params: CompleteExecutionParams): Promise<ExecutionReceipt> {
    return this.flushAfter(super.completeExecution(params));
  }

  override async failExecution(params: FailExecutionParams): Promise<ActionProposal> {
    return this.flushAfter(super.failExecution(params));
  }

  private async flushAfter<T>(pending: Promise<T>): Promise<T> {
    const result = await pending;
    const snapshot: ApprovalSnapshot = {
      version: 1,
      proposals: [...this.proposalsById.values()],
      audit: Object.fromEntries(this.auditByProposalId),
    };
    writeJsonAtomic(this.path, snapshot);
    return result;
  }
}
