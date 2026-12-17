-- Where a derived revision came from, strictly additive.
--
-- A project admin may take a revision, change a working copy of its file and issue the result as a
-- new revision of the same document. The new revision records which revision it was made from and
-- a short note of what was done; who issued it is already `revisions.issued_by`. Both are null for
-- a revision that was uploaded as it is. The source revision is never changed.
--
-- The upload row carries the same two values from the start of an upload to its completion.

-- No ON DELETE action on the revision's own link: revisions are only deleted with their whole
-- document, which takes both rows at once, and rewriting a revision is refused.
ALTER TABLE revisions
  ADD COLUMN derived_from_revision_id TEXT REFERENCES revisions(id),
  ADD COLUMN derived_summary TEXT CHECK (char_length(derived_summary) <= 500);

ALTER TABLE document_uploads
  ADD COLUMN derived_from_revision_id TEXT REFERENCES revisions(id) ON DELETE SET NULL,
  ADD COLUMN derived_summary TEXT CHECK (char_length(derived_summary) <= 500);

CREATE INDEX revisions_derived_from_idx ON revisions (derived_from_revision_id)
  WHERE derived_from_revision_id IS NOT NULL;

-- As in 0005, with the two new columns among those that may never change.
CREATE OR REPLACE FUNCTION reject_revision_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM documents WHERE id = OLD.document_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.processing_status IN ('pending', 'processing')
     AND NEW.processing_status IN ('processing', 'ready', 'failed')
     AND NEW.id = OLD.id
     AND NEW.document_id = OLD.document_id
     AND NEW.label = OLD.label
     AND NEW.file_sha256 = OLD.file_sha256
     AND NEW.file_size = OLD.file_size
     AND NEW.issued_by IS NOT DISTINCT FROM OLD.issued_by
     AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at
     AND NEW.created_at = OLD.created_at
     AND NEW.derived_from_revision_id IS NOT DISTINCT FROM OLD.derived_from_revision_id
     AND NEW.derived_summary IS NOT DISTINCT FROM OLD.derived_summary
     AND (NEW.processing_status = 'ready' OR NEW.page_count = OLD.page_count)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;
