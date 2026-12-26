-- Allow project-level admin assignment notifications in user_notifications.
-- user_notifications is small, so the lock taken to update this CHECK constraint is short.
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
      'project_admin_assigned'
    )
  );
