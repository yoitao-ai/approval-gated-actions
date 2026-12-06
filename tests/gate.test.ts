import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalGate,
  ApprovalRequiredError,
  IdempotencyConflictError,
  InMemoryApprovalStore,
  PayloadHashMismatchError,
  ProposalExpiredError,
  ProposalNotFoundError,
  RejectionReasonRequiredError,
  SelfApprovalNotAllowedError,
  UnauthorizedApproverError,
  type ActionProposal,
  type Actor,
  type ApprovalStore,
  type ClaimExecutionParams,
  type ClaimExecutionResult,
  type CompleteExecutionParams,
  type CreateProposalResult,
  type FailExecutionParams,
  type NewAuditEvent,
  type TransitionProposalParams,
  type TransitionProposalResult,
} from '../src/index.js';

const agentInventory: Actor = {
  id: 'agent-inventory',
  type: 'agent',
  name: 'Inventory Agent',
};

const opsAlice: Actor = {
  id: 'ops-alice',
  type: 'human',
  name: 'Alice Chen',
  roles: ['approver'],
};

const opsBob: Actor = {
  id: 'ops-bob',
  type: 'human',
  name: 'Bob Patel',
  roles: ['approver'],
};

const viewerCarol: Actor = {
  id: 'viewer-carol',
  type: 'human',
  name: 'Carol Wu',
  roles: ['viewer'],
};

function createTestGate(options?: {
  store?: ApprovalStore;
  now?: () => Date;
  requireApproverRole?: boolean;
}) {
  const store = options?.store ?? new InMemoryApprovalStore();
  const gate = new ApprovalGate({
    store,
    now: options?.now,
    isAuthorizedApprover: options?.requireApproverRole
      ? (actor) => actor.type === 'human' && (actor.roles?.includes('approver') ?? false)
      : undefined,
  });
  return { gate, store };
}

/**
 * Wraps an ApprovalStore to simulate out-of-band storage tampering after approval
 * (for example, direct SQL row mutation bypassing the application).
 */
class TamperingStoreWrapper implements ApprovalStore {
  private tamperedPayloads = new Map<string, Record<string, unknown>>();

  constructor(private readonly inner: ApprovalStore) {}

  tamperPayload(proposalId: string, alteredPayload: Record<string, unknown>): void {
    this.tamperedPayloads.set(proposalId, alteredPayload);
  }

  createProposal(proposal: ActionProposal, initialEvent: NewAuditEvent): Promise<CreateProposalResult> {
    return this.inner.createProposal(proposal, initialEvent);
  }

  async getProposal(proposalId: string): Promise<ActionProposal | null> {
    const proposal = await this.inner.getProposal(proposalId);
    const altered = this.tamperedPayloads.get(proposalId);
    if (proposal && altered) {
      return { ...proposal, payload: altered };
    }
    return proposal;
  }

  getProposalByIdempotencyKey(idempotencyKey: string): Promise<ActionProposal | null> {
    return this.inner.getProposalByIdempotencyKey(idempotencyKey);
  }

  transitionProposalStatus(params: TransitionProposalParams): Promise<TransitionProposalResult> {
    return this.inner.transitionProposalStatus(params);
  }

  async claimExecution(params: ClaimExecutionParams): Promise<ClaimExecutionResult> {
    const result = await this.inner.claimExecution(params);
    const altered = this.tamperedPayloads.get(params.proposalId);
    if (result.outcome === 'claimed' && altered) {
      return {
        outcome: 'claimed',
        proposal: { ...result.proposal, payload: altered },
      };
    }
    return result;
  }

  completeExecution(params: CompleteExecutionParams) {
    return this.inner.completeExecution(params);
  }

  failExecution(params: FailExecutionParams) {
    return this.inner.failExecution(params);
  }

  getAuditTrail(proposalId: string) {
    return this.inner.getAuditTrail(proposalId);
  }
}

describe('ApprovalGate', () => {
  it('blocks unapproved execution for pending, rejected, and expired proposals', async () => {
    let currentTime = Date.parse('2026-12-06T05:00:00.000Z');
    const { gate } = createTestGate({ now: () => new Date(currentTime) });
    const executor = vi.fn(async () => ({ applied: true }));

    // 1) Pending proposal
    const pendingProposal = await gate.propose({
      idempotencyKey: 'pending-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Update SKU-1001 to 50',
      payload: { sku: 'SKU-1001', quantity: 50 },
      submittedBy: agentInventory,
    });

    await expect(gate.execute(pendingProposal.id, executor)).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );

    // 2) Rejected proposal
    const rejectedProposal = await gate.propose({
      idempotencyKey: 'rejected-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1002',
      summary: 'Update SKU-1002 to 200',
      payload: { sku: 'SKU-1002', quantity: 200 },
      submittedBy: agentInventory,
    });
    await gate.reject(rejectedProposal.id, opsAlice, 'Exceeds warehouse bin capacity');
    await expect(gate.execute(rejectedProposal.id, executor)).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );

    // 3) Expired proposal (approved before expiry, executed after expiry)
    const expiringProposal = await gate.propose({
      idempotencyKey: 'expiring-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1003',
      summary: 'Update SKU-1003 to 80',
      payload: { sku: 'SKU-1003', quantity: 80 },
      submittedBy: agentInventory,
      ttlMs: 60_000,
    });
    await gate.approve(expiringProposal.id, opsAlice);

    currentTime += 61_000;
    await expect(gate.execute(expiringProposal.id, executor)).rejects.toBeInstanceOf(
      ProposalExpiredError,
    );

    const expiredRecord = await gate.getProposal(expiringProposal.id);
    expect(expiredRecord?.status).toBe('expired');
    expect(executor).not.toHaveBeenCalled();

    // Unknown proposal
    await expect(gate.execute('prop_missing', executor)).rejects.toBeInstanceOf(
      ProposalNotFoundError,
    );
  });

  it('transitions expired pending proposals on approve() or reject() and blocks duplicate decisions', async () => {
    let currentTime = Date.parse('2026-12-06T06:00:00.000Z');
    const { gate } = createTestGate({ now: () => new Date(currentTime) });

    const expiringPending = await gate.propose({
      idempotencyKey: 'pending-expire-approve-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Update SKU-1001',
      payload: { sku: 'SKU-1001', quantity: 60 },
      submittedBy: agentInventory,
      ttlMs: 30_000,
    });

    currentTime += 31_000;
    await expect(gate.approve(expiringPending.id, opsAlice)).rejects.toBeInstanceOf(
      ProposalExpiredError,
    );
    expect((await gate.getProposal(expiringPending.id))?.status).toBe('expired');
    expect((await gate.getAuditTrail(expiringPending.id)).map((e) => e.eventType)).toEqual([
      'proposal.created',
      'proposal.expired',
    ]);

    const expiringForReject = await gate.propose({
      idempotencyKey: 'pending-expire-reject-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1002',
      summary: 'Update SKU-1002',
      payload: { sku: 'SKU-1002', quantity: 22 },
      submittedBy: agentInventory,
      ttlMs: 30_000,
    });

    currentTime += 31_000;
    await expect(
      gate.reject(expiringForReject.id, opsAlice, 'Too late'),
    ).rejects.toBeInstanceOf(ProposalExpiredError);
    expect((await gate.getProposal(expiringForReject.id))?.status).toBe('expired');

    // Once approved, a second decision (approve or reject) is blocked
    const singleDecision = await gate.propose({
      idempotencyKey: 'single-decision-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1003',
      summary: 'Update SKU-1003',
      payload: { sku: 'SKU-1003', quantity: 72 },
      submittedBy: agentInventory,
    });
    await gate.approve(singleDecision.id, opsAlice);
    await expect(gate.approve(singleDecision.id, opsBob)).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );
    await expect(gate.reject(singleDecision.id, opsBob, 'Changed mind')).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );
  });

  it('blocks self-approval even when the submitter is an authorized human approver', async () => {
    const { gate } = createTestGate({ requireApproverRole: true });
    const proposal = await gate.propose({
      idempotencyKey: 'self-approve-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Adjust SKU-1001',
      payload: { sku: 'SKU-1001', quantity: 33 },
      submittedBy: opsAlice,
    });

    await expect(gate.approve(proposal.id, opsAlice)).rejects.toBeInstanceOf(
      SelfApprovalNotAllowedError,
    );

    // A second authorized reviewer can still approve
    const approved = await gate.approve(proposal.id, opsBob, 'Independent review passed');
    expect(approved.status).toBe('approved');
    expect(approved.decision?.decidedBy).toBe('ops-bob');
  });

  it('blocks rejection without a non-empty reason', async () => {
    const { gate } = createTestGate({ requireApproverRole: true });
    const proposal = await gate.propose({
      idempotencyKey: 'reject-reason-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1004',
      summary: 'Adjust SKU-1004',
      payload: { sku: 'SKU-1004', quantity: 99 },
      submittedBy: agentInventory,
    });

    await expect(gate.reject(proposal.id, opsAlice, '')).rejects.toBeInstanceOf(
      RejectionReasonRequiredError,
    );
    await expect(gate.reject(proposal.id, opsAlice, '   \n\t  ')).rejects.toBeInstanceOf(
      RejectionReasonRequiredError,
    );

    const rejected = await gate.reject(proposal.id, opsAlice, '  Count mismatch with ERP  ');
    expect(rejected.status).toBe('rejected');
    expect(rejected.decision?.reason).toBe('Count mismatch with ERP');
  });

  it('blocks unauthorized approvers on both approve() and reject()', async () => {
    const { gate } = createTestGate({ requireApproverRole: true });
    const proposal = await gate.propose({
      idempotencyKey: 'auth-check-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1005',
      summary: 'Adjust SKU-1005',
      payload: { sku: 'SKU-1005', quantity: 60 },
      submittedBy: agentInventory,
    });

    const otherAgent: Actor = { id: 'agent-other', type: 'agent' };

    await expect(gate.approve(proposal.id, viewerCarol)).rejects.toBeInstanceOf(
      UnauthorizedApproverError,
    );
    await expect(gate.approve(proposal.id, otherAgent)).rejects.toBeInstanceOf(
      UnauthorizedApproverError,
    );
    await expect(gate.reject(proposal.id, viewerCarol, 'No authority')).rejects.toBeInstanceOf(
      UnauthorizedApproverError,
    );
  });

  it('invokes underlying executor exactly once across sequential retries and concurrent Promise.all calls', async () => {
    const sharedStore = new InMemoryApprovalStore();
    const gateA = new ApprovalGate({ store: sharedStore });
    const gateB = new ApprovalGate({ store: sharedStore });

    const proposal = await gateA.propose({
      idempotencyKey: 'exec-once-01',
      actionType: 'inventory.batch_sync',
      targetResource: 'merchant:northwind-supply',
      summary: 'Sync SKU-1001 stock',
      payload: { sku: 'SKU-1001', quantity: 55 },
      beforeState: { 'SKU-1001': { quantity: 42 } },
      afterState: { 'SKU-1001': { quantity: 55 } },
      submittedBy: agentInventory,
    });

    await gateA.approve(proposal.id, opsAlice);

    let writeCount = 0;
    const executor = async () => {
      writeCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { sku: 'SKU-1001', quantity: 55 };
    };
    const verifier = async () => ({
      observed: { 'SKU-1001': { quantity: 55 } },
    });

    // Concurrent calls across both the same gate instance and a second gate sharing the same store
    const [r1, r2, r3] = await Promise.all([
      gateA.execute(proposal.id, executor, verifier),
      gateA.execute(proposal.id, executor, verifier),
      gateB.execute(proposal.id, executor, verifier),
    ]);

    // Sequential retry after completion
    const r4 = await gateA.execute(proposal.id, executor, verifier);

    expect(writeCount).toBe(1);
    expect(r1.proposalId).toBe(proposal.id);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(r4).toEqual(r1);
    expect(r1.verification.status).toBe('verified');
  });

  it('handles idempotency key reuse for equivalent payloads and rejects altered payloads', async () => {
    const { gate } = createTestGate();

    const first = await gate.propose({
      idempotencyKey: 'idem-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Update SKU-1001',
      payload: { sku: 'SKU-1001', quantity: 50, warehouse: 'WEST-01' },
      afterState: { 'SKU-1001': { quantity: 50 } },
      submittedBy: agentInventory,
    });

    // Same idempotencyKey + canonically equivalent payload (different key order)
    const duplicate = await gate.propose({
      idempotencyKey: 'idem-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Update SKU-1001',
      payload: { warehouse: 'WEST-01', quantity: 50, sku: 'SKU-1001' },
      afterState: { 'SKU-1001': { quantity: 50 } },
      submittedBy: agentInventory,
    });

    expect(duplicate.id).toBe(first.id);
    expect(duplicate.payloadHash).toBe(first.payloadHash);
    const trail = await gate.getAuditTrail(first.id);
    expect(trail).toHaveLength(1);

    // Same idempotencyKey + altered payload -> conflict
    await expect(
      gate.propose({
        idempotencyKey: 'idem-01',
        actionType: 'inventory.update',
        targetResource: 'sku:SKU-1001',
        summary: 'Update SKU-1001',
        payload: { sku: 'SKU-1001', quantity: 999, warehouse: 'WEST-01' },
        afterState: { 'SKU-1001': { quantity: 999 } },
        submittedBy: agentInventory,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('rejects execution when stored payload was tampered with after approval', async () => {
    const innerStore = new InMemoryApprovalStore();
    const wrapper = new TamperingStoreWrapper(innerStore);
    const gate = new ApprovalGate({ store: wrapper });

    const proposal = await gate.propose({
      idempotencyKey: 'tamper-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1006',
      summary: 'Set SKU-1006 to 15',
      payload: { sku: 'SKU-1006', quantity: 15 },
      submittedBy: agentInventory,
    });

    await gate.approve(proposal.id, opsAlice);

    // Tamper with stored payload before execution
    wrapper.tamperPayload(proposal.id, { sku: 'SKU-1006', quantity: 15_000 });

    const executor = vi.fn(async () => ({ applied: true }));

    await expect(gate.execute(proposal.id, executor)).rejects.toBeInstanceOf(
      PayloadHashMismatchError,
    );
    expect(executor).not.toHaveBeenCalled();
  });

  it('records verified, mismatch, and skipped read-back verification outcomes with exact mismatches', async () => {
    const { gate } = createTestGate();

    // 1) Verified
    const pVerified = await gate.propose({
      idempotencyKey: 'verify-ok-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Update SKU-1001 to 50',
      payload: { sku: 'SKU-1001', quantity: 50 },
      beforeState: { 'SKU-1001': { quantity: 42 } },
      afterState: { 'SKU-1001': { quantity: 50 } },
      submittedBy: agentInventory,
    });
    await gate.approve(pVerified.id, opsAlice);
    const verifiedReceipt = await gate.execute(
      pVerified.id,
      async () => ({ ok: true }),
      async () => ({ observed: { 'SKU-1001': { quantity: 50, updatedBy: 'worker' } } }),
    );
    expect(verifiedReceipt.verification.status).toBe('verified');
    expect(verifiedReceipt.verification.mismatches).toBeUndefined();

    // 2) Mismatch with exact differing fields
    const pMismatch = await gate.propose({
      idempotencyKey: 'verify-drift-01',
      actionType: 'inventory.update',
      targetResource: 'merchant:northwind-supply',
      summary: 'Update SKU-1002 and SKU-1003',
      payload: { updates: { 'SKU-1002': 25, 'SKU-1003': 85 } },
      afterState: {
        'SKU-1002': { quantity: 25, warehouse: 'WEST-01' },
        'SKU-1003': { quantity: 85, warehouse: 'EAST-02' },
      },
      submittedBy: agentInventory,
    });
    await gate.approve(pMismatch.id, opsBob);
    const mismatchReceipt = await gate.execute(
      pMismatch.id,
      async () => ({ ok: true }),
      async () => ({
        observed: {
          'SKU-1002': { quantity: 25, warehouse: 'WEST-01' },
          'SKU-1003': { quantity: 81, warehouse: 'EAST-02' },
        },
      }),
    );
    expect(mismatchReceipt.verification.status).toBe('mismatch');
    expect(mismatchReceipt.verification.mismatches).toEqual([
      { path: 'SKU-1003.quantity', before: 85, after: 81 },
    ]);
    expect(mismatchReceipt.auditTrail.map((e) => e.eventType)).toEqual([
      'proposal.created',
      'proposal.approved',
      'execution.started',
      'execution.succeeded',
      'verification.mismatch',
    ]);

    // 3) Skipped when no verifier is supplied
    const pSkipped = await gate.propose({
      idempotencyKey: 'verify-skip-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1004',
      summary: 'Update SKU-1004 to 20',
      payload: { sku: 'SKU-1004', quantity: 20 },
      submittedBy: agentInventory,
    });
    await gate.approve(pSkipped.id, opsAlice);
    const skippedReceipt = await gate.execute(pSkipped.id, async () => ({ ok: true }));
    expect(skippedReceipt.verification.status).toBe('skipped');

    // 4) Verifier error preserves execution receipt and records mismatch instead of hiding write
    const pVerifierErr = await gate.propose({
      idempotencyKey: 'verify-err-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1005',
      summary: 'Update SKU-1005 to 62',
      payload: { sku: 'SKU-1005', quantity: 62 },
      afterState: { 'SKU-1005': { quantity: 62 } },
      submittedBy: agentInventory,
    });
    await gate.approve(pVerifierErr.id, opsAlice);
    const verifierErrReceipt = await gate.execute(
      pVerifierErr.id,
      async () => ({ applied: true }),
      async () => {
        throw new Error('Read replica unavailable');
      },
    );
    expect(verifierErrReceipt.verification.status).toBe('mismatch');
    expect(verifierErrReceipt.verification.mismatches).toEqual([
      {
        path: '$verifier',
        before: 'read-back verification succeeded',
        after: 'Read replica unavailable',
      },
    ]);
  });

  it('marks proposal failed on executor error and refuses silent re-execution', async () => {
    const { gate } = createTestGate();
    const proposal = await gate.propose({
      idempotencyKey: 'exec-fail-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1005',
      summary: 'Adjust SKU-1005',
      payload: { sku: 'SKU-1005', quantity: 10 },
      submittedBy: agentInventory,
    });
    await gate.approve(proposal.id, opsAlice);

    await expect(
      gate.execute(proposal.id, async () => {
        throw new Error('Downstream ERP timeout');
      }),
    ).rejects.toThrow('Downstream ERP timeout');

    const failedProposal = await gate.getProposal(proposal.id);
    expect(failedProposal?.status).toBe('failed');
    expect(failedProposal?.failureReason).toBe('Downstream ERP timeout');

    const trail = await gate.getAuditTrail(proposal.id);
    expect(trail.map((e) => e.eventType)).toEqual([
      'proposal.created',
      'proposal.approved',
      'execution.started',
      'execution.failed',
    ]);

    const secondExecutor = vi.fn(async () => ({ ok: true }));
    await expect(gate.execute(proposal.id, secondExecutor)).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );
    expect(secondExecutor).not.toHaveBeenCalled();
  });

  it('maintains ordered, append-only, immutable audit trails', async () => {
    const { gate } = createTestGate();
    const proposal = await gate.propose({
      idempotencyKey: 'audit-order-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1001',
      summary: 'Adjust SKU-1001',
      payload: { sku: 'SKU-1001', quantity: 48 },
      afterState: { 'SKU-1001': { quantity: 48 } },
      submittedBy: agentInventory,
    });

    await gate.approve(proposal.id, opsAlice, 'Verified against daily report');
    const receipt = await gate.execute(
      proposal.id,
      async () => ({ applied: true }),
      async () => ({ observed: { 'SKU-1001': { quantity: 48 } } }),
    );

    const trail = await gate.getAuditTrail(proposal.id);
    expect(trail.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(trail.map((e) => e.eventType)).toEqual([
      'proposal.created',
      'proposal.approved',
      'execution.started',
      'execution.succeeded',
      'verification.verified',
    ]);
    expect(receipt.auditTrail).toEqual(trail);

    // Verify immutability: array and entries are frozen
    expect(Object.isFrozen(trail)).toBe(true);
    expect(Object.isFrozen(trail[0])).toBe(true);
    expect(Object.isFrozen(receipt)).toBe(true);

    expect(() => {
      (trail as unknown[]).push({ fake: true });
    }).toThrow(TypeError);

    expect(() => {
      (trail[0] as { eventType: string }).eventType = 'tampered';
    }).toThrow(TypeError);
  });
});
