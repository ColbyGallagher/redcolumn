-- Matching a new revision's pages to the document's sheets, strictly additive.
--
-- A document's first revision links its pages to sheets by sheet number as it is read, as before.
-- A later revision's pages are written with no sheet; the server proposes a match from the sheet
-- numbers read on the client and the earlier revisions' pages, and the pages are linked only when
-- a person who may manage the project's documents confirms it. One row per such revision.
--
-- Nothing here touches an earlier revision: confirming writes the new revision's pages (which have
-- no sheet until then) and may add sheets, but never changes an existing sheet or page.

CREATE TABLE revision_sheet_matches (
  revision_id TEXT PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- The sheet numbers and titles read from the new revision's pages: [{ pageIndex, sheetNumber, title }].
  detected_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  state TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'confirmed')),
  confirmed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((state = 'confirmed') = (confirmed_at IS NOT NULL))
);

CREATE INDEX revision_sheet_matches_document_idx ON revision_sheet_matches (document_id, state);
