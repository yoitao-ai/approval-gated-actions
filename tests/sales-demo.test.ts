import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approve, execute, fakeExecutor, init, inspect, type Executor, type ReadResult } from '../src/demo/sales.js';

const dirs: string[] = [];
function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'approval-demo-'));
  dirs.push(dir); init(dir); return dir;
}
/** 包装假执行器：记录 write 调用次数，可禁止写入或改写读回结果。 */
function spy(dir: string, opts: { forbidWrite?: boolean; reads?: (n: number, real: ReadResult) => ReadResult } = {}): Executor & { writeCalls: number } {
  const real = fakeExecutor(dir); let reads = 0;
  const wrapped = {
    writeCalls: 0,
    read(id: string): ReadResult { return opts.reads ? opts.reads(++reads, real.read(id)) : real.read(id); },
    write(action: Parameters<Executor['write']>[0], hash: string): void {
      wrapped.writeCalls += 1;
      if (opts.forbidWrite) throw new Error('write must not be called during recovery');
      real.write(action, hash);
    },
  };
  return wrapped;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('synthetic sales demo', () => {
  it('requires separate approval per row and refuses modified drafts', async () => {
    const dir = setup();
    await expect(execute(dir, 'sale-001', fakeExecutor(dir))).rejects.toThrow('Approval required');
    approve(dir, 'sale-001', 'reviewer');
    expect(await execute(dir, 'sale-001', fakeExecutor(dir))).toBe('written and verified');
    await expect(execute(dir, 'sale-002', fakeExecutor(dir))).rejects.toThrow('Approval required');
    const path = join(dir, 'journal.json');
    const journal = JSON.parse(readFileSync(path, 'utf8'));
    journal.rows[0].action.amountCents = 1;
    writeFileSync(path, JSON.stringify(journal));
    await expect(execute(dir, 'sale-001', fakeExecutor(dir))).rejects.toThrow('Draft changed');
    expect(Object.keys(inspect(dir).target)).toEqual(['sale-001']);
  });

  it('persists intent before writing and stops if read-back is unknown', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    await expect(execute(dir, 'sale-001', fakeExecutor(dir, true))).rejects.toThrow('Read-back unknown');
    expect(inspect(dir).target).toEqual({});
    expect(inspect(dir).journal.events.map((item) => item.type)).toEqual([
      'draft.created', 'draft.created', 'row.approved', 'intent.recorded', 'target.read',
    ]);
    expect(await execute(dir, 'sale-001', fakeExecutor(dir))).toBe('written and verified');
    expect(await execute(dir, 'sale-001', fakeExecutor(dir))).toBe('already completed');
    expect(inspect(dir).target['sale-001']?.writes).toBe(1);
  });

  it('stops on a different payload under the same business action id', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const path = join(dir, 'fake-target.json');
    writeFileSync(path, JSON.stringify({ 'sale-001': { action: { id: 'sale-001' }, hash: 'other', writes: 1 } }));
    await expect(execute(dir, 'sale-001', fakeExecutor(dir))).rejects.toThrow('Target conflict');
    expect(inspect(dir).target['sale-001']?.writes).toBe(1);
  });

  it('survives an actual SIGKILL after the target write and recovers by reading it', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/demo/cli.ts', 'run', dir, 'sale-001', '--pause-after-write'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); if (stdout.includes('AFTER_WRITE_READY_FOR_KILL')) child.kill('SIGKILL'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Child timed out: ${stdout} ${stderr}`)); }, 10_000);
      child.on('error', (error) => { clearTimeout(timeout); reject(error); });
      child.on('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
    });
    expect(stdout).toContain('AFTER_WRITE_READY_FOR_KILL');
    expect(result.signal).toBe('SIGKILL');
    const before = inspect(dir);
    expect(before.target['sale-001']?.writes).toBe(1);
    expect(before.journal.rows[0]?.intent).toBeDefined();
    expect(before.journal.rows[0]?.receipt).toBeUndefined();
    expect(await execute(dir, 'sale-001', fakeExecutor(dir, true)).catch((error: Error) => error.message)).toContain('Read-back unknown');
    const recovery = spy(dir, { forbidWrite: true });
    expect(await execute(dir, 'sale-001', recovery)).toBe('recovered by read-back');
    expect(recovery.writeCalls).toBe(0);
    expect(inspect(dir).journal.rows[0]?.receipt).toBeDefined();
    expect(await execute(dir, 'sale-001', spy(dir, { forbidWrite: true }))).toBe('already completed');
    expect(inspect(dir).target['sale-001']?.writes).toBe(1);
  }, 15_000);

  it.each(['customer', 'item', 'quantity', 'amountCents'] as const)('refuses an approved draft whose %s was edited (others unchanged)', async (field) => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const path = join(dir, 'journal.json');
    const journal = JSON.parse(readFileSync(path, 'utf8'));
    journal.rows[0].action[field] = typeof journal.rows[0].action[field] === 'number' ? journal.rows[0].action[field] + 1 : 'Edited';
    writeFileSync(path, JSON.stringify(journal));
    const executor = spy(dir);
    await expect(execute(dir, 'sale-001', executor)).rejects.toThrow('Draft changed');
    expect(executor.writeCalls).toBe(0);
  });

  it('reports a conflict when the target keeps the same hash but its content changed', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const target = inspect(dir).journal.rows[0]!;
    writeFileSync(join(dir, 'fake-target.json'), JSON.stringify({
      'sale-001': { action: { ...target.action, customer: 'Someone Else' }, hash: target.hash, writes: 1 },
    }));
    const executor = spy(dir);
    await expect(execute(dir, 'sale-001', executor)).rejects.toThrow('Target conflict');
    expect(executor.writeCalls).toBe(0);
    expect(inspect(dir).journal.rows[0]?.receipt).toBeUndefined();
  });

  it('keeps intent without receipt when the post-write read is unknown, then recovers with a single write', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const first = spy(dir, { reads: (n, real) => (n === 1 ? real : { status: 'unknown' }) });
    await expect(execute(dir, 'sale-001', first)).rejects.toThrow('Write result unconfirmed');
    expect(first.writeCalls).toBe(1);
    const row = inspect(dir).journal.rows[0]!;
    expect(row.intent).toBeDefined();
    expect(row.receipt).toBeUndefined();
    const recovery = spy(dir, { forbidWrite: true });
    expect(await execute(dir, 'sale-001', recovery)).toBe('recovered by read-back');
    expect(recovery.writeCalls).toBe(0);
    expect(inspect(dir).target['sale-001']?.writes).toBe(1);
    expect(inspect(dir).journal.rows[0]?.receipt).toBeDefined();
  });

  it('refuses to confirm a write whose read-back keeps the hash label but has different content', async () => {
    const dir = setup(); approve(dir, 'sale-001', 'reviewer');
    const row = inspect(dir).journal.rows[0]!;
    const executor = spy(dir, { reads: (n, real) => (n === 1 ? real : { status: 'found', record: { action: { ...row.action, customer: 'Someone Else' }, hash: row.hash, writes: 1 } }) });
    await expect(execute(dir, 'sale-001', executor)).rejects.toThrow('Write result unconfirmed');
    expect(inspect(dir).journal.rows[0]?.receipt).toBeUndefined();
    expect(inspect(dir).journal.rows[0]?.intent).toBeDefined();
  });

  it('counts a repeated write honestly so duplicate calls cannot hide', () => {
    const dir = setup(); const row = inspect(dir).journal.rows[0]!;
    const executor = fakeExecutor(dir);
    executor.write(row.action, row.hash); executor.write(row.action, row.hash);
    expect(inspect(dir).target['sale-001']?.writes).toBe(2);
  });
});
