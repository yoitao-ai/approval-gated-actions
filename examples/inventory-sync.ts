import {
  ApprovalGate,
  InMemoryApprovalStore,
  SelfApprovalNotAllowedError,
  type Actor,
  type FieldDiff,
} from '../src/index.js';

interface InventorySnapshot {
  [sku: string]: {
    quantity: number;
    warehouse: string;
  };
}

interface InventorySyncPayload {
  merchant: string;
  updates: Record<string, { quantity: number; warehouse: string }>;
}

function formatDiffs(diffs: readonly FieldDiff[]): string {
  return diffs
    .map((diff) => `  - ${diff.path}: ${JSON.stringify(diff.before)} -> ${JSON.stringify(diff.after)}`)
    .join('\n');
}

async function main(): Promise<void> {
  // In-memory sandbox representing fictional merchant Northwind Supply's inventory ledger
  const sandboxInventory: InventorySnapshot = {
    'SKU-1001': { quantity: 42, warehouse: 'WEST-01' },
    'SKU-1002': { quantity: 18, warehouse: 'WEST-01' },
    'SKU-1003': { quantity: 75, warehouse: 'EAST-02' },
    'SKU-1004': { quantity: 12, warehouse: 'EAST-02' },
    'SKU-1005': { quantity: 64, warehouse: 'CENTRAL-01' },
    'SKU-1006': { quantity: 9, warehouse: 'CENTRAL-01' },
  };

  const agentInventory: Actor = {
    id: 'agent-inventory',
    type: 'agent',
    name: 'Inventory Reconciliation Agent',
  };
  const opsAlice: Actor = {
    id: 'ops-alice',
    type: 'human',
    name: 'Alice Chen',
    roles: ['inventory-approver'],
  };
  const opsBob: Actor = {
    id: 'ops-bob',
    type: 'human',
    name: 'Bob Patel',
    roles: ['inventory-approver'],
  };

  const store = new InMemoryApprovalStore();
  const gate = new ApprovalGate({
    store,
    isAuthorizedApprover: (actor) =>
      actor.type === 'human' && (actor.roles?.includes('inventory-approver') ?? false),
    defaultTtlMs: 15 * 60 * 1000,
  });

  console.log('=== Scenario 1: Approved 6-SKU Inventory Sync + Idempotency + Read-Back Verify ===\n');

  const beforeState: InventorySnapshot = structuredClone(sandboxInventory);
  const afterState: InventorySnapshot = {
    'SKU-1001': { quantity: 50, warehouse: 'WEST-01' },
    'SKU-1002': { quantity: 25, warehouse: 'WEST-01' },
    'SKU-1003': { quantity: 70, warehouse: 'EAST-02' },
    'SKU-1004': { quantity: 20, warehouse: 'EAST-02' },
    'SKU-1005': { quantity: 60, warehouse: 'CENTRAL-01' },
    'SKU-1006': { quantity: 15, warehouse: 'CENTRAL-01' },
  };

  const proposal = await gate.propose<InventorySyncPayload>({
    idempotencyKey: 'northwind-sync-2026-batch-01',
    actionType: 'inventory.batch_sync',
    targetResource: 'merchant:northwind-supply:inventory',
    summary: 'Reconcile 6 SKU stock counts for Northwind Supply after morning cycle count',
    payload: {
      merchant: 'Northwind Supply',
      updates: afterState,
    },
    beforeState,
    afterState,
    submittedBy: agentInventory,
  });

  console.log(`Created proposal ${proposal.id} (status: ${proposal.status})`);
  console.log(`Canonical payload SHA-256: ${proposal.payloadHash}`);
  console.log('Structured before/after diff:');
  console.log(formatDiffs(proposal.diff));

  // Self-approval must be rejected
  try {
    await gate.approve(proposal.id, agentInventory, 'Auto-approving own batch');
    throw new Error('Expected SelfApprovalNotAllowedError');
  } catch (error) {
    if (error instanceof SelfApprovalNotAllowedError) {
      console.log(`\nSelf-approval blocked as expected: ${error.message}`);
    } else {
      throw error;
    }
  }

  // Second reviewer approves
  const approved = await gate.approve(
    proposal.id,
    opsAlice,
    'Cycle count sheet #CC-408 verified against warehouse receipts.',
  );
  console.log(`Approved by ${approved.decision?.decidedBy} (status: ${approved.status})`);

  let writeInvocations = 0;
  const applySync = async (approvedProposal: { payload: InventorySyncPayload }) => {
    writeInvocations += 1;
    for (const [sku, target] of Object.entries(approvedProposal.payload.updates)) {
      sandboxInventory[sku] = { ...target };
    }
    return { updatedSkus: Object.keys(approvedProposal.payload.updates).length };
  };

  const readBackInventory = async () => ({
    observed: structuredClone(sandboxInventory),
  });

  // Execute concurrently and then retry sequentially to prove single write execution
  const [receipt, concurrentRetry] = await Promise.all([
    gate.execute(proposal.id, applySync, readBackInventory),
    gate.execute(proposal.id, applySync, readBackInventory),
  ]);
  const sequentialRetry = await gate.execute(proposal.id, applySync, readBackInventory);

  console.log(`\nUnderlying write invocations after 3 execute() calls: ${writeInvocations}`);
  console.log(
    `Receipt idempotency preserved: ${
      receipt.executedAt === concurrentRetry.executedAt &&
      receipt.executedAt === sequentialRetry.executedAt
    }`,
  );
  console.log(`Read-back verification status: ${receipt.verification.status}`);
  console.log('\nScenario 1 audit trail:');
  for (const event of receipt.auditTrail) {
    console.log(
      `  #${event.sequence} [${event.eventType}] actor=${event.actorId} at=${event.timestamp}`,
    );
  }

  console.log('\n=== Scenario 2: Target State Drift Detected by Read-Back Verifier ===\n');

  const driftBefore = structuredClone(sandboxInventory);
  const driftAfter: InventorySnapshot = {
    ...structuredClone(sandboxInventory),
    'SKU-1003': { quantity: 85, warehouse: 'EAST-02' },
    'SKU-1006': { quantity: 30, warehouse: 'CENTRAL-01' },
  };

  const driftProposal = await gate.propose<InventorySyncPayload>({
    idempotencyKey: 'northwind-sync-2026-batch-02',
    actionType: 'inventory.batch_sync',
    targetResource: 'merchant:northwind-supply:inventory',
    summary: 'Replenish SKU-1003 and SKU-1006 stock counts for Northwind Supply',
    payload: {
      merchant: 'Northwind Supply',
      updates: {
        'SKU-1003': { quantity: 85, warehouse: 'EAST-02' },
        'SKU-1006': { quantity: 30, warehouse: 'CENTRAL-01' },
      },
    },
    beforeState: driftBefore,
    afterState: driftAfter,
    submittedBy: agentInventory,
  });

  await gate.approve(driftProposal.id, opsBob, 'Approved afternoon replenishment update.');

  const driftReceipt = await gate.execute<InventorySyncPayload>(
    driftProposal.id,
    async (approvedProposal) => {
      for (const [sku, target] of Object.entries(approvedProposal.payload.updates)) {
        sandboxInventory[sku] = { ...target };
      }
      // Concurrent external fulfillment decrements SKU-1003 before read-back runs
      sandboxInventory['SKU-1003'] = { quantity: 81, warehouse: 'EAST-02' };
      return { updatedSkus: Object.keys(approvedProposal.payload.updates).length };
    },
    async () => ({
      observed: structuredClone(sandboxInventory),
    }),
  );

  console.log(`Drift proposal ${driftProposal.id} executed at ${driftReceipt.executedAt}`);
  console.log(`Read-back verification status: ${driftReceipt.verification.status}`);
  if (driftReceipt.verification.mismatches) {
    console.log('Detected read-back mismatches (expected -> observed):');
    console.log(formatDiffs(driftReceipt.verification.mismatches));
  }

  console.log('\nScenario 2 audit trail:');
  for (const event of driftReceipt.auditTrail) {
    console.log(
      `  #${event.sequence} [${event.eventType}] actor=${event.actorId} at=${event.timestamp}`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
