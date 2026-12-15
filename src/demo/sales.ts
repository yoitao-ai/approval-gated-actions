import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computePayloadHash } from '../hash.js';

// 本演示只支持单进程顺序操作；目标系统与本地记录是两个独立文件。
export interface SalesAction {
  id: string;
  type: 'sales.create_order';
  customer: string;
  item: string;
  quantity: number;
  amountCents: number;
}
interface Row {
  action: SalesAction;
  hash: string;
  approval?: { reviewer: string; hash: string };
  intent?: { hash: string };
  receipt?: { hash: string };
}
interface Event { type: string; actionId: string; detail?: string }
interface Journal { version: 1; rows: Row[]; events: Event[] }
interface TargetRecord { action: SalesAction; hash: string; writes: number }
type Target = Record<string, TargetRecord>;
export type ReadResult = { status: 'found'; record: TargetRecord } | { status: 'absent' } | { status: 'unknown' };
export interface Executor {
  read(actionId: string): ReadResult;
  write(action: SalesAction, hash: string): void;
}

function save(path: string, value: unknown): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temp, path);
}
function read<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T; }
function journalPath(dir: string): string { return join(dir, 'journal.json'); }
function targetPath(dir: string): string { return join(dir, 'fake-target.json'); }
function getRow(journal: Journal, id: string): Row {
  const row = journal.rows.find((candidate) => candidate.action.id === id);
  if (!row) throw new Error(`Unknown action: ${id}`);
  if (computePayloadHash(row.action) !== row.hash) throw new Error(`Draft changed: ${id}`);
  return row;
}
function event(journal: Journal, type: string, actionId: string, detail?: string): void {
  journal.events.push({ type, actionId, ...(detail ? { detail } : {}) });
}

export function init(dir: string): void {
  mkdirSync(dir, { recursive: true });
  if (existsSync(journalPath(dir)) || existsSync(targetPath(dir))) throw new Error('Demo state already exists');
  const actions: SalesAction[] = [
    { id: 'sale-001', type: 'sales.create_order', customer: 'Example Oak', item: 'Notebook', quantity: 2, amountCents: 2400 },
    { id: 'sale-002', type: 'sales.create_order', customer: 'Example Pine', item: 'Pencil', quantity: 3, amountCents: 900 },
  ];
  const journal: Journal = { version: 1, rows: actions.map((action) => ({ action, hash: computePayloadHash(action) })), events: [] };
  for (const action of actions) event(journal, 'draft.created', action.id);
  save(targetPath(dir), {});
  save(journalPath(dir), journal);
}
export function inspect(dir: string): { journal: Journal; target: Target } {
  return { journal: read<Journal>(journalPath(dir)), target: read<Target>(targetPath(dir)) };
}
export function approve(dir: string, id: string, reviewer: string): void {
  if (!reviewer.trim()) throw new Error('Reviewer is required');
  const journal = read<Journal>(journalPath(dir));
  const row = getRow(journal, id);
  if (row.approval) throw new Error(`Already approved: ${id}`);
  row.approval = { reviewer: reviewer.trim(), hash: row.hash };
  event(journal, 'row.approved', id, reviewer.trim());
  save(journalPath(dir), journal);
}
export function fakeExecutor(dir: string, readUnknown = false): Executor {
  return {
    read(id) {
      if (readUnknown) return { status: 'unknown' };
      const record = read<Target>(targetPath(dir))[id];
      return record ? { status: 'found', record } : { status: 'absent' };
    },
    write(action, hash) {
      const target = read<Target>(targetPath(dir));
      const existing = target[action.id];
      if (existing) {
        if (existing.hash !== hash) throw new Error(`Business action conflict: ${action.id}`);
        // 目标端对同编号同内容幂等，但如实计数：writes > 1 即说明调用方重复写入。
        existing.writes += 1;
        save(targetPath(dir), target);
        return;
      }
      target[action.id] = { action, hash, writes: 1 };
      save(targetPath(dir), target);
    },
  };
}

export async function execute(dir: string, id: string, executor: Executor, afterWrite?: () => Promise<void>): Promise<string> {
  const journal = read<Journal>(journalPath(dir));
  const row = getRow(journal, id);
  if (!row.approval || row.approval.hash !== row.hash) throw new Error(`Approval required: ${id}`);
  if (row.intent && row.intent.hash !== row.hash) throw new Error(`Intent mismatch: ${id}`);
  if (row.receipt) {
    if (row.receipt.hash !== row.hash) throw new Error(`Receipt mismatch: ${id}`);
    return 'already completed';
  }
  if (!row.intent) {
    row.intent = { hash: row.hash };
    event(journal, 'intent.recorded', id);
    save(journalPath(dir), journal);
  }
  // 意图存在但结果未记录时，先读目标；无法确认时不写入。
  const observed = executor.read(id);
  event(journal, 'target.read', id, observed.status);
  save(journalPath(dir), journal);
  if (observed.status === 'unknown') throw new Error(`Read-back unknown: ${id}`);
  if (observed.status === 'found') {
    if (observed.record.hash !== row.hash || computePayloadHash(observed.record.action) !== row.hash) throw new Error(`Target conflict: ${id}`);
  } else {
    executor.write(row.action, row.hash);
    if (afterWrite) await afterWrite();
    const confirmation = executor.read(id);
    event(journal, 'target.read', id, confirmation.status);
    save(journalPath(dir), journal);
    if (confirmation.status !== 'found' || confirmation.record.hash !== row.hash || computePayloadHash(confirmation.record.action) !== row.hash) {
      throw new Error(`Write result unconfirmed: ${id}`);
    }
  }
  row.receipt = { hash: row.hash };
  event(journal, 'execution.confirmed', id);
  save(journalPath(dir), journal);
  return observed.status === 'found' ? 'recovered by read-back' : 'written and verified';
}
