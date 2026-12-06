-- Checking workflow columns and idempotent bulk release batches.
-- Strictly additive: nullable or defaulted columns only, plus a new server-owned table.

CREATE TABLE release_batches (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
  gate_id TEXT REFERENCES gates(id) ON DELETE SET NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_lane_ids TEXT[] NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  request_hash TEXT NOT NULL,
  results_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (project_id, actor_user_id, id)
);

CREATE INDEX release_batches_project_actor_idx
  ON release_batches (project_id, actor_user_id, created_at DESC);

CREATE INDEX releases_batch_id_idx
  ON releases (batch_id) WHERE batch_id IS NOT NULL;

ALTER TABLE markups
  DROP CONSTRAINT IF EXISTS markups_checking_state_check;

ALTER TABLE markups
  ADD CONSTRAINT markups_checking_state_check
    CHECK (checking_state IN ('draft', 'submitted', 'approved', 'returned', 'released', 'withdrawn', 'stopped')),
  ADD COLUMN approved_rev INTEGER,
  ADD COLUMN return_note TEXT,
  ADD COLUMN checked_by_gate_id TEXT REFERENCES gates(id) ON DELETE SET NULL,
  ADD COLUMN checking_lane_id TEXT REFERENCES lanes(id) ON DELETE SET NULL;

ALTER TABLE issues
  ADD COLUMN draft_visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (draft_visibility IN ('private', 'lane')),
  ADD COLUMN checking_state TEXT NOT NULL DEFAULT 'draft'
    CHECK (checking_state IN ('draft', 'submitted', 'approved', 'returned', 'released', 'withdrawn', 'stopped')),
  ADD COLUMN approved_rev INTEGER,
  ADD COLUMN return_note TEXT,
  ADD COLUMN checked_by_gate_id TEXT REFERENCES gates(id) ON DELETE SET NULL,
  ADD COLUMN checking_lane_id TEXT REFERENCES lanes(id) ON DELETE SET NULL;

ALTER TABLE responses
  ADD COLUMN draft_visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (draft_visibility IN ('private', 'lane')),
  ADD COLUMN checking_state TEXT NOT NULL DEFAULT 'draft'
    CHECK (checking_state IN ('draft', 'submitted', 'approved', 'returned', 'released', 'withdrawn', 'stopped')),
  ADD COLUMN approved_rev INTEGER,
  ADD COLUMN return_note TEXT,
  ADD COLUMN checked_by_gate_id TEXT REFERENCES gates(id) ON DELETE SET NULL,
  ADD COLUMN checking_lane_id TEXT REFERENCES lanes(id) ON DELETE SET NULL;
