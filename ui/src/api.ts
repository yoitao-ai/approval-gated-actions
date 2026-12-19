import type { FieldDiff } from '../../src/types';
import type { TaskState } from '../../src/harness/types';

export interface Snapshot {
  task: TaskState | null;
  inventory: { stock: Record<string, number>; writes: Array<{ sku: string; quantity: number }> };
  pending: Array<{ stepId: string; proposalId: string; summary: string; diff: FieldDiff[] }>;
  busy: boolean;
}

export async function call(path: string, method: 'GET' | 'POST' = 'GET'): Promise<Snapshot> {
  const res = await fetch(path, { method });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as Snapshot;
}
