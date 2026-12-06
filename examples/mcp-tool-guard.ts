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

interface StockRecord {
  sku: string;
  quantity: number;
  warehouse: string;
}

interface AdjustStockInput {
  idempotencyKey: string;
  sku: string;
  newQuantity: number;
  reason: string;
}

interface AdjustStockPayload {
  merchant: string;
  sku: string;
  previousQuantity: number;
  newQuantity: number;
  reason: string;
}

async function main(): Promise<void> {
  // In-memory sandbox stock table for fictional merchant Northwind Supply
  const sandboxStock = new Map<string, StockRecord>([
    ['SKU-1001', { sku: 'SKU-1001', quantity: 42, warehouse: 'WEST-01' }],
    ['SKU-1002', { sku: 'SKU-1002', quantity: 18, warehouse: 'WEST-01' }],
    ['SKU-1003', { sku: 'SKU-1003', quantity: 75, warehouse: 'EAST-02' }],
  ]);

  const opsAlice: Actor = {
    id: 'ops-alice',
    type: 'human',
    name: 'Alice Chen',
    roles: ['inventory-approver'],
  };

  // Fictional scoped tokens issued to external AI clients
  const tokenDirectory = new Map<string, ScopedTokenPrincipal>([
    [
      'tok-sandbox-reader-01',
      {
        tokenId: 'tok_reader_01',
        actor: { id: 'agent-reader', type: 'agent', name: 'Catalog Reader Agent' },
        scopes: ['inventory:read'],
      },
    ],
    [
      'tok-sandbox-inventory-02',
      {
        tokenId: 'tok_inventory_02',
        actor: { id: 'agent-inventory', type: 'agent', name: 'Inventory Planner Agent' },
        scopes: ['inventory:read', 'inventory:propose'],
      },
    ],
  ]);

  const gate = new ApprovalGate({
    store: new InMemoryApprovalStore(),
    isAuthorizedApprover: (actor) =>
      actor.type === 'human' && (actor.roles?.includes('inventory-approver') ?? false),
  });

  const mcpGuard = createApprovalMcpGuard({
    gate,
    resolveToken: (token) => tokenDirectory.get(token) ?? null,
    statusTool: {
      enabled: true,
      name: 'approval_get_proposal',
      requiredScopes: ['inventory:read'],
    },
  });

  mcpGuard.registerReadTool<{ sku?: string }, StockRecord[]>({
    name: 'inventory_read_stock',
    kind: 'read',
    description: 'Read current stock levels from Northwind Supply.',
    requiredScopes: ['inventory:read'],
    inputSchema: {
      type: 'object',
      properties: { sku: { type: 'string' } },
    },
    handler: (input) => {
      if (input.sku) {
        const record = sandboxStock.get(input.sku);
        return record ? [{ ...record }] : [];
      }
      return Array.from(sandboxStock.values(), (record) => ({ ...record }));
    },
  });

  mcpGuard.registerWriteTool<AdjustStockInput, AdjustStockPayload>({
    name: 'inventory_propose_adjustment',
    kind: 'write',
    description: 'Submit an approval-gated proposal to adjust quantity for a SKU.',
    requiredScopes: ['inventory:propose'],
    inputSchema: {
      type: 'object',
      properties: {
        idempotencyKey: { type: 'string' },
        sku: { type: 'string' },
        newQuantity: { type: 'number' },
        reason: { type: 'string' },
      },
      required: ['idempotencyKey', 'sku', 'newQuantity', 'reason'],
    },
    buildProposal: (input) => {
      const current = sandboxStock.get(input.sku);
      if (!current) {
        throw new Error(`Unknown SKU: ${input.sku}`);
      }
      return {
        idempotencyKey: input.idempotencyKey,
        actionType: 'inventory.adjust_quantity',
        targetResource: `merchant:northwind-supply:sku:${input.sku}`,
        summary: `Adjust ${input.sku} from ${current.quantity} to ${input.newQuantity} (${input.reason})`,
        payload: {
          merchant: 'Northwind Supply',
          sku: input.sku,
          previousQuantity: current.quantity,
          newQuantity: input.newQuantity,
          reason: input.reason,
        },
        beforeState: { [input.sku]: { quantity: current.quantity } },
        afterState: { [input.sku]: { quantity: input.newQuantity } },
      };
    },
  });

  console.log('=== Step 1: Compare Tool Visibility Across Scoped Tokens ===\n');

  const readerTools = await mcpGuard.listTools('tok-sandbox-reader-01');
  const plannerTools = await mcpGuard.listTools('tok-sandbox-inventory-02');

  console.log(
    `Read-only token visible tools: [${readerTools.map((t) => `${t.name} (${t.kind})`).join(', ')}]`,
  );
  console.log(
    `Planner token visible tools:   [${plannerTools.map((t) => `${t.name} (${t.kind})`).join(', ')}]`,
  );

  // Read-only client cannot invoke write proposal tool
  try {
    await mcpGuard.invokeTool('tok-sandbox-reader-01', 'inventory_propose_adjustment', {
      idempotencyKey: 'unauthorized-attempt-01',
      sku: 'SKU-1002',
      newQuantity: 40,
      reason: 'Unauthorized attempt',
    });
    throw new Error('Expected UnauthorizedScopeError');
  } catch (error) {
    if (error instanceof UnauthorizedScopeError) {
      console.log(`\nScope check blocked read-only token: ${error.message}`);
    } else {
      throw error;
    }
  }

  console.log('\n=== Step 2: External AI Client Reads Stock & Submits Write Proposal ===\n');

  const readResult = await mcpGuard.invokeTool('tok-sandbox-inventory-02', 'inventory_read_stock', {
    sku: 'SKU-1002',
  });
  console.log('Read result:', JSON.stringify(readResult));

  const proposeResult = await mcpGuard.invokeTool(
    'tok-sandbox-inventory-02',
    'inventory_propose_adjustment',
    {
      idempotencyKey: 'mcp-northwind-sku-1002-adj-01',
      sku: 'SKU-1002',
      newQuantity: 35,
      reason: 'Inbound shipment #PO-9012 received at WEST-01',
    },
  );

  if (proposeResult.kind !== 'proposal') {
    throw new Error('Expected proposal result from write tool.');
  }

  const proposal = proposeResult.proposal;
  console.log(`Write tool routed to ApprovalGate -> proposal ${proposal.id} (${proposal.status})`);
  console.log(
    `Sandbox stock for SKU-1002 is still unchanged: ${sandboxStock.get('SKU-1002')?.quantity}`,
  );

  console.log('\n=== Step 3: Direct Unapproved Execution Is Blocked ===\n');

  const executeAdjustment = async (approvedProposal: { payload: AdjustStockPayload }) => {
    const existing = sandboxStock.get(approvedProposal.payload.sku);
    if (!existing) {
      throw new Error(`Missing SKU ${approvedProposal.payload.sku}`);
    }
    sandboxStock.set(approvedProposal.payload.sku, {
      ...existing,
      quantity: approvedProposal.payload.newQuantity,
    });
    return { sku: existing.sku, appliedQuantity: approvedProposal.payload.newQuantity };
  };

  try {
    await gate.execute(proposal.id, executeAdjustment);
    throw new Error('Expected ApprovalRequiredError');
  } catch (error) {
    if (error instanceof ApprovalRequiredError) {
      console.log(`Blocked before approval: ${error.message}`);
    } else {
      throw error;
    }
  }

  console.log('\n=== Step 4: Human Operator Approves & Trusted Worker Executes ===\n');

  await gate.approve(proposal.id, opsAlice, 'Verified PO-9012 packing slip.');

  const receipt = await gate.execute(
    proposal.id,
    executeAdjustment,
    async (approvedProposal) => {
      const current = sandboxStock.get(approvedProposal.payload.sku);
      return {
        observed: {
          [approvedProposal.payload.sku]: {
            quantity: current?.quantity,
          },
        },
      };
    },
  );

  console.log(`Executed proposal ${receipt.proposalId} (approvedBy: ${receipt.approvedBy})`);
  console.log(`Read-back verification: ${receipt.verification.status}`);
  console.log(`Sandbox stock for SKU-1002 is now: ${sandboxStock.get('SKU-1002')?.quantity}`);

  console.log('\n=== Step 5: External AI Client Inspects Final Receipt via MCP ===\n');

  const statusResult = await mcpGuard.invokeTool(
    'tok-sandbox-inventory-02',
    'approval_get_proposal',
    { proposalId: proposal.id },
  );

  if (statusResult.kind !== 'read') {
    throw new Error('Expected read result from approval_get_proposal.');
  }

  const snapshot = statusResult.data as ProposalStatusSnapshot;
  console.log(
    JSON.stringify(
      {
        proposalId: snapshot.proposal.id,
        status: snapshot.proposal.status,
        approvedBy: snapshot.receipt?.approvedBy,
        executedAt: snapshot.receipt?.executedAt,
        verification: snapshot.receipt?.verification.status,
        auditEvents: snapshot.auditTrail.map((e) => `#${e.sequence}:${e.eventType}`),
      },
      null,
      2,
    ),
  );

  console.log('\nMCP Guard Audit Log:');
  for (const entry of mcpGuard.getAuditLog()) {
    console.log(
      `  #${entry.sequence} [${entry.eventType}] tool=${entry.toolName} actor=${entry.actorId ?? 'anonymous'}`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
