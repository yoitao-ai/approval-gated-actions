-- Reference PostgreSQL schema for approval-gated-actions.
-- Enforces unique idempotency keys, constrained proposal states, SHA-256 payload hashes,
-- and an append-only audit trail.

CREATE TABLE IF NOT EXISTS approval_proposals (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  action_type TEXT NOT NULL,
  target_resource TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload JSONB NOT NULL,
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  before_state JSONB,
  after_state JSONB,
  diff JSONB NOT NULL DEFAULT '[]'::jsonb,
  submitted_by TEXT NOT NULL,
  submitted_by_actor JSONB,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'approved', 'rejected', 'expired', 'executing', 'executed', 'failed')
  ),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ,
  decision JSONB,
  executed_at TIMESTAMPTZ,
  failure_reason TEXT,
  receipt JSONB
);

CREATE INDEX IF NOT EXISTS idx_approval_proposals_status_created_at
  ON approval_proposals (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_proposals_target_resource
  ON approval_proposals (target_resource);

CREATE TABLE IF NOT EXISTS approval_audit_events (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES approval_proposals (id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  payload_hash CHAR(64),
  details JSONB,
  UNIQUE (proposal_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_approval_audit_events_proposal_seq
  ON approval_audit_events (proposal_id, sequence ASC);

CREATE OR REPLACE FUNCTION prevent_approval_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'approval_audit_events is append-only; % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_approval_audit_events_append_only ON approval_audit_events;

CREATE TRIGGER trg_approval_audit_events_append_only
BEFORE UPDATE OR DELETE ON approval_audit_events
FOR EACH ROW
EXECUTE FUNCTION prevent_approval_audit_mutation();

-- Agent harness task documents (PostgresTaskStore). One row per task; the full state,
-- including the append-only timeline, lives in `state`. `version` backs the stale-writer check.
CREATE TABLE IF NOT EXISTS harness_tasks (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'completed', 'failed')),
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
