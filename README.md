# approval-gated-actions

[![CI](https://img.shields.io/github/actions/workflow/status/yoitao-ai/approval-gated-actions/ci.yml?branch=main&label=CI)](https://github.com/yoitao-ai/approval-gated-actions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-0B7A64.svg)](./LICENSE)

A lightweight, zero-runtime-dependency TypeScript reference library providing an approval gate, idempotency guard, read-back verifier, token-scoped MCP tool guard, and append-only audit trail for LLM agent and automation write actions.

> **Reference implementation — not published to npm.** Clone this repository to run the test suite and examples, or embed and adapt the source directly in your project.

## Why This Exists

When an LLM agent or automated workflow mutates an operational system (inventory ledgers, billing records, fulfillment queues, or catalog entries), four failure modes recur in production:

1. **Unreviewed side effects**: Tool calls execute directly before a human reviewer inspects the exact `before -> after` diff.
2. **Duplicate execution under retries**: Network timeouts, queue redeliveries, or parallel tool invocations replay the same mutation twice.
3. **Post-approval drift or tampering**: The payload executed later differs from what was approved, or concurrent writes leave the target system in a different state than expected.
4. **Missing provenance**: Post-incident review lacks an append-only, ordered trail linking who proposed a change, who approved it, what hash was executed, and what the target system contained afterward.

`approval-gated-actions` isolates these invariants behind a small, framework-agnostic state machine and storage contract.

## State Machine

```mermaid
stateDiagram-v2
    [*] --> pending : propose()
    pending --> approved : approve() [authorized reviewer, actor != submitter]
    pending --> rejected : reject() [authorized reviewer, non-empty reason]
    pending --> expired : TTL elapsed
    approved --> expired : TTL elapsed before execution
    approved --> executing : execute() [atomic claim + SHA-256 payload match]
    executing --> executed : write succeeded + read-back verification recorded
    executing --> failed : executor threw error
    executed --> executed : repeat execute() returns cached immutable receipt
```

## Core Behaviors (Covered by Tests)

- **Strict approval gating**: `execute()` blocks `pending`, `rejected`, `expired`, and `failed` proposals with typed errors (`ApprovalRequiredError`, `ProposalExpiredError`).
- **Separation of duties**: Self-approval (`actor.id === proposal.submittedBy`) throws `SelfApprovalNotAllowedError`; unauthorized reviewers throw `UnauthorizedApproverError`; empty rejection reasons throw `RejectionReasonRequiredError`.
- **Canonical SHA-256 integrity**: Payloads are canonically serialized with sorted nested keys (`computePayloadHash`) at proposal time and re-verified before invoking the executor (`PayloadHashMismatchError`).
- **Idempotency & single execution**: Re-submitting an `idempotencyKey` with an equivalent payload returns the existing proposal; submitting an altered payload throws `IdempotencyConflictError`. Execution claiming is designed so sequential retries and concurrent `Promise.all([gate.execute(...), gate.execute(...)])` calls invoke the underlying writer once and return the same frozen `ExecutionReceipt`.
- **Read-back verification**: An optional post-write `verifier` reads target state back and compares expected `afterState` fields against observed values, recording `verified`, `mismatch` (with exact differing `FieldDiff[]` paths), or `skipped`.
- **Append-only audit trail**: State transitions append monotonically sequenced, frozen `AuditEvent` entries (`proposal.created` -> `proposal.approved` -> `execution.started` -> `execution.succeeded` -> `verification.*`).

## Quick Start

Requires Node.js `>=20`.

```bash
git clone https://github.com/yoitao-ai/approval-gated-actions.git
cd approval-gated-actions
npm install
npm test
npm run example:inventory
npm run example:mcp
```

Additional verification scripts:

```bash
npm run typecheck
npm run build
```

## Minimal API Usage

```ts
import {
  ApprovalGate,
  InMemoryApprovalStore,
  type Actor,
} from 'approval-gated-actions';

const gate = new ApprovalGate({
  store: new InMemoryApprovalStore(),
  isAuthorizedApprover: (actor) =>
    actor.type === 'human' && (actor.roles?.includes('inventory-approver') ?? false),
  defaultTtlMs: 15 * 60 * 1000,
});

const agent: Actor = { id: 'agent-inventory', type: 'agent' };
const reviewer: Actor = {
  id: 'ops-alice',
  type: 'human',
  roles: ['inventory-approver'],
};

// 1. Agent submits a proposal with structured before/after state
const proposal = await gate.propose({
  idempotencyKey: 'northwind-sku-1001-2026-batch-01',
  actionType: 'inventory.adjust_quantity',
  targetResource: 'merchant:northwind-supply:sku:SKU-1001',
  summary: 'Adjust SKU-1001 stock from 42 to 50',
  payload: { merchant: 'Northwind Supply', sku: 'SKU-1001', quantity: 50 },
  beforeState: { 'SKU-1001': { quantity: 42 } },
  afterState: { 'SKU-1001': { quantity: 50 } },
  submittedBy: agent,
});

// 2. Human reviewer approves after inspecting proposal.diff
await gate.approve(proposal.id, reviewer, 'Verified against warehouse cycle count');

// 3. Trusted worker executes once and verifies read-back state
const receipt = await gate.execute(
  proposal.id,
  async (approved) => {
    // Apply write to target system using approved.payload
    return { updatedSku: approved.payload.sku };
  },
  async () => {
    // Read target system back and compare against proposal.afterState
    return { observed: { 'SKU-1001': { quantity: 50 } } };
  },
);

console.log(receipt.verification.status); // 'verified'
console.log(receipt.auditTrail.map((event) => event.eventType));
```

## Token-Scoped MCP Tool Guard

`createApprovalMcpGuard` enforces least-privilege tool exposure for external AI clients connecting over MCP or similar tool protocols:

- `listTools(token)` returns only tools whose `requiredScopes` are satisfied by the token.
- `read` tools run directly with audit logging.
- `write` tools cannot register a direct execution handler; they map inputs into `ApprovalGate.propose()`, returning a `pending` proposal without mutating target state.

```ts
import { ApprovalGate, createApprovalMcpGuard } from 'approval-gated-actions';

const gate = new ApprovalGate();

const guard = createApprovalMcpGuard({
  gate,
  resolveToken: (token) => tokenDirectory.get(token) ?? null,
  statusTool: {
    enabled: true,
    name: 'approval_get_proposal',
    requiredScopes: ['inventory:read'],
  },
});

guard.registerReadTool({
  name: 'inventory_read_stock',
  kind: 'read',
  description: 'Read current stock levels.',
  requiredScopes: ['inventory:read'],
  handler: async (input) => readFromSandbox(input),
});

guard.registerWriteTool({
  name: 'inventory_propose_adjustment',
  kind: 'write',
  description: 'Submit an approval-gated stock adjustment proposal.',
  requiredScopes: ['inventory:propose'],
  buildProposal: async (input) => ({
    idempotencyKey: String(input.idempotencyKey),
    actionType: 'inventory.adjust_quantity',
    targetResource: `sku:${String(input.sku)}`,
    summary: `Adjust ${String(input.sku)} quantity`,
    payload: input,
    afterState: { [String(input.sku)]: { quantity: input.newQuantity } },
  }),
});
```

See [examples/inventory-sync.ts](./examples/inventory-sync.ts) and [examples/mcp-tool-guard.ts](./examples/mcp-tool-guard.ts) for complete runnable workflows using fictional data (`Northwind Supply`, `SKU-1001`..`SKU-1006`) inside an in-memory sandbox.

## Synthetic Sales Approval Demo

A self-contained CLI demo with two synthetic sales rows (`sale-001`, `sale-002`; all customers and amounts are made up). It shows per-row approval bound to a content hash, intent recorded before the write, read-back before and after the write, and recovery after a real `SIGKILL` between the target write and the receipt — without a duplicate write. The "target system" is a local JSON file; there are no network calls.

```bash
npm ci
npm run build
npm run demo:sales:replay   # deterministic scenario incl. a real kill -9; exits non-zero on any mismatch
npm run verify:clean        # optional: fresh temp copy -> npm ci -> typecheck -> test -> build -> replay -> pack -> install tarball
```

Details and limitations (in Chinese): [`docs/SALES_DEMO.md`](./docs/SALES_DEMO.md).

## PostgreSQL Reference Store

`PostgresApprovalStore` pairs with [sql/schema.sql](./sql/schema.sql) and accepts a minimal `PgQueryable` adapter (`query(sql, params)` plus optional `transaction(fn)`), keeping the core package free of database driver lock-in:

- `approval_proposals` enforces `UNIQUE (idempotency_key)`, a `CHECK` constraint on `status`, and a 64-character lowercase hex `payload_hash` check.
- `approval_audit_events` enforces `UNIQUE (proposal_id, sequence)`, `ON DELETE RESTRICT`, and a `BEFORE UPDATE OR DELETE` trigger that rejects mutation of recorded audit events.
- `claimExecution()` uses `SELECT ... FOR UPDATE` and conditional `UPDATE ... WHERE status = 'approved' RETURNING *` inside transactions so competing workers do not execute the same approved proposal concurrently.

## Design Trade-Offs & Scope

- **Reference library, not a hosted control plane**: Intentionally omits a web approval UI, authentication server, and notification transport so teams can embed the gate into existing Slack/ticket/admin workflows.
- **Zero runtime dependencies**: Core hashing relies solely on `node:crypto`. Drivers such as `pg` or MCP transport SDKs stay in the caller's application layer.
- **At-most-once claim vs. crash recovery**: Once `claimExecution()` transitions a proposal to `executing`, a hard process crash mid-write leaves the proposal in `executing` rather than automatically retrying an uncertain external side effect. Operators should reconcile target state before issuing a new proposal with a fresh `idempotencyKey`.
- **In-memory vs. PostgreSQL stores**: `InMemoryApprovalStore` provides fast, concurrency-safe execution for unit tests and single-process sandboxes; `PostgresApprovalStore` is intended for multi-instance production deployments where durable state and row-level locking are required.

## License

MIT — see [LICENSE](./LICENSE).
