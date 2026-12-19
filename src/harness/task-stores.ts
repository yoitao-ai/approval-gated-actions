import { join } from 'node:path';
import { TaskVersionConflictError } from '../errors.js';
import { readJson, writeJsonAtomic } from '../stores/json-file.js';
import type { PgQueryable } from '../stores/postgres.js';
import type { TaskState, TaskStore } from './types.js';

function assertNextVersion(state: TaskState, storedVersion: number): void {
  if (storedVersion !== state.version - 1) {
    throw new TaskVersionConflictError(state.id, state.version - 1);
  }
}

export class InMemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, TaskState>();

  async load(taskId: string): Promise<TaskState | null> {
    const task = this.tasks.get(taskId);
    return task ? structuredClone(task) : null;
  }

  async save(state: TaskState): Promise<void> {
    assertNextVersion(state, this.tasks.get(state.id)?.version ?? 0);
    this.tasks.set(state.id, structuredClone(state));
  }
}

/**
 * One JSON file per task under `dir`, written with temp file + fsync + rename.
 * The version check is read-then-write, so it guards against a stale runner in the
 * same or a later process, not against two processes racing on the same instant.
 */
export class JsonFileTaskStore implements TaskStore {
  constructor(private readonly dir: string) {}

  async load(taskId: string): Promise<TaskState | null> {
    return readJson<TaskState>(this.pathFor(taskId));
  }

  async save(state: TaskState): Promise<void> {
    const path = this.pathFor(state.id);
    assertNextVersion(state, readJson<TaskState>(path)?.version ?? 0);
    writeJsonAtomic(path, state);
  }

  private pathFor(taskId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
      throw new TypeError(`Task id "${taskId}" may only contain letters, digits, "_" and "-".`);
    }
    return join(this.dir, `${taskId}.json`);
  }
}

/**
 * Stores the whole task document in one JSONB row (see sql/schema.sql, `harness_tasks`).
 * The version predicate in the UPDATE makes the stale-writer check atomic in PostgreSQL.
 */
export class PostgresTaskStore implements TaskStore {
  constructor(private readonly db: PgQueryable) {}

  async load(taskId: string): Promise<TaskState | null> {
    const result = await this.db.query<{ state: unknown }>(
      'SELECT state FROM harness_tasks WHERE id = $1',
      [taskId],
    );
    const raw = result.rows[0]?.state;
    if (raw === undefined) return null;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as TaskState;
  }

  async save(state: TaskState): Promise<void> {
    const params = [state.id, state.version, state.status, JSON.stringify(state), state.updatedAt];
    const result =
      state.version === 1
        ? await this.db.query(
            `INSERT INTO harness_tasks (id, version, status, state, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (id) DO NOTHING`,
            params,
          )
        : await this.db.query(
            `UPDATE harness_tasks SET version = $2, status = $3, state = $4::jsonb, updated_at = $5
             WHERE id = $1 AND version = $2 - 1`,
            params,
          );
    if (result.rowCount !== 1) {
      throw new TaskVersionConflictError(state.id, state.version - 1);
    }
  }
}
