import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ApprovalGate } from '../gate.js';
import { TaskRunner } from '../harness/runner.js';
import { ScriptedLlmClient, type ScriptedReply } from '../harness/scripted-llm.js';
import { JsonFileTaskStore } from '../harness/task-stores.js';
import type { HarnessTool, LlmRequest, TaskState, TaskStore } from '../harness/types.js';
import { JsonFileApprovalStore, readJson, writeJsonAtomic } from '../stores/json-file.js';
import type { Actor } from '../types.js';

// Sample restock task against a sandbox inventory file. All SKUs and numbers are made up.
export const TASK_ID = 'task-restock';
export const REVIEWER: Actor = { id: 'ops-reviewer', type: 'human', name: 'Ops reviewer' };

export interface SandboxInventory {
  stock: Record<string, number>;
  binCapacity: Record<string, number>;
  /** Remaining injected transient failures per SKU (the sandbox "warehouse API timeout"). */
  flaky: Record<string, number>;
  /** Every accepted write, in order. A duplicate write would show up here twice. */
  writes: Array<{ sku: string; quantity: number }>;
}

const targetPath = (dir: string): string => join(dir, 'sandbox-inventory.json');
export const readInventory = (dir: string): SandboxInventory => readJson<SandboxInventory>(targetPath(dir))!;

function sandboxTools(dir: string): HarnessTool[] {
  return [
    {
      kind: 'read',
      name: 'read_stock',
      description: 'Read on-hand quantity and bin capacity for one SKU. Input: {"sku": string}.',
      run(input) {
        const sku = String(input.sku);
        const inv = readInventory(dir);
        if (!(sku in inv.stock)) throw new Error(`unknown SKU ${sku}`);
        return { sku, quantity: inv.stock[sku], binCapacity: inv.binCapacity[sku] };
      },
    },
    {
      kind: 'write',
      name: 'set_stock',
      description: 'Set on-hand quantity for one SKU. Input: {"sku": string, "quantity": number}.',
      propose(input) {
        const sku = String(input.sku);
        const quantity = Number(input.quantity);
        const before = readInventory(dir).stock[sku];
        return {
          actionType: 'inventory.set_quantity',
          targetResource: `sandbox:sku:${sku}`,
          summary: `Set ${sku} from ${before} to ${quantity}`,
          payload: { sku, quantity },
          beforeState: { [sku]: { quantity: before } },
          afterState: { [sku]: { quantity } },
        };
      },
      apply(payload) {
        const sku = String(payload.sku);
        const quantity = Number(payload.quantity);
        const inv = readInventory(dir);
        if ((inv.flaky[sku] ?? 0) > 0) {
          inv.flaky[sku] = (inv.flaky[sku] ?? 0) - 1;
          writeJsonAtomic(targetPath(dir), inv);
          throw new Error(`warehouse API timeout for ${sku}`);
        }
        const capacity = inv.binCapacity[sku] ?? 0;
        if (quantity > capacity) throw new Error(`${sku} target ${quantity} exceeds bin capacity ${capacity}`);
        inv.stock[sku] = quantity;
        inv.writes.push({ sku, quantity });
        writeJsonAtomic(targetPath(dir), inv);
        return { sku, quantity };
      },
      readBack(payload) {
        const sku = String(payload.sku);
        return { observed: { [sku]: { quantity: readInventory(dir).stock[sku] } } };
      },
    },
  ];
}

const step = (tool: string, input: Record<string, unknown>, description: string) => ({ tool, input, description });

/** Deterministic stand-in for a planning model; reacts to failure text in the prompt. */
export function sampleModel(request: LlmRequest): ScriptedReply {
  switch (request.purpose) {
    case 'plan':
      return {
        steps: [
          step('read_stock', { sku: 'SKU-1001' }, 'Check current SKU-1001 stock'),
          step('set_stock', { sku: 'SKU-1001', quantity: 50 }, 'Apply cycle count for SKU-1001'),
          step('read_stock', { sku: 'SKU-1002' }, 'Check current SKU-1002 stock'),
          step('set_stock', { sku: 'SKU-1002', quantity: 20 }, 'Apply cycle count for SKU-1002'),
          step('set_stock', { sku: 'SKU-1003', quantity: 75 }, 'Apply cycle count for SKU-1003'),
        ],
      };
    case 'replan': {
      const capacity = /SKU-1003 target \d+ exceeds bin capacity (\d+)/.exec(request.prompt);
      return capacity
        ? { steps: [step('set_stock', { sku: 'SKU-1003', quantity: Number(capacity[1]) }, 'Cap SKU-1003 at bin capacity')] }
        : { steps: [] };
    }
    case 'continue':
      return { steps: [] };
    case 'summarize': {
      const lines = request.prompt.split('\n').filter((line) => line.startsWith('- step-'));
      const outcomes = lines.map((line) => {
        const [, id, tool, input, status] = /^- (step-\d+) (\S+) (\{.*?\}) -> (\w+)/.exec(line) ?? [];
        return `${id} ${tool} ${input} ${status}`;
      });
      const previous = /^Previous summary: (.*)$/m.exec(request.prompt)?.[1];
      return [previous && previous !== 'none' ? previous : '', `Earlier steps: ${outcomes.join('; ')}.`].join(' ').trim();
    }
  }
}

export interface Scenario {
  readonly gate: ApprovalGate;
  readonly runner: TaskRunner;
  readonly store: TaskStore;
  readonly llm: ScriptedLlmClient;
  /** Approves every proposal the task is currently waiting on; returns the proposal ids. */
  approvePending(reviewer?: Actor): Promise<string[]>;
}

export function openScenario(dir: string, wrapStore: (store: TaskStore) => TaskStore = (store) => store): Scenario {
  const gate = new ApprovalGate({ store: new JsonFileApprovalStore(join(dir, 'approvals.json')) });
  const store = wrapStore(new JsonFileTaskStore(join(dir, 'tasks')));
  const llm = new ScriptedLlmClient(sampleModel);
  const runner = new TaskRunner({
    gate,
    store,
    llm,
    tools: sandboxTools(dir),
    retry: { maxAttempts: 3, initialDelayMs: 50, multiplier: 2, maxDelayMs: 200 },
    maxReplans: 1,
    context: { maxChars: 500, keepRecent: 2 },
  });
  return {
    gate,
    runner,
    store,
    llm,
    async approvePending(reviewer = REVIEWER) {
      const task = await store.load(TASK_ID);
      const waiting = new Set(task?.steps.filter((s) => s.status === 'awaiting_approval').map((s) => s.id));
      const ids = (task?.events ?? [])
        .filter((e) => e.type === 'approval.requested' && e.stepId !== undefined && waiting.has(e.stepId))
        .map((e) => String(e.detail?.proposalId));
      for (const id of ids) {
        if ((await gate.getProposal(id))?.status === 'pending') await gate.approve(id, reviewer, 'Matches cycle count sheet');
      }
      return ids;
    },
  };
}

export async function initScenario(dir: string): Promise<TaskState> {
  if (existsSync(targetPath(dir))) throw new Error(`Sample state already exists in ${dir}`);
  const inventory: SandboxInventory = {
    stock: { 'SKU-1001': 42, 'SKU-1002': 18, 'SKU-1003': 31 },
    binCapacity: { 'SKU-1001': 80, 'SKU-1002': 40, 'SKU-1003': 60 },
    flaky: { 'SKU-1002': 2 },
    writes: [],
  };
  writeJsonAtomic(targetPath(dir), inventory);
  return openScenario(dir).runner.create('Apply the cycle count: SKU-1001=50, SKU-1002=20, SKU-1003=75', TASK_ID);
}
