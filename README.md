# approval-gated-actions

[![CI](https://img.shields.io/github/actions/workflow/status/yoitao-ai/approval-gated-actions/ci.yml?branch=main&label=CI)](https://github.com/yoitao-ai/approval-gated-actions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-0B7A64.svg)](./LICENSE)

A lightweight, zero-runtime-dependency TypeScript reference library providing an approval gate, idempotency guard, read-back verifier, token-scoped MCP tool guard, and append-only audit trail for LLM agent and automation write actions, plus a small persistent agent loop ([Agent Harness](#agent-harness)) that plans, retries, replans, compacts its context and resumes after a crash.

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
npm run build && npm run demo:harness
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

## Agent Harness

`TaskRunner` is a small, persistent agent loop built on the gate. It asks a model for a plan, runs one step at a time, records what each step observed, and asks the model again when the plan runs out. Write steps go through `ApprovalGate`, so a write still needs a human approval of the exact payload, and a step whose write already executed gets the stored receipt back instead of a second tool call (the idempotency key is `taskId:stepId`).

The model sits behind a one-method interface, `LlmClient.complete({ purpose, system, prompt })`. The library ships `ScriptedLlmClient`, a deterministic stand-in used by the tests, the replay script and the timeline page, so the tests, the replay script and the timeline page run offline with no API key. Wrap your provider SDK behind `LlmClient` in the application layer; the core package keeps zero runtime dependencies.

```ts
import {
  ApprovalGate,
  JsonFileApprovalStore,
  JsonFileTaskStore,
  TaskRunner,
  type LlmClient,
} from 'approval-gated-actions';

const llm: LlmClient = { complete: async (req) => callYourModel(req.system, req.prompt) };

const runner = new TaskRunner({
  gate: new ApprovalGate({ store: new JsonFileApprovalStore('.state/approvals.json') }),
  store: new JsonFileTaskStore('.state/tasks'),
  llm,
  tools: [readStockTool, setStockTool], // ReadTool runs directly, WriteTool goes through the gate
  retry: { maxAttempts: 3, initialDelayMs: 200, multiplier: 2, maxDelayMs: 5_000 },
  maxReplans: 2,
  context: { maxChars: 4_000, keepRecent: 3 },
});

await runner.create('Apply the cycle count for SKU-1001', 'task-cycle-count');
let task = await runner.run('task-cycle-count'); // stops at 'awaiting_approval' for each write
// ...a reviewer calls gate.approve(proposalId, reviewer)...
task = await runner.run('task-cycle-count'); // continues; also the call to make after a crash
```

### Task and step states

```mermaid
stateDiagram-v2
    [*] --> running : create() then run()
    running --> running : plan or continue round adds steps
    running --> running : step succeeded, next step
    running --> awaiting_approval : write step proposal is pending
    awaiting_approval --> running : run() after the proposal is decided
    running --> running : step failed after retries, replan (replans < maxReplans)
    running --> running : process died, run() resumes from the last checkpoint
    running --> completed : model returns {"steps": []}
    running --> failed : replan limit used up, planning limit, invalid model reply, or write outcome unknown
```

```mermaid
stateDiagram-v2
    [*] --> pending : added by plan or replan
    pending --> running : read step
    pending --> awaiting_approval : write step, gate.propose()
    awaiting_approval --> running : proposal approved, gate.execute()
    awaiting_approval --> failed : rejected or expired
    running --> running : attempt threw, back off, retry
    running --> succeeded : tool returned (writes: read-back verified or skipped)
    running --> failed : retries exhausted, or read-back mismatch
    pending --> superseded : dropped by a replan
```

How the pieces fit:

- **Loop.** Model purposes are `plan`, `continue` (plan ran out, add steps or return none), `replan` and `summarize`. Replies are parsed as `{"steps":[{"tool","input","description"}]}`; a step that names a tool the runner does not have fails the task instead of running. `maxPlanRounds` caps plan plus continue rounds.
- **Persistence.** The whole task document (steps, counters, context, timeline) is saved after each transition through a `TaskStore`: `InMemoryTaskStore`, `JsonFileTaskStore` (one file per task, temp file + fsync + rename) or `PostgresTaskStore` (one JSONB row, table in `sql/schema.sql`). Each save must be exactly one version ahead of the stored one, otherwise it throws `TaskVersionConflictError`. For cross-process recovery the approval state must be durable too: `JsonFileApprovalStore` keeps the in-memory semantics and rewrites a JSON file after each mutation, or use `PostgresApprovalStore`.
- **Retry.** A failing tool call is retried with exponential backoff (`initialDelayMs * multiplier^(attempt-1)`, capped at `maxDelayMs`) up to `maxAttempts`. For writes, the retries run inside one `gate.execute()` call, so one approval covers all attempts of that step. A read-back mismatch is not retried, because the write already happened.
- **Replan.** When retries are exhausted (or a proposal is rejected or expires), the model gets the failure reason and the pending steps, and its reply replaces them. After `maxReplans` replans the next failure sets the task to `failed`, with the reason in `failureReason` and a `task.failed` timeline event.
- **Compaction.** Before each model call, if the verbatim history of finished steps is over `maxChars`, the older ones are passed to the `Summarizer` (by default the same `LlmClient` with purpose `summarize`) and the last `keepRecent` stay verbatim. Executed writes (proposal id, payload hash, approver, read-back status) and failure reasons are rendered from the step records into each prompt, so they do not depend on what the summary says. Compaction only changes the prompt; the stored steps and the timeline keep the full record.

### Crash recovery replay

`scripts/demo-harness.sh` runs a sample restock task (sandbox inventory file, scripted model, auto-approval by a sample reviewer), `kill -9`s the process after step-4's write and receipt are saved but before the task checkpoint, restarts it, and fails unless each SKU was written exactly once.

```bash
npm ci && npm run build
npm run demo:harness
```

Output from one run (full log: [docs/harness-crash-demo.log](./docs/harness-crash-demo.log)):

```text
#16 step.started step-4 tool="set_stock" replayed=false
#17 step.retry step-4 attempt=1 error="warehouse API timeout for SKU-1002" delayMs=50
#18 step.retry step-4 attempt=2 error="warehouse API timeout for SKU-1002" delayMs=100
PAUSED_BEFORE_CHECKPOINT step-4 (write and receipt saved, task checkpoint not saved)
process killed, exit code 137

== 3. State on disk after the crash
status=running steps=step-1:succeeded,step-2:succeeded,step-3:succeeded,step-4:running,step-5:pending
stock={"SKU-1001":50,"SKU-1002":20,"SKU-1003":31} writes=[{"sku":"SKU-1001","quantity":50},{"sku":"SKU-1002","quantity":20}]

== 4. Restart: the runner resumes from the last checkpoint
#19 task.resumed step-4 previousStatus="running"
#20 step.started step-4 tool="set_stock" replayed=true
#21 readback.checked step-4 status="verified"
#22 step.succeeded step-4 replayed=true
...
#29 step.failed step-5 attempts=3 reason="SKU-1003 target 75 exceeds bin capacity 60"
#30 context.compacted stepIds=["step-1","step-2","step-3"] beforeChars=580 afterChars=242
#31 replan.created step-5 round=1 supersededStepIds=[] stepIds=["step-6"]
...
== 5. Final check: one write per SKU
stock={"SKU-1001":50,"SKU-1002":20,"SKU-1003":60} writes=[{"sku":"SKU-1001","quantity":50},{"sku":"SKU-1002","quantity":20},{"sku":"SKU-1003","quantity":60}]
OK: crash after the step-4 write was recovered without a second write
```

On restart, step-4 is proposed again with the same idempotency key, the gate returns the proposal that already executed, and `gate.execute()` hands back its stored receipt without calling the tool.

### Timeline page

`ui/` is a separate React + TypeScript + Vite + Tailwind package (its dependencies do not touch the core library). It reads one task through a small `node:http` server and shows the plan, retries, replans, compaction, approvals and read-back results, with buttons to approve the pending write and to resume from the last checkpoint.

```bash
npm run build
(cd ui && npm ci && npm run build)
node dist/demo/harness-server.js .harness-state --static ui/dist   # http://127.0.0.1:4318
# or, with hot reload: run the server without --static, then `cd ui && npm run dev`
```

| Timeline overview | Failure, retries and replan | After resuming from a checkpoint |
| --- | --- | --- |
| ![Timeline overview](./docs/images/timeline-overview.png) | ![Failure and replan](./docs/images/timeline-failure-replan.png) | ![After resume](./docs/images/timeline-after-resume.png) |

The third screenshot was taken on a task killed with `kill -9` before step-4's checkpoint: after **Resume from checkpoint**, step-4 completes from its saved receipt, the sandbox still shows one write for SKU-1002, and the run stops at step-5's approval.

### Covered by tests

| Behavior | Test |
| --- | --- |
| Plan, read, pause for approval, write, observe, continue; gate audit trail per write | `tests/harness/loop.test.ts` |
| Rejected proposal fails the step and triggers a replan with no write | `tests/harness/loop.test.ts` |
| Unknown tool in a model reply and the plan-round limit fail the task with `task.failed` | `tests/harness/loop.test.ts` |
| Retry count, backoff delays and cap; one approval for all attempts of a write | `tests/harness/retry-replan.test.ts` |
| Replan replaces pending steps and sees the failure reason; replan limit sets `failed` and writes `task.failed` | `tests/harness/retry-replan.test.ts` |
| Read-back mismatch is not retried | `tests/harness/retry-replan.test.ts` |
| Crash between executed write and checkpoint resumes without a second write (in-process and real `SIGKILL`) | `tests/harness/recovery.test.ts` |
| Checkpointed steps are not run again after a crash | `tests/harness/recovery.test.ts` |
| A proposal left `executing` by a dead run fails the task instead of writing or replanning | `tests/harness/recovery.test.ts` |
| Compaction with a lossy summarizer keeps the write hashes, the failure reasons and the last N steps; timeline is untouched | `tests/harness/compaction.test.ts` |
| Default summarizer uses the injected model and chains the previous summary | `tests/harness/compaction.test.ts` |
| Version check on all three task stores; JSON approval store reload; task id path check | `tests/harness/stores.test.ts` |
| Timeline server resume and approve endpoints; static files stay inside their root | `tests/harness/server.test.ts` |

### Not covered, by design or not yet

- **One step at a time.** No parallel steps and no step dependencies beyond list order.
- **No distributed lock.** Run one runner per task. The version check rejects a stale writer; in PostgreSQL it is atomic, in `JsonFileTaskStore` it is read-then-write and does not stop two processes saving at the same instant.
- **Crash inside a write.** If the process dies while a tool's `apply()` runs, the proposal stays `executing` and the next run fails the task with "write outcome unknown". Reconciling the target (read it, then decide) is left to an operator; the harness does not guess.
- **All tool errors are retried.** There is no retryable/permanent classification yet.
- **Character budget, not tokens.** `maxChars` is a proxy; there is no tokenizer.
- **Summaries are not checked.** The facts block is what the harness guarantees to keep; the summary text is whatever the summarizer returns.
- **Stable write intents.** On resume, `propose()` must produce the same payload, target and `afterState` for the same input, or the gate raises `IdempotencyConflictError` and the step fails.
- **Model output.** Only `ScriptedLlmClient` ships. Prompts have not been tuned against a hosted model, and the number of steps per reply is not capped (only rounds are).
- **Storage.** `PostgresTaskStore` is tested against a fake query adapter, not a live PostgreSQL. `JsonFileApprovalStore` rewrites one file per mutation and is meant for a single local process.
- **Timeline page.** Local only, no authentication, and the server drives the sample task only.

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
