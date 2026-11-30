-- Access checks that look up the reader's lanes once per query instead of once per row.
--
-- The row-level security policies called app_can_see() and app_in_lane() for every row, and each
-- call ran app_user_lanes(), a join over the memberships, lanes, groups and document sets. That
-- cost about a millisecond per call, so about a millisecond per event and several per issue link.
--
-- The policies below pass the lane set in as an argument. It is read by an uncorrelated scalar
-- subquery, which Postgres evaluates once for the whole statement, so the cost of a read no longer
-- grows with the lane lookup. The rules are those of app_can_see() and app_in_lane() exactly;
-- those two functions stay as they were.

-- The current user's lanes with the party they act for, as [[lane_id, party_id], ...].
CREATE FUNCTION app_my_lanes() RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_array(m.lane_id, m.party_id)), '[]'::jsonb) FROM app_user_lanes() m
$$;

CREATE FUNCTION app_in_lane_of(p_my JSONB, p_lane_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT p_lane_id IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_my) e WHERE e->>0 = p_lane_id)
$$;

-- app_can_see() with the lanes given as p_my (from app_my_lanes()).
CREATE FUNCTION app_can_see_of(p_my JSONB, p_kind TEXT, p_id TEXT, p_rev INTEGER, p_origin_lane_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH my AS (SELECT e->>0 AS lane_id, e->>1 AS party_id FROM jsonb_array_elements(p_my) e)
  SELECT EXISTS (
    SELECT 1
    FROM item_access a
    JOIN my ON my.lane_id = a.lane_id
    WHERE a.item_kind = p_kind
      AND a.item_id = p_id
      AND (p_rev IS NULL OR a.version_rev = p_rev)
      AND (a.kind = 'released'
        OR a.owner_party_id IS NULL
        OR (my.party_id IS NULL AND EXISTS (
          SELECT 1 FROM lanes l WHERE l.id = a.lane_id AND l.party_visibility_mode = 'open'))
        OR my.party_id = a.owner_party_id
        OR EXISTS (
          SELECT 1 FROM party_visibility pv
          WHERE pv.lane_id = a.lane_id
            AND pv.viewer_party_id = my.party_id
            AND pv.owner_party_id = a.owner_party_id))
  ) OR EXISTS (
    SELECT 1
    FROM item_draft_access d
    WHERE d.item_kind = p_kind
      AND d.item_id = p_id
      AND (p_rev IS NULL OR d.version_rev = p_rev)
      AND EXISTS (SELECT 1 FROM my WHERE my.lane_id = p_origin_lane_id)
      AND ((d.subject_kind = 'user' AND d.subject_id = app_current_user_id())
        OR (d.subject_kind = 'group' AND EXISTS (
              SELECT 1 FROM group_members gm
              WHERE gm.group_id = d.subject_id AND gm.user_id = app_current_user_id())))
  )
$$;

DROP POLICY markups_read ON markups;
CREATE POLICY markups_read ON markups FOR SELECT
  USING (app_can_see_of((SELECT app_my_lanes()), 'markup', id, rev, origin_lane_id));

DROP POLICY placements_read ON placements;
CREATE POLICY placements_read ON placements FOR SELECT
  USING (app_can_see_of((SELECT app_my_lanes()), 'placement', id, rev, origin_lane_id));

DROP POLICY issues_read ON issues;
CREATE POLICY issues_read ON issues FOR SELECT
  USING (app_can_see_of((SELECT app_my_lanes()), 'issue', id, rev, origin_lane_id));

DROP POLICY issue_links_read ON issue_links;
CREATE POLICY issue_links_read ON issue_links FOR SELECT
  USING (
    app_can_see_of((SELECT app_my_lanes()), 'issue', issue_id, NULL, (SELECT i.origin_lane_id FROM issues i WHERE i.id = issue_id))
    AND app_can_see_of((SELECT app_my_lanes()), 'markup', markup_id, NULL, (SELECT m.origin_lane_id FROM markups m WHERE m.id = markup_id))
  );

DROP POLICY responses_read ON responses;
CREATE POLICY responses_read ON responses FOR SELECT
  USING (app_can_see_of((SELECT app_my_lanes()), 'response', id, rev, origin_lane_id));

DROP POLICY status_events_read ON status_events;
CREATE POLICY status_events_read ON status_events FOR SELECT
  USING (app_can_see_of((SELECT app_my_lanes()), 'statusEvent', id, rev, origin_lane_id));

DROP POLICY issue_lane_state_read ON issue_lane_state;
CREATE POLICY issue_lane_state_read ON issue_lane_state FOR SELECT
  USING (
    app_in_lane_of((SELECT app_my_lanes()), lane_id)
    AND app_can_see_of((SELECT app_my_lanes()), 'issue', issue_id, NULL, (SELECT i.origin_lane_id FROM issues i WHERE i.id = issue_id))
  );

DROP POLICY item_versions_read ON item_versions;
CREATE POLICY item_versions_read ON item_versions FOR SELECT
  USING (
    app_can_see_of((SELECT app_my_lanes()), item_kind, item_id, version_rev, origin_lane_id)
    OR (item_kind IN ('scale', 'viewport', 'assembly', 'catalogItem', 'productList', 'takeoffTemplate')
        AND app_in_lane_of((SELECT app_my_lanes()), origin_lane_id))
  );

DROP POLICY releases_read ON releases;
CREATE POLICY releases_read ON releases FOR SELECT
  USING (
    (app_in_lane_of((SELECT app_my_lanes()), from_lane_id) OR app_in_lane_of((SELECT app_my_lanes()), to_lane_id))
    AND app_can_see_of((SELECT app_my_lanes()), item_kind, item_id, version_rev, from_lane_id)
  );

DROP POLICY asset_refs_read ON asset_refs;
CREATE POLICY asset_refs_read ON asset_refs FOR SELECT
  USING (
    app_can_see_of((SELECT app_my_lanes()), item_kind, item_id, version_rev, origin_lane_id)
    OR (item_kind IN ('scale', 'viewport', 'assembly', 'catalogItem', 'productList', 'takeoffTemplate')
        AND app_in_lane_of((SELECT app_my_lanes()), origin_lane_id))
  );

DROP POLICY events_read ON events;
CREATE POLICY events_read ON events FOR SELECT
  USING (
    item_kind IS NOT NULL AND version_rev IS NOT NULL
    AND (app_can_see_of((SELECT app_my_lanes()), item_kind, entity_id, version_rev, lane_id)
      OR (item_kind IN ('scale', 'viewport', 'assembly', 'catalogItem', 'productList', 'takeoffTemplate')
          AND app_in_lane_of((SELECT app_my_lanes()), lane_id)))
  );

DROP POLICY scales_read ON scales;
CREATE POLICY scales_read ON scales FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'scale', id, rev, lane_id));

DROP POLICY viewports_read ON viewports;
CREATE POLICY viewports_read ON viewports FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'viewport', id, rev, lane_id));

DROP POLICY assemblies_read ON assemblies;
CREATE POLICY assemblies_read ON assemblies FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'assembly', id, rev, lane_id));

DROP POLICY catalog_items_read ON catalog_items;
CREATE POLICY catalog_items_read ON catalog_items FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'catalogItem', id, rev, lane_id));

DROP POLICY product_lists_read ON product_lists;
CREATE POLICY product_lists_read ON product_lists FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'productList', id, rev, lane_id));

DROP POLICY takeoff_templates_read ON takeoff_templates;
CREATE POLICY takeoff_templates_read ON takeoff_templates FOR SELECT
  USING (app_in_lane_of((SELECT app_my_lanes()), lane_id) OR app_can_see_of((SELECT app_my_lanes()), 'takeoffTemplate', id, rev, lane_id));
