import { describe, expect, it } from 'vitest';
import {
  ApprovalGate,
  ApprovalRequiredError,
  InMemoryApprovalStore,
  UnauthorizedScopeError,
  createApprovalMcpGuard,
  type Actor,
  type ProposalStatusSnapshot,
  type ScopedTokenPrincipal,
} from '../src/index.js';

describe('ScopedMcpToolRegistry / createApprovalMcpGuard', () => {
  function setupMcpSandbox() {
    const stock = new Map<string, number>([
      ['SKU-1001', 42],
      ['SKU-1002', 18],
    ]);

    const tokens = new Map<string, ScopedTokenPrincipal>([
      [
        'tok-read',
        {
          tokenId: 'tok_read',
          actor: { id: 'agent-reader', type: 'agent' },
          scopes: ['inventory:read'],
        },
      ],
      [
        'tok-propose',
        {
          tokenId: 'tok_propose',
          actor: { id: 'agent-inventory', type: 'agent' },
          scopes: ['inventory:read', 'inventory:propose'],
        },
      ],
    ]);

    const gate = new ApprovalGate({
      store: new InMemoryApprovalStore(),
      isAuthorizedApprover: (actor) =>
        actor.type === 'human' && (actor.roles?.includes('approver') ?? false),
    });

    const guard = createApprovalMcpGuard({
      gate,
      resolveToken: (token) => tokens.get(token) ?? null,
      statusTool: {
        enabled: true,
        name: 'approval_get_proposal',
        requiredScopes: ['inventory:read'],
      },
    });

    guard.registerReadTool<{ sku: string }, { sku: string; quantity: number }>({
      name: 'inventory_read',
      kind: 'read',
      description: 'Read SKU stock quantity.',
      requiredScopes: ['inventory:read'],
      handler: (input) => ({
        sku: input.sku,
        quantity: stock.get(input.sku) ?? 0,
      }),
    });

    guard.registerWriteTool<
      { idempotencyKey: string; sku: string; quantity: number },
      { sku: string; quantity: number }
    >({
      name: 'inventory_update',
      kind: 'write',
      description: 'Propose an inventory stock update.',
      requiredScopes: ['inventory:propose'],
      buildProposal: (input) => ({
        idempotencyKey: input.idempotencyKey,
        actionType: 'inventory.update',
        targetResource: `sku:${input.sku}`,
        summary: `Set ${input.sku} to ${input.quantity}`,
        payload: { sku: input.sku, quantity: input.quantity },
        beforeState: { [input.sku]: { quantity: stock.get(input.sku) ?? 0 } },
        afterState: { [input.sku]: { quantity: input.quantity } },
      }),
    });

    return { stock, gate, guard };
  }

  it('filters visible tools according to token scopes and rejects invalid tokens', async () => {
    const { guard } = setupMcpSandbox();

    const readOnlyTools = await guard.listTools('tok-read');
    expect(readOnlyTools.map((t) => t.name).sort()).toEqual([
      'approval_get_proposal',
      'inventory_read',
    ]);

    const proposerTools = await guard.listTools('tok-propose');
    expect(proposerTools.map((t) => t.name).sort()).toEqual([
      'approval_get_proposal',
      'inventory_read',
      'inventory_update',
    ]);

    await expect(guard.listTools('tok-invalid')).rejects.toBeInstanceOf(
      UnauthorizedScopeError,
    );
  });

  it('executes read tools directly with audit logging and blocks out-of-scope write calls', async () => {
    const { guard } = setupMcpSandbox();

    const readResult = await guard.invokeTool('tok-read', 'inventory_read', {
      sku: 'SKU-1001',
    });
    expect(readResult).toEqual({
      kind: 'read',
      toolName: 'inventory_read',
      data: { sku: 'SKU-1001', quantity: 42 },
    });

    await expect(
      guard.invokeTool('tok-read', 'inventory_update', {
        idempotencyKey: 'blocked-01',
        sku: 'SKU-1001',
        quantity: 99,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedScopeError);

    const log = guard.getAuditLog();
    expect(log.map((entry) => entry.eventType)).toEqual([
      'mcp.read.executed',
      'mcp.access.denied',
    ]);
    expect(Object.isFrozen(log)).toBe(true);
    expect(Object.isFrozen(log[0])).toBe(true);
  });

  it('denies unknown tools and supports direct getProposalStatus inspection', async () => {
    const { guard } = setupMcpSandbox();

    await expect(
      guard.invokeTool('tok-propose', 'nonexistent_tool', {}),
    ).rejects.toBeInstanceOf(UnauthorizedScopeError);

    const proposed = await guard.invokeTool('tok-propose', 'inventory_update', {
      idempotencyKey: 'mcp-status-01',
      sku: 'SKU-1001',
      quantity: 45,
    });
    if (proposed.kind !== 'proposal') {
      throw new Error('Expected proposal');
    }

    const status = await guard.getProposalStatus('tok-read', proposed.proposal.id);
    expect(status.proposal.id).toBe(proposed.proposal.id);
    expect(status.proposal.status).toBe('pending');
    expect(status.auditTrail).toHaveLength(1);
  });

  it('routes write tools exclusively to ApprovalGate.propose without mutating target state', async () => {
    const { stock, gate, guard } = setupMcpSandbox();
    const opsAlice: Actor = { id: 'ops-alice', type: 'human', roles: ['approver'] };

    const writeResult = await guard.invokeTool('tok-propose', 'inventory_update', {
      idempotencyKey: 'mcp-update-01',
      sku: 'SKU-1002',
      quantity: 35,
    });

    expect(writeResult.kind).toBe('proposal');
    if (writeResult.kind !== 'proposal') {
      throw new Error('Expected proposal result');
    }

    // Target stock has NOT been mutated yet
    expect(stock.get('SKU-1002')).toBe(18);
    expect(writeResult.proposal.status).toBe('pending');
    expect(writeResult.proposal.submittedBy).toBe('agent-inventory');

    // Direct unapproved execution is blocked
    await expect(
      gate.execute(writeResult.proposal.id, async () => {
        stock.set('SKU-1002', 35);
      }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
    expect(stock.get('SKU-1002')).toBe(18);

    // Human approves, trusted executor runs write + read-back verification
    await gate.approve(writeResult.proposal.id, opsAlice, 'Approved inbound stock');
    await gate.execute(
      writeResult.proposal.id,
      async (proposal) => {
        const payload = proposal.payload as { sku: string; quantity: number };
        stock.set(payload.sku, payload.quantity);
        return { updated: payload.sku };
      },
      async (proposal) => {
        const payload = proposal.payload as { sku: string };
        return {
          observed: { [payload.sku]: { quantity: stock.get(payload.sku) } },
        };
      },
    );

    expect(stock.get('SKU-1002')).toBe(35);

    // AI client can inspect the finalized receipt via the scoped status tool
    const statusRes = await guard.invokeTool('tok-propose', 'approval_get_proposal', {
      proposalId: writeResult.proposal.id,
    });
    expect(statusRes.kind).toBe('read');
    if (statusRes.kind === 'read') {
      const snapshot = statusRes.data as ProposalStatusSnapshot;
      expect(snapshot.proposal.status).toBe('executed');
      expect(snapshot.receipt?.approvedBy).toBe('ops-alice');
      expect(snapshot.receipt?.verification.status).toBe('verified');
      expect(snapshot.auditTrail.map((e) => e.eventType)).toEqual([
        'proposal.created',
        'proposal.approved',
        'execution.started',
        'execution.succeeded',
        'verification.verified',
      ]);
    }
  });
});
