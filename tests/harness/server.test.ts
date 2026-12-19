import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskState } from '../../src/index.js';

let dir: string;
let child: ChildProcess;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'harness-server-'));
  const ui = join(dir, 'ui');
  mkdirSync(ui);
  writeFileSync(join(ui, 'index.html'), '<p>timeline</p>');
  writeFileSync(join(dir, 'secret.txt'), 'outside the static root');
  child = spawn(process.execPath, ['--import', 'tsx', 'src/demo/harness-server.ts', join(dir, 'state'), '--port', '0', '--static', ui], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  base = await new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 15_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(out);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
  });
}, 20_000);

afterAll(() => {
  child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

interface Snap {
  task: TaskState;
  pending: Array<{ stepId: string; summary: string }>;
  inventory: { writes: unknown[] };
}
const post = (path: string): Promise<Snap> => fetch(base + path, { method: 'POST' }).then((r) => r.json() as Promise<Snap>);

describe('timeline server', () => {
  it('creates the sample task, resumes it to the first approval, and approves through to completion', async () => {
    const fresh = await fetch(`${base}/api/task`).then((r) => r.json() as Promise<Snap>);
    expect(fresh.task).toMatchObject({ id: 'task-restock', status: 'running', steps: [] });

    let snap = await post('/api/resume');
    expect(snap.task.status).toBe('awaiting_approval');
    expect(snap.pending).toEqual([expect.objectContaining({ stepId: 'step-2', summary: 'Set SKU-1001 from 42 to 50' })]);

    for (let i = 0; i < 10 && snap.task.status === 'awaiting_approval'; i++) snap = await post('/api/approve');
    expect(snap.task.status).toBe('completed');
    expect(snap.inventory.writes).toHaveLength(3);
    expect(snap.pending).toEqual([]);
  }, 20_000);

  it('serves static files but not paths outside the static root', async () => {
    expect(await fetch(`${base}/`).then((r) => r.text())).toBe('<p>timeline</p>');
    const escaped = await fetch(`${base}/..%2Fsecret.txt`);
    expect(escaped.status).toBe(404);
    expect(await escaped.text()).not.toContain('outside the static root');
  });
});
