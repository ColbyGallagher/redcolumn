-- 0016_open_edit_any.sql
-- Allows single-side ("Everyone sees everything") scopes to let every reviewer
-- change, move and delete any markup, comment or reply (admins always can;
-- viewers never can). Defaults to FALSE so existing scopes are not widened
-- silently. Independent of 0015 (notifications).

ALTER TABLE scopes
  ADD COLUMN IF NOT EXISTS reviewers_may_edit_any BOOLEAN NOT NULL DEFAULT FALSE;
