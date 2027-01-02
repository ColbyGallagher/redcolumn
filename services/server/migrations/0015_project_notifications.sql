-- Project-level notifications: structured payload, grouping for rapid uploads,
-- actor tracking, pagination and retention pruning.
-- Strictly additive; existing rows keep their timestamps and kinds unchanged.

ALTER TABLE user_notifications
  ADD COLUMN actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN group_key TEXT,
  ADD COLUMN group_count INTEGER NOT NULL DEFAULT 1 CHECK (group_count >= 1),
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE user_notifications SET updated_at = created_at;

ALTER TABLE user_notifications
  DROP CONSTRAINT IF EXISTS user_notifications_kind_check,
  ADD CONSTRAINT user_notifications_kind_check CHECK (
    kind IN (
      'item_submitted',
      'item_returned',
      'item_released',
      'checker_edited',
      'checker_deleted',
      'lane_join',
      'project_admin_assigned',
      'review_session_assigned',
      'review_session_due_date_changed',
      'review_session_documents_changed',
      'document_added',
      'revision_added',
      'derived_revision_issued',
      'sheet_match_confirmed',
      'scope_revision_added',
      'review_session_created',
      'review_session_updated',
      'review_session_closed',
      'review_session_reopened',
      'review_session_reviewer_finished',
      'member_joined',
      'member_removed',
      'member_role_changed',
      'process_updated'
    )
  );

-- Lookup index for coalescing rapid uploads into an existing unread grouped notification.
CREATE INDEX user_notifications_group_unread_idx
  ON user_notifications (project_id, group_key, recipient_user_id, updated_at DESC)
  WHERE group_key IS NOT NULL AND read_at IS NULL;

-- Supports keyset pagination ordered by (created_at DESC, id DESC).
CREATE INDEX user_notifications_recipient_created_idx
  ON user_notifications (recipient_user_id, created_at DESC, id DESC);

-- Supports periodic pruning of old read notifications.
CREATE INDEX user_notifications_read_at_idx
  ON user_notifications (read_at)
  WHERE read_at IS NOT NULL;
