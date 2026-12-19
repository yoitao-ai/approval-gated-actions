import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalGate,
  InMemoryTaskStore,
  JsonFileApprovalStore,
  JsonFileTaskStore,
  PostgresTaskStore,
  TaskVersionConflictError,
  type PgQueryable,
  type TaskState,
  type TaskStore,
} from '../../src/index.js';

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'harness-store-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function task(version: number): TaskState {
  return {
    id: 'task-1', goal: 'g', status: 'running', version, createdAt: 't', updatedAt: 't',
    steps: [], nextStepNumber: 1, planRounds: 0, replans: 0, context: { compactedStepIds: [] }, events: [],
  };
}

/** Just enough of PostgreSQL for the three statements PostgresTaskStore issues. */
class FakePg implements PgQueryable {
  readonly rows = new Map<string, { version: number; state: string }>();
  async query<TRow>(sql: string, params: readonly unknown[] = []) {
    const [id, version, , state] = params as [string, number, string, string];
    if (sql.startsWith('SELECT')) {
      const row = this.rows.get(id);
      return { rows: (row ? [{ state: JSON.parse(row.state) }] : []) as TRow[], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('INSERT')) {
      if (this.rows.has(id)) return { rows: [], rowCount: 0 };
      this.rows.set(id, { version, state });
      return { rows: [], rowCount: 1 };
    }
    const row = this.rows.get(id);
    if (!row || row.version !== version - 1) return { rows: [], rowCount: 0 };
    this.rows.set(id, { version, state });
    return { rows: [], rowCount: 1 };
  }
}

const stores: Array<[string, () => TaskStore]> = [
  ['InMemoryTaskStore', () => new InMemoryTaskStore()],
  ['JsonFileTaskStore', () => new JsonFileTaskStore(tempDir())],
  ['PostgresTaskStore', () => new PostgresTaskStore(new FakePg())],
];

describe.each(stores)('%s', (_name, make) => {
  it('round-trips state and rejects a stale or skipped version', async () => {
    const store = make();
    expect(await store.load('task-1')).toBeNull();
    await store.save(task(1));
    await store.save({ ...task(2), status: 'awaiting_approval' });
    expect(await store.load('task-1')).toMatchObject({ version: 2, status: 'awaiting_approval' });
    await expect(store.save(task(2))).rejects.toBeInstanceOf(TaskVersionConflictError);
    await expect(store.save(task(4))).rejects.toBeInstanceOf(TaskVersionConflictError);
    await expect(store.save(task(1))).rejects.toBeInstanceOf(TaskVersionConflictError);
    expect((await store.load('task-1'))?.version).toBe(2);
  });
});

describe('JsonFileTaskStore', () => {
  it('rejects task ids that could escape the directory', async () => {
    const store = new JsonFileTaskStore(tempDir());
    await expect(store.load('../etc/passwd')).rejects.toThrow(TypeError);
  });
});

describe('JsonFileApprovalStore', () => {
  it('reloads proposals, receipts and audit trail in a new instance', async () => {
    const path = join(tempDir(), 'approvals.json');
    const gate = new ApprovalGate({ store: new JsonFileApprovalStore(path) });
    const proposal = await gate.propose({
      idempotencyKey: 'k1', actionType: 'kv.set', targetResource: 'kv:a', summary: 'set a',
      payload: { a: 1 }, submittedBy: 'agent-1',
    });
    await gate.approve(proposal.id, { id: 'human-1', type: 'human' });
    let writes = 0;
    const receipt = await gate.execute(proposal.id, () => { writes += 1; return 'ok'; });

    const reopened = new ApprovalGate({ store: new JsonFileApprovalStore(path) });
    const again = await reopened.propose({
      idempotencyKey: 'k1', actionType: 'kv.set', targetResource: 'kv:a', summary: 'set a',
      payload: { a: 1 }, submittedBy: 'agent-1',
    });
    expect(again.id).toBe(proposal.id);
    expect(await reopened.execute(proposal.id, () => { writes += 1; return 'again'; })).toEqual(receipt);
    expect(writes).toBe(1);
    expect((await reopened.getAuditTrail(proposal.id)).map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(1);
  });

  it('starts empty when the file does not exist and fails loudly on a corrupt file', () => {
    const dir = tempDir();
    expect(() => new JsonFileApprovalStore(join(dir, 'missing.json'))).not.toThrow();
    writeFileSync(join(dir, 'bad.json'), '{not json');
    expect(() => new JsonFileApprovalStore(join(dir, 'bad.json'))).toThrow(SyntaxError);
  });
});
