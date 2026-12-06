import { computePayloadHash, deepClone, deepFreeze } from '../hash.js';
import type {
  ActionProposal,
  Actor,
  ApprovalDecision,
  AuditEvent,
  AuditEventType,
  ExecutionReceipt,
  FieldDiff,
  ProposalStatus,
} from '../types.js';
import type {
  ApprovalStore,
  ClaimExecutionParams,
  ClaimExecutionResult,
  CompleteExecutionParams,
  CreateProposalResult,
  FailExecutionParams,
  NewAuditEvent,
  TransitionProposalParams,
  TransitionProposalResult,
} from './types.js';

export interface PgQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number | null;
}

/**
 * Minimal database adapter interface compatible with node-postgres (`pg`),
 * `postgres.js`, serverless Postgres drivers, and in-memory SQL test doubles.
 */
export interface PgQueryable {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
  transaction?<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T>;
}

interface ProposalRow {
  readonly id: string;
  readonly idempotency_key: string;
  readonly action_type: string;
  readonly target_resource: string;
  readonly summary: string;
  readonly payload: unknown;
  readonly payload_hash: string;
  readonly before_state: unknown;
  readonly after_state: unknown;
  readonly diff: unknown;
  readonly submitted_by: string;
  readonly submitted_by_actor: unknown;
  readonly status: ProposalStatus;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
  readonly expires_at: string | Date | null;
  readonly decision: unknown;
  readonly executed_at: string | Date | null;
  readonly failure_reason: string | null;
  readonly receipt: unknown;
}

interface AuditEventRow {
  readonly id: string;
  readonly proposal_id: string;
  readonly sequence: number | string;
  readonly event_type: AuditEventType;
  readonly actor_id: string;
  readonly timestamp: string | Date;
  readonly payload_hash: string | null;
  readonly details: unknown;
}

function parseJsonColumn<T>(value: unknown): T {
  if (typeof value === 'string') {
    return JSON.parse(value) as T;
  }
  return value as T;
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapProposalRow(row: ProposalRow): ActionProposal {
  const proposal: ActionProposal = {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    actionType: row.action_type,
    targetResource: row.target_resource,
    summary: row.summary,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload),
    payloadHash: row.payload_hash.trim(),
    ...(row.before_state !== null && row.before_state !== undefined
      ? { beforeState: parseJsonColumn<Record<string, unknown>>(row.before_state) }
      : {}),
    ...(row.after_state !== null && row.after_state !== undefined
      ? { afterState: parseJsonColumn<Record<string, unknown>>(row.after_state) }
      : {}),
    diff: parseJsonColumn<FieldDiff[]>(row.diff),
    submittedBy: row.submitted_by,
    ...(row.submitted_by_actor !== null && row.submitted_by_actor !== undefined
      ? { submittedByActor: parseJsonColumn<Actor>(row.submitted_by_actor) }
      : {}),
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    ...(row.expires_at !== null && row.expires_at !== undefined
      ? { expiresAt: toIsoString(row.expires_at) }
      : {}),
    ...(row.decision !== null && row.decision !== undefined
      ? { decision: parseJsonColumn<ApprovalDecision>(row.decision) }
      : {}),
    ...(row.executed_at !== null && row.executed_at !== undefined
      ? { executedAt: toIsoString(row.executed_at) }
      : {}),
    ...(row.failure_reason !== null && row.failure_reason !== undefined
      ? { failureReason: row.failure_reason }
      : {}),
    ...(row.receipt !== null && row.receipt !== undefined
      ? { receipt: parseJsonColumn<ExecutionReceipt>(row.receipt) }
      : {}),
  };

  return deepFreeze(deepClone(proposal));
}

function mapAuditEventRow(row: AuditEventRow): AuditEvent {
  const event: AuditEvent = {
    id: row.id,
    sequence: typeof row.sequence === 'string' ? Number.parseInt(row.sequence, 10) : row.sequence,
    proposalId: row.proposal_id,
    eventType: row.event_type,
    actorId: row.actor_id,
    timestamp: toIsoString(row.timestamp),
    ...(row.payload_hash !== null && row.payload_hash !== undefined
      ? { payloadHash: row.payload_hash.trim() }
      : {}),
    ...(row.details !== null && row.details !== undefined
      ? { details: parseJsonColumn<Record<string, unknown>>(row.details) }
      : {}),
  };

  return deepFreeze(deepClone(event));
}

function isExpired(expiresAt: string | undefined, now: string): boolean {
  if (!expiresAt) {
    return false;
  }
  return Date.parse(now) >= Date.parse(expiresAt);
}

/**
 * Parameterized PostgreSQL reference implementation of ApprovalStore.
 * Pair with `sql/schema.sql` for unique idempotency constraints, status checks,
 * and append-only audit trail storage.
 */
export class PostgresApprovalStore implements ApprovalStore {
  private readonly db: PgQueryable;

  constructor(db: PgQueryable) {
    this.db = db;
  }

  private async withTransaction<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    if (this.db.transaction) {
      return this.db.transaction(fn);
    }
    return fn(this.db);
  }

  private async insertAuditEvent(
    client: PgQueryable,
    event: NewAuditEvent,
  ): Promise<AuditEvent> {
    const result = await client.query<AuditEventRow>(
      `INSERT INTO approval_audit_events (
        id, proposal_id, sequence, event_type, actor_id, timestamp, payload_hash, details
      )
      VALUES (
        $1,
        $2,
        COALESCE((SELECT MAX(sequence) FROM approval_audit_events WHERE proposal_id = $2), 0) + 1,
        $3,
        $4,
        $5::timestamptz,
        $6,
        $7::jsonb
      )
      RETURNING *`,
      [
        event.id,
        event.proposalId,
        event.eventType,
        event.actorId,
        event.timestamp,
        event.payloadHash ?? null,
        event.details !== undefined ? JSON.stringify(event.details) : null,
      ],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error(`Failed to append audit event "${event.id}" for proposal "${event.proposalId}".`);
    }
    return mapAuditEventRow(row);
  }

  private async selectAuditTrail(
    client: PgQueryable,
    proposalId: string,
  ): Promise<readonly AuditEvent[]> {
    const result = await client.query<AuditEventRow>(
      `SELECT id, proposal_id, sequence, event_type, actor_id, timestamp, payload_hash, details
       FROM approval_audit_events
       WHERE proposal_id = $1
       ORDER BY sequence ASC`,
      [proposalId],
    );
    return deepFreeze(result.rows.map(mapAuditEventRow));
  }

  async createProposal(
    proposal: ActionProposal,
    initialEvent: NewAuditEvent,
  ): Promise<CreateProposalResult> {
    return this.withTransaction(async (client) => {
      const inserted = await client.query<ProposalRow>(
        `INSERT INTO approval_proposals (
          id, idempotency_key, action_type, target_resource, summary,
          payload, payload_hash, before_state, after_state, diff,
          submitted_by, submitted_by_actor, status, created_at, updated_at, expires_at
        )
        VALUES (
          $1, $2, $3, $4, $5,
          $6::jsonb, $7, $8::jsonb, $9::jsonb, $10::jsonb,
          $11, $12::jsonb, $13, $14::timestamptz, $15::timestamptz, $16::timestamptz
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING *`,
        [
          proposal.id,
          proposal.idempotencyKey,
          proposal.actionType,
          proposal.targetResource,
          proposal.summary,
          JSON.stringify(proposal.payload),
          proposal.payloadHash,
          proposal.beforeState !== undefined ? JSON.stringify(proposal.beforeState) : null,
          proposal.afterState !== undefined ? JSON.stringify(proposal.afterState) : null,
          JSON.stringify(proposal.diff),
          proposal.submittedBy,
          proposal.submittedByActor !== undefined
            ? JSON.stringify(proposal.submittedByActor)
            : null,
          proposal.status,
          proposal.createdAt,
          proposal.updatedAt,
          proposal.expiresAt ?? null,
        ],
      );

      const insertedRow = inserted.rows[0];
      if (insertedRow) {
        await this.insertAuditEvent(client, initialEvent);
        return {
          created: true,
          proposal: mapProposalRow(insertedRow),
        };
      }

      const existing = await client.query<ProposalRow>(
        `SELECT * FROM approval_proposals WHERE idempotency_key = $1`,
        [proposal.idempotencyKey],
      );
      const existingRow = existing.rows[0];
      if (!existingRow) {
        throw new Error(
          `Idempotency conflict detected for key "${proposal.idempotencyKey}", but existing proposal could not be loaded.`,
        );
      }

      return {
        created: false,
        proposal: mapProposalRow(existingRow),
      };
    });
  }

  async getProposal(proposalId: string): Promise<ActionProposal | null> {
    const result = await this.db.query<ProposalRow>(
      `SELECT * FROM approval_proposals WHERE id = $1`,
      [proposalId],
    );
    const row = result.rows[0];
    return row ? mapProposalRow(row) : null;
  }

  async getProposalByIdempotencyKey(idempotencyKey: string): Promise<ActionProposal | null> {
    const result = await this.db.query<ProposalRow>(
      `SELECT * FROM approval_proposals WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    const row = result.rows[0];
    return row ? mapProposalRow(row) : null;
  }

  async transitionProposalStatus(
    params: TransitionProposalParams,
  ): Promise<TransitionProposalResult> {
    const allowed: readonly ProposalStatus[] = Array.isArray(params.expectedStatus)
      ? params.expectedStatus
      : [params.expectedStatus];

    return this.withTransaction(async (client) => {
      const selected = await client.query<ProposalRow>(
        `SELECT * FROM approval_proposals WHERE id = $1 FOR UPDATE`,
        [params.proposalId],
      );
      const existingRow = selected.rows[0];
      if (!existingRow) {
        return { transitioned: false, reason: 'not_found' };
      }

      const existing = mapProposalRow(existingRow);
      if (!allowed.includes(existing.status)) {
        return {
          transitioned: false,
          reason: 'status_mismatch',
          proposal: existing,
        };
      }

      const updated = await client.query<ProposalRow>(
        `UPDATE approval_proposals
         SET status = $2,
             updated_at = $3::timestamptz,
             decision = COALESCE($4::jsonb, decision)
         WHERE id = $1 AND status = $5
         RETURNING *`,
        [
          params.proposalId,
          params.nextStatus,
          params.updatedAt,
          params.decision !== undefined ? JSON.stringify(params.decision) : null,
          existing.status,
        ],
      );

      const updatedRow = updated.rows[0];
      if (!updatedRow) {
        const latest = await client.query<ProposalRow>(
          `SELECT * FROM approval_proposals WHERE id = $1`,
          [params.proposalId],
        );
        const latestRow = latest.rows[0];
        if (!latestRow) {
          return { transitioned: false, reason: 'not_found' };
        }
        return {
          transitioned: false,
          reason: 'status_mismatch',
          proposal: mapProposalRow(latestRow),
        };
      }

      await this.insertAuditEvent(client, params.event);

      return {
        transitioned: true,
        proposal: mapProposalRow(updatedRow),
      };
    });
  }

  async claimExecution(params: ClaimExecutionParams): Promise<ClaimExecutionResult> {
    return this.withTransaction(async (client) => {
      const selected = await client.query<ProposalRow>(
        `SELECT * FROM approval_proposals WHERE id = $1 FOR UPDATE`,
        [params.proposalId],
      );
      const existingRow = selected.rows[0];
      if (!existingRow) {
        return { outcome: 'not_found' };
      }

      const existing = mapProposalRow(existingRow);

      if (existing.status === 'executed' && existing.receipt) {
        return {
          outcome: 'already_executed',
          receipt: deepFreeze(deepClone(existing.receipt)),
        };
      }

      if (existing.status === 'executing') {
        return {
          outcome: 'in_progress',
          proposal: existing,
        };
      }

      if (existing.status === 'expired') {
        return {
          outcome: 'expired',
          proposal: existing,
        };
      }

      if (
        (existing.status === 'pending' || existing.status === 'approved') &&
        isExpired(existing.expiresAt, params.now)
      ) {
        const expiredRes = await client.query<ProposalRow>(
          `UPDATE approval_proposals
           SET status = 'expired',
               updated_at = $2::timestamptz
           WHERE id = $1 AND status = $3
           RETURNING *`,
          [existing.id, params.now, existing.status],
        );
        const expiredRow = expiredRes.rows[0];
        if (expiredRow) {
          await this.insertAuditEvent(client, {
            id: params.expiredEventId,
            proposalId: existing.id,
            eventType: 'proposal.expired',
            actorId: params.actorId,
            timestamp: params.now,
            payloadHash: existing.payloadHash,
            details: { expiresAt: existing.expiresAt },
          });
          return {
            outcome: 'expired',
            proposal: mapProposalRow(expiredRow),
          };
        }
      }

      if (existing.status !== 'approved') {
        return {
          outcome: 'invalid_status',
          proposal: existing,
        };
      }

      const actualHash = computePayloadHash(existing.payload);
      if (actualHash !== existing.payloadHash) {
        return {
          outcome: 'hash_mismatch',
          proposal: existing,
          expectedHash: existing.payloadHash,
          actualHash,
        };
      }

      const claimedRes = await client.query<ProposalRow>(
        `UPDATE approval_proposals
         SET status = 'executing',
             updated_at = $2::timestamptz
         WHERE id = $1 AND status = 'approved'
         RETURNING *`,
        [existing.id, params.now],
      );

      const claimedRow = claimedRes.rows[0];
      if (!claimedRow) {
        const reloaded = await client.query<ProposalRow>(
          `SELECT * FROM approval_proposals WHERE id = $1`,
          [existing.id],
        );
        const latestRow = reloaded.rows[0];
        if (!latestRow) {
          return { outcome: 'not_found' };
        }
        const latest = mapProposalRow(latestRow);
        if (latest.status === 'executed' && latest.receipt) {
          return { outcome: 'already_executed', receipt: deepFreeze(deepClone(latest.receipt)) };
        }
        if (latest.status === 'executing') {
          return { outcome: 'in_progress', proposal: latest };
        }
        return { outcome: 'invalid_status', proposal: latest };
      }

      await this.insertAuditEvent(client, {
        id: params.startedEventId,
        proposalId: existing.id,
        eventType: 'execution.started',
        actorId: params.actorId,
        timestamp: params.now,
        payloadHash: existing.payloadHash,
      });

      return {
        outcome: 'claimed',
        proposal: mapProposalRow(claimedRow),
      };
    });
  }

  async completeExecution(params: CompleteExecutionParams): Promise<ExecutionReceipt> {
    return this.withTransaction(async (client) => {
      const selected = await client.query<ProposalRow>(
        `SELECT * FROM approval_proposals WHERE id = $1 FOR UPDATE`,
        [params.proposalId],
      );
      const existingRow = selected.rows[0];
      if (!existingRow) {
        throw new Error(`Proposal "${params.proposalId}" does not exist.`);
      }

      const existing = mapProposalRow(existingRow);
      if (existing.status !== 'executing') {
        throw new Error(
          `Cannot complete execution for proposal "${params.proposalId}" in "${existing.status}" status.`,
        );
      }

      for (const event of params.events) {
        await this.insertAuditEvent(client, event);
      }

      const auditTrail = await this.selectAuditTrail(client, existing.id);

      const receipt: ExecutionReceipt = deepFreeze(
        deepClone({
          proposalId: existing.id,
          idempotencyKey: existing.idempotencyKey,
          actionType: existing.actionType,
          targetResource: existing.targetResource,
          payloadHash: existing.payloadHash,
          approvedBy: existing.decision?.decidedBy ?? '',
          executedAt: params.executedAt,
          ...(params.output !== undefined ? { output: params.output } : {}),
          verification: params.verification,
          auditTrail,
        }),
      );

      const updated = await client.query<ProposalRow>(
        `UPDATE approval_proposals
         SET status = 'executed',
             executed_at = $2::timestamptz,
             updated_at = $2::timestamptz,
             receipt = $3::jsonb
         WHERE id = $1 AND status = 'executing'
         RETURNING *`,
        [existing.id, params.executedAt, JSON.stringify(receipt)],
      );

      if (!updated.rows[0]) {
        throw new Error(
          `Failed to finalize execution for proposal "${params.proposalId}": concurrent state change detected.`,
        );
      }

      return receipt;
    });
  }

  async failExecution(params: FailExecutionParams): Promise<ActionProposal> {
    return this.withTransaction(async (client) => {
      const updated = await client.query<ProposalRow>(
        `UPDATE approval_proposals
         SET status = 'failed',
             failure_reason = $2,
             updated_at = $3::timestamptz
         WHERE id = $1 AND status = 'executing'
         RETURNING *`,
        [params.proposalId, params.failureReason, params.failedAt],
      );

      const updatedRow = updated.rows[0];
      if (!updatedRow) {
        throw new Error(
          `Cannot mark failure for proposal "${params.proposalId}": proposal was not in "executing" status.`,
        );
      }

      await this.insertAuditEvent(client, params.event);
      return mapProposalRow(updatedRow);
    });
  }

  async getAuditTrail(proposalId: string): Promise<readonly AuditEvent[]> {
    return this.selectAuditTrail(this.db, proposalId);
  }
}
