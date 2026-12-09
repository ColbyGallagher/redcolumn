-- In-app notifications table, strictly additive and server-owned.
-- Visibility is enforced on write (per-recipient) and re-checked on read against
-- active project and lane membership so membership removal takes effect immediately.

CREATE TABLE user_notifications (
  id TEXT PRIMARY KEY,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_id TEXT REFERENCES scopes(id) ON DELETE CASCADE,
  lane_id TEXT REFERENCES lanes(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('item_submitted', 'item_returned', 'item_released', 'checker_edited', 'checker_deleted', 'lane_join')
  ),
  item_kind TEXT,
  item_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX user_notifications_recipient_idx
  ON user_notifications (recipient_user_id, read_at, created_at DESC);

CREATE INDEX user_notifications_project_recipient_idx
  ON user_notifications (project_id, recipient_user_id);
