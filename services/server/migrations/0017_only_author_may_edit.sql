-- 0017_only_author_may_edit.sql
-- The third answer to "who can change other people's comments": only their author, admins
-- included. FALSE keeps what each existing scope already does.

ALTER TABLE scopes
  ADD COLUMN IF NOT EXISTS only_author_may_edit BOOLEAN NOT NULL DEFAULT FALSE;
