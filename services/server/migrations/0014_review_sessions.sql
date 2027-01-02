-- Review sessions: named document-review assignments on top of a project.
-- They do not change project/scope/lane access rules; every active project member
-- can list them, while editing/closing is enforced at the application layer.

CREATE TABLE review_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT,
  due_date DATE,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  closed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);

CREATE TABLE review_session_documents (
  session_id TEXT NOT NULL REFERENCES review_sessions(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, document_id)
);

CREATE TABLE review_session_reviewers (
  session_id TEXT NOT NULL REFERENCES review_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (session_id, user_id)
);

CREATE INDEX review_sessions_project_state_idx
  ON review_sessions (project_id, state, created_at DESC);

CREATE INDEX review_session_documents_document_idx
  ON review_session_documents (document_id);

CREATE INDEX review_session_documents_revision_idx
  ON review_session_documents (revision_id);

CREATE INDEX review_session_reviewers_user_idx
  ON review_session_reviewers (user_id);

-- Allow review session assignment notifications in user_notifications.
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
      'review_session_documents_changed'
    )
  );

-- Project-membership check using the signed lane set from app_my_lanes().
-- A forged set is treated as empty, matching app_can_see_of().
CREATE FUNCTION app_in_project_of(p_my JSONB, p_project_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH my AS (
    SELECT e->>0 AS lane_id
    FROM jsonb_array_elements(p_my->'lanes') e
    WHERE p_my->>'sig' = (SELECT encode(sha256(convert_to((p_my->'lanes')::text || s.value, 'UTF8')), 'hex') FROM app_secret s)
  )
  SELECT EXISTS (
    SELECT 1
    FROM lanes l
    JOIN my ON my.lane_id = l.id
    WHERE l.project_id = p_project_id
  )
$$;

ALTER TABLE review_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY review_sessions_read ON review_sessions FOR SELECT
  USING (app_in_project_of((SELECT app_my_lanes()), project_id));

ALTER TABLE review_session_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_session_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY review_session_documents_read ON review_session_documents FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM review_sessions rs
    WHERE rs.id = review_session_documents.session_id
  ));

ALTER TABLE review_session_reviewers ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_session_reviewers FORCE ROW LEVEL SECURITY;
CREATE POLICY review_session_reviewers_read ON review_session_reviewers FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM review_sessions rs
    WHERE rs.id = review_session_reviewers.session_id
  ));

CREATE OR REPLACE FUNCTION app_reader_tables() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    'markups', 'placements', 'issues', 'issue_links', 'responses', 'status_events',
    'issue_lane_state', 'item_versions', 'releases', 'assets', 'asset_refs', 'events',
    'op_results', 'scales', 'viewports', 'assemblies', 'catalog_items', 'product_lists',
    'takeoff_templates', 'review_sessions', 'review_session_documents', 'review_session_reviewers'
  ]::TEXT[]
$$;
