import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApprovalGate,
  IdempotencyConflictError,
  PayloadHashMismatchError,
  PostgresApprovalStore,
  type Actor,
  type PgQueryResult,
  type PgQueryable,
  type ProposalStatus,
} from '../src/index.js';

interface StoredProposalRow {
  id: string;
  idempotency_key: string;
  action_type: string;
  target_resource: string;
  summary: string;
  payload: unknown;
  payload_hash: string;
  before_state: unknown;
  after_state: unknown;
  diff: unknown;
  submitted_by: string;
  submitted_by_actor: unknown;
  status: ProposalStatus;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  decision: unknown;
  executed_at: string | null;
  failure_reason: string | null;
  receipt: unknown;
}

interface StoredAuditRow {
  id: string;
  proposal_id: string;
  sequence: number;
  event_type: string;
  actor_id: string;
  timestamp: string;
  payload_hash: string | null;
  details: unknown;
}

/**
 * In-memory PostgreSQL queryable test double that executes the parameterized SQL
 * statements emitted by PostgresApprovalStore and records every SQL query for inspection.
 */
class InMemoryPgQueryable implements PgQueryable {
  readonly proposals = new Map<string, StoredProposalRow>();
  readonly auditEvents: StoredAuditRow[] = [];
  readonly executedQueries: Array<{ sql: string; params: readonly unknown[] }> = [];
  transactionCount = 0;

  async transaction<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    return fn(this);
  }

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<TRow>> {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    this.executedQueries.push({ sql: normalized, params: [...params] });

    if (normalized.startsWith('INSERT INTO approval_proposals')) {
      const idempotencyKey = params[1] as string;
      const duplicate = Array.from(this.proposals.values()).find(
        (row) => row.idempotency_key === idempotencyKey,
      );
      if (duplicate) {
        return { rows: [], rowCount: 0 };
      }

      const row: StoredProposalRow = {
        id: params[0] as string,
        idempotency_key: idempotencyKey,
        action_type: params[2] as string,
        target_resource: params[3] as string,
        summary: params[4] as string,
        payload: JSON.parse(params[5] as string),
        payload_hash: params[6] as string,
        before_state: params[7] ? JSON.parse(params[7] as string) : null,
        after_state: params[8] ? JSON.parse(params[8] as string) : null,
        diff: JSON.parse(params[9] as string),
        submitted_by: params[10] as string,
        submitted_by_actor: params[11] ? JSON.parse(params[11] as string) : null,
        status: params[12] as ProposalStatus,
        created_at: params[13] as string,
        updated_at: params[14] as string,
        expires_at: (params[15] as string | null) ?? null,
        decision: null,
        executed_at: null,
        failure_reason: null,
        receipt: null,
      };
      this.proposals.set(row.id, row);
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('INSERT INTO approval_audit_events')) {
      const proposalId = params[1] as string;
      const currentMax = this.auditEvents
        .filter((e) => e.proposal_id === proposalId)
        .reduce((max, e) => Math.max(max, e.sequence), 0);

      const row: StoredAuditRow = {
        id: params[0] as string,
        proposal_id: proposalId,
        sequence: currentMax + 1,
        event_type: params[2] as string,
        actor_id: params[3] as string,
        timestamp: params[4] as string,
        payload_hash: (params[5] as string | null) ?? null,
        details: params[6] ? JSON.parse(params[6] as string) : null,
      };
      this.auditEvents.push(row);
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('SELECT * FROM approval_proposals WHERE id = $1')) {
      const row = this.proposals.get(params[0] as string);
      return {
        rows: row ? [structuredClone(row) as TRow] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (normalized.startsWith('SELECT * FROM approval_proposals WHERE idempotency_key = $1')) {
      const row = Array.from(this.proposals.values()).find(
        (item) => item.idempotency_key === params[0],
      );
      return {
        rows: row ? [structuredClone(row) as TRow] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      normalized.startsWith(
        'UPDATE approval_proposals SET status = $2, updated_at = $3::timestamptz, decision = COALESCE($4::jsonb, decision) WHERE id = $1 AND status = $5',
      )
    ) {
      const row = this.proposals.get(params[0] as string);
      if (!row || row.status !== params[4]) {
        return { rows: [], rowCount: 0 };
      }
      row.status = params[1] as ProposalStatus;
      row.updated_at = params[2] as string;
      if (params[3] !== null && params[3] !== undefined) {
        row.decision = JSON.parse(params[3] as string);
      }
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (
      normalized.startsWith(
        "UPDATE approval_proposals SET status = 'expired', updated_at = $2::timestamptz WHERE id = $1 AND status = $3",
      )
    ) {
      const row = this.proposals.get(params[0] as string);
      if (!row || row.status !== params[2]) {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'expired';
      row.updated_at = params[1] as string;
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (
      normalized.startsWith(
        "UPDATE approval_proposals SET status = 'executing', updated_at = $2::timestamptz WHERE id = $1 AND status = 'approved'",
      )
    ) {
      const row = this.proposals.get(params[0] as string);
      if (!row || row.status !== 'approved') {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'executing';
      row.updated_at = params[1] as string;
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (
      normalized.startsWith(
        "UPDATE approval_proposals SET status = 'executed', executed_at = $2::timestamptz, updated_at = $2::timestamptz, receipt = $3::jsonb WHERE id = $1 AND status = 'executing'",
      )
    ) {
      const row = this.proposals.get(params[0] as string);
      if (!row || row.status !== 'executing') {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'executed';
      row.executed_at = params[1] as string;
      row.updated_at = params[1] as string;
      row.receipt = JSON.parse(params[2] as string);
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (
      normalized.startsWith(
        "UPDATE approval_proposals SET status = 'failed', failure_reason = $2, updated_at = $3::timestamptz WHERE id = $1 AND status = 'executing'",
      )
    ) {
      const row = this.proposals.get(params[0] as string);
      if (!row || row.status !== 'executing') {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'failed';
      row.failure_reason = params[1] as string;
      row.updated_at = params[2] as string;
      return { rows: [structuredClone(row) as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('SELECT id, proposal_id, sequence, event_type')) {
      const proposalId = params[0] as string;
      const rows = this.auditEvents
        .filter((e) => e.proposal_id === proposalId)
        .sort((a, b) => a.sequence - b.sequence)
        .map((e) => structuredClone(e) as TRow);
      return { rows, rowCount: rows.length };
    }

    throw new Error(`Unhandled SQL in test double: ${normalized}`);
  }
}

const agentInventory: Actor = { id: 'agent-inventory', type: 'agent' };
const opsAlice: Actor = { id: 'ops-alice', type: 'human', roles: ['approver'] };

describe('PostgresApprovalStore', () => {
  it('executes parameterized SQL across the full approval, execution, and audit lifecycle', async () => {
    const db = new InMemoryPgQueryable();
    const store = new PostgresApprovalStore(db);
    const gate = new ApprovalGate({ store });

    const proposal = await gate.propose({
      idempotencyKey: 'pg-sync-01',
      actionType: 'inventory.batch_sync',
      targetResource: 'merchant:northwind-supply',
      summary: 'Update SKU-1001 stock via PostgreSQL store',
      payload: { sku: 'SKU-1001', quantity: 50 },
      beforeState: { 'SKU-1001': { quantity: 42 } },
      afterState: { 'SKU-1001': { quantity: 50 } },
      submittedBy: agentInventory,
    });

    // Duplicate propose with identical payload returns existing row
    const duplicate = await gate.propose({
      idempotencyKey: 'pg-sync-01',
      actionType: 'inventory.batch_sync',
      targetResource: 'merchant:northwind-supply',
      summary: 'Update SKU-1001 stock via PostgreSQL store',
      payload: { quantity: 50, sku: 'SKU-1001' },
      afterState: { 'SKU-1001': { quantity: 50 } },
      submittedBy: agentInventory,
    });
    expect(duplicate.id).toBe(proposal.id);

    // Altered payload raises IdempotencyConflictError
    await expect(
      gate.propose({
        idempotencyKey: 'pg-sync-01',
        actionType: 'inventory.batch_sync',
        targetResource: 'merchant:northwind-supply',
        summary: 'Conflicting update',
        payload: { sku: 'SKU-1001', quantity: 999 },
        submittedBy: agentInventory,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    await gate.approve(proposal.id, opsAlice, 'Checked warehouse count');

    let writeCalls = 0;
    const [receiptA, receiptB] = await Promise.all([
      gate.execute(
        proposal.id,
        async () => {
          writeCalls += 1;
          return { applied: true };
        },
        async () => ({ observed: { 'SKU-1001': { quantity: 50 } } }),
      ),
      gate.execute(
        proposal.id,
        async () => {
          writeCalls += 1;
          return { applied: true };
        },
        async () => ({ observed: { 'SKU-1001': { quantity: 50 } } }),
      ),
    ]);

    expect(writeCalls).toBe(1);
    expect(receiptA).toEqual(receiptB);
    expect(receiptA.verification.status).toBe('verified');
    expect(receiptA.auditTrail.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(db.transactionCount).toBeGreaterThanOrEqual(4);

    // Verify all SQL uses positional parameter binding and never interpolates user values
    for (const q of db.executedQueries) {
      expect(q.sql).not.toContain('pg-sync-01');
      expect(q.sql).not.toContain('SKU-1001');
      expect(q.sql).not.toContain('ops-alice');
      expect(q.sql).not.toContain('Checked warehouse count');
    }
  });

  it('detects direct database row tampering before executing', async () => {
    const db = new InMemoryPgQueryable();
    const store = new PostgresApprovalStore(db);
    const gate = new ApprovalGate({ store });

    const proposal = await gate.propose({
      idempotencyKey: 'pg-tamper-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1002',
      summary: 'Update SKU-1002 to 25',
      payload: { sku: 'SKU-1002', quantity: 25 },
      submittedBy: agentInventory,
    });
    await gate.approve(proposal.id, opsAlice);

    // Simulate out-of-band SQL mutation of payload JSONB column
    const rawRow = db.proposals.get(proposal.id);
    expect(rawRow).toBeDefined();
    rawRow!.payload = { sku: 'SKU-1002', quantity: 25_000 };

    let invoked = false;
    await expect(
      gate.execute(proposal.id, async () => {
        invoked = true;
        return { applied: true };
      }),
    ).rejects.toBeInstanceOf(PayloadHashMismatchError);

    expect(invoked).toBe(false);
    expect(db.proposals.get(proposal.id)?.status).toBe('approved');
  });

  it('works with a PgQueryable adapter that omits the optional transaction helper', async () => {
    const backing = new InMemoryPgQueryable();
    const queryOnlyDb: PgQueryable = {
      query: (sql, params) => backing.query(sql, params),
    };
    const store = new PostgresApprovalStore(queryOnlyDb);
    const gate = new ApprovalGate({ store });

    const proposal = await gate.propose({
      idempotencyKey: 'pg-notx-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1003',
      summary: 'Update SKU-1003 to 70',
      payload: { sku: 'SKU-1003', quantity: 70 },
      submittedBy: agentInventory,
    });
    await gate.approve(proposal.id, opsAlice);

    const receipt = await gate.execute(proposal.id, async () => ({ ok: true }));
    expect(receipt.proposalId).toBe(proposal.id);
    expect(receipt.verification.status).toBe('skipped');
  });

  it('persists rejection, expiration, and execution failure state transitions in PostgreSQL rows', async () => {
    let nowMs = Date.parse('2026-12-06T07:00:00.000Z');
    const db = new InMemoryPgQueryable();
    const store = new PostgresApprovalStore(db);
    const gate = new ApprovalGate({ store, now: () => new Date(nowMs) });

    // Rejection
    const pReject = await gate.propose({
      idempotencyKey: 'pg-reject-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1004',
      summary: 'Update SKU-1004',
      payload: { sku: 'SKU-1004', quantity: 100 },
      submittedBy: agentInventory,
    });
    const rejected = await gate.reject(pReject.id, opsAlice, 'Unverified batch count');
    expect(rejected.status).toBe('rejected');
    expect(db.proposals.get(pReject.id)?.status).toBe('rejected');

    // Expiration during claimExecution
    const pExpire = await gate.propose({
      idempotencyKey: 'pg-expire-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1005',
      summary: 'Update SKU-1005',
      payload: { sku: 'SKU-1005', quantity: 55 },
      submittedBy: agentInventory,
      ttlMs: 10_000,
    });
    await gate.approve(pExpire.id, opsAlice);
    nowMs += 15_000;
    await expect(gate.execute(pExpire.id, async () => ({ ok: true }))).rejects.toThrow(/expired/);
    expect(db.proposals.get(pExpire.id)?.status).toBe('expired');

    // Execution failure
    const pFail = await gate.propose({
      idempotencyKey: 'pg-fail-01',
      actionType: 'inventory.update',
      targetResource: 'sku:SKU-1006',
      summary: 'Update SKU-1006',
      payload: { sku: 'SKU-1006', quantity: 14 },
      submittedBy: agentInventory,
    });
    await gate.approve(pFail.id, opsAlice);
    await expect(
      gate.execute(pFail.id, async () => {
        throw new Error('Warehouse API 503');
      }),
    ).rejects.toThrow('Warehouse API 503');
    expect(db.proposals.get(pFail.id)?.status).toBe('failed');
    expect(db.proposals.get(pFail.id)?.failure_reason).toBe('Warehouse API 503');
  });

  it('ships sql/schema.sql with uniqueness, status check, and append-only trigger constraints', () => {
    const schemaPath = resolve(process.cwd(), 'sql/schema.sql');
    const sql = readFileSync(schemaPath, 'utf8');

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS approval_proposals');
    expect(sql).toContain('idempotency_key TEXT NOT NULL UNIQUE');
    expect(sql).toContain("status IN ('pending', 'approved', 'rejected', 'expired', 'executing', 'executed', 'failed')");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS approval_audit_events');
    expect(sql).toContain('ON DELETE RESTRICT');
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON approval_audit_events');
  });
});
