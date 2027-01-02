import {
  emptyState,
  type Issue,
  type ItemKind,
  type LaneStatus,
  type MarkupRecord,
  type OpsState,
  type Placement,
  type Response as OpsResponse,
  type StatusDef,
  type StatusEvent,
} from '@nb/ops';
import { sql, type Kysely, type Transaction } from 'kysely';
import { readCarryList } from './carry.ts';
import type { Database } from './db.ts';
import { loadProjectStatuses, resolveDocumentAccess, resolveProjectAccess } from './documentAccess.ts';
import { issueTempLabel, statusEventFromRow } from './issueRows.ts';
import { computeIssueSharedState, type IssueStatusReleaseRow } from './laneStatus.ts';
import { withoutPlacementApproval } from './placementApproval.ts';
import {
  buildProjectRegister,
  type ProjectRegisterData,
  type ProjectRegisterRead,
  type RegisterBuildPage,
  type RegisterBuildRevision,
} from './register.ts';
import { findReceived, lastReleased, sharedTicks, type Received, type SharedTick } from './received.ts';
import { readAsUser } from './syncFeed.ts';

/*
 * Audience-limited exports and export preview.
 *
 * Invariant: an export limited to `audienceLaneId` is ALWAYS a strict intersection of:
 *   1. What the requesting creator may see (enforced by PostgreSQL RLS via `readAsUser`), and
 *   2. What `audienceLaneId` may see (active releases to `audienceLaneId`, or items originating
 *      in `audienceLaneId` with lane access when the creator is in `audienceLaneId`).
 *
 * Content is projected from the exact released `item_versions` snapshot so unreleased draft edits,
 * internal replies, internal status changes, and hidden actor names never cross the boundary.
 */

export interface ExportPreviewCounts {
  issues: number;
  markups: number;
  replies: number;
  statusEvents: number;
}

export interface ExportPreviewSampleIssue {
  issueId: string;
  issueNumber: number | null;
  tempLabel: string | null;
  title: string;
  statusId: string;
}

export interface AudienceExportPreview {
  audienceLane: { id: string; name: string } | null;
  included: ExportPreviewCounts;
  excluded: ExportPreviewCounts;
  sampleIssues: ExportPreviewSampleIssue[];
  /**
   * With a revision: the open comments of earlier revisions with no confirmed position on it
   * (suggested, or not placed), which an annotated PDF of it leaves out. With an audience, only
   * those of them that audience would be given. Otherwise 0.
   */
  unconfirmedOpen: number;
}

export type AudienceExportPreviewRead =
  | { kind: 'denied' }
  | { kind: 'preview'; preview: AudienceExportPreview };

export interface AudienceReleaseRow {
  id: string;
  itemKind: ItemKind;
  itemId: string;
  versionRev: number;
  fromLaneId: string;
  toLaneId: string;
  releasedAt: number;
}

export interface AudienceFilterInput {
  callerLaneId: string;
  audienceLaneId: string;
  statuses: readonly StatusDef[];
  markups: readonly { documentId: string; originLaneId: string | null; rev: number; record: MarkupRecord }[];
  placements: readonly { originLaneId: string | null; rev: number; record: Placement }[];
  /**
   * Caller-visible placement versions, those of soft-deleted placements included, used only to find
   * the revision a markup was raised on. They never reach `placements` in the output.
   */
  placementVersions?: readonly { originLaneId: string | null; rev: number; record: Placement }[];
  issues: readonly { originLaneId: string; rev: number; record: Issue }[];
  issueLinks: readonly { issueId: string; markupId: string }[];
  callerLaneStatuses: ReadonlyMap<string, LaneStatus>;
  statusEvents: readonly StatusEvent[];
  responses: readonly { originLaneId: string; rev: number; record: OpsResponse }[];
  releases: readonly AudienceReleaseRow[];
  /** Immutable `item_versions` snapshots keyed by `${itemKind}:${itemId}:${versionRev}`. */
  itemVersions: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Highest `version_rev` with an `item_access` row for `audienceLaneId`, keyed by `${itemKind}:${itemId}`.
   * Used when `audienceLaneId === callerLaneId` so private drafts without lane access are withheld.
   */
  audienceAccessMaxRev: ReadonlyMap<string, number>;
  /** See `sharedTicks`. */
  sharedTicks?: ReadonlyMap<string, readonly SharedTick[]>;
}

export interface AudienceFilterOutput {
  markups: { documentId: string; record: MarkupRecord }[];
  placements: Placement[];
  /**
   * The placement versions the audience may see, used only to find the revision a markup was raised
   * on. One the audience was never shown is left out.
   */
  raisedOnPlacements: Placement[];
  issues: Issue[];
  issueLinks: { issueId: string; markupId: string }[];
  laneStatuses: Map<string, LaneStatus>;
  statusEvents: StatusEvent[];
  responses: OpsResponse[];
}

const SAMPLE_ISSUES_LIMIT = 10;

function versionKey(kind: ItemKind, id: string, rev: number): string {
  return `${kind}:${id}:${rev}`;
}

function itemAccessKey(kind: ItemKind, id: string): string {
  return `${kind}:${id}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The latest revision of each of `visibleIds` that the whole of the caller's own side `laneId` may
 * see, by `item_access`. In a side whose firms do not all see each other's work (its party
 * visibility is not `open`), an `internal` row that names a firm is that firm's alone, so an export
 * made for the side leaves it out: only releases, and rows that name no firm, are the side's.
 */
async function ownSideAccessMaxRev(
  db: Kysely<Database>,
  laneId: string,
  visibleIds: readonly string[],
): Promise<Map<string, number>> {
  const maxRev = new Map<string, number>();
  if (visibleIds.length === 0) return maxRev;
  const lane = await db.selectFrom('lanes').select('party_visibility_mode').where('id', '=', laneId).executeTakeFirst();
  const rows = await db
    .selectFrom('item_access')
    .select(['item_kind', 'item_id', 'version_rev'])
    .where('lane_id', '=', laneId)
    .where('item_kind', 'in', ['issue', 'markup', 'placement', 'response', 'statusEvent'])
    .where(sql<boolean>`item_id = ANY(${visibleIds}::text[])`)
    .$if(lane?.party_visibility_mode !== 'open', (qb) =>
      qb.where((eb) => eb.or([eb('kind', '=', 'released'), eb('owner_party_id', 'is', null)])),
    )
    .execute();
  for (const row of rows) {
    const k = itemAccessKey(row.item_kind as ItemKind, row.item_id);
    const prev = maxRev.get(k);
    if (prev === undefined || row.version_rev > prev) maxRev.set(k, row.version_rev);
  }
  return maxRev;
}

/**
 * Resolves the exact revision of a caller-visible item that `audienceLaneId` may see, or `null`
 * if `audienceLaneId` may not see the item at all.
 */
function resolveAudienceVisibleRev(
  kind: ItemKind,
  id: string,
  originLaneId: string | null,
  liveRev: number,
  callerLaneId: string,
  audienceLaneId: string,
  maxReleasedToAudience: ReadonlyMap<string, number>,
  maxReleasedToCaller: ReadonlyMap<string, number>,
  audienceAccessMaxRev: ReadonlyMap<string, number>,
): number | null {
  const key = itemAccessKey(kind, id);
  const releasedToAudience = maxReleasedToAudience.get(key);
  if (releasedToAudience !== undefined) {
    return Math.min(releasedToAudience, liveRev);
  }
  if (originLaneId !== null && originLaneId === audienceLaneId) {
    if (audienceLaneId === callerLaneId) {
      // Exporting for our own side: only include items that have lane-level `item_access`
      // (withholds private drafts that only have `item_draft_access`).
      const accessRev = audienceAccessMaxRev.get(key);
      if (accessRev === undefined) return null;
      return Math.min(accessRev, liveRev);
    }
    // Item originated in `audienceLaneId` and is visible to `callerLaneId` via a release to caller.
    // Project at most the version released to the caller ("never more than its creator may see").
    const releasedToCaller = maxReleasedToCaller.get(key);
    if (releasedToCaller !== undefined) {
      return Math.min(releasedToCaller, liveRev);
    }
    return liveRev;
  }
  return null;
}

/**
 * Projects a record at `targetRev` from `itemVersions` when `targetRev < liveRev` (or when a
 * snapshot exists for `targetRev`). If `targetRev < liveRev` and no snapshot exists, returns `null`
 * so newer unreleased draft content can never leak through.
 */
function projectRecordAtRev<T>(
  kind: ItemKind,
  id: string,
  liveRev: number,
  liveRecord: T,
  targetRev: number,
  itemVersions: ReadonlyMap<string, Record<string, unknown>>,
): T | null {
  const snap = itemVersions.get(versionKey(kind, id, targetRev));
  if (snap) return structuredClone(snap) as unknown as T;
  if (targetRev < liveRev) return null;
  return structuredClone(liveRecord);
}

/**
 * Pure audience intersection over caller-visible review data.
 *
 * Every input item MUST already be filtered by the caller's own RLS visibility.
 */
export function filterReviewDataForAudience(input: AudienceFilterInput): AudienceFilterOutput {
  const { callerLaneId, audienceLaneId, itemVersions, audienceAccessMaxRev } = input;
  const maxReleasedToAudience = new Map<string, number>();
  const maxReleasedToCaller = new Map<string, number>();

  for (const rel of input.releases) {
    const key = itemAccessKey(rel.itemKind, rel.itemId);
    if (rel.toLaneId === audienceLaneId) {
      const prev = maxReleasedToAudience.get(key);
      if (prev === undefined || rel.versionRev > prev) maxReleasedToAudience.set(key, rel.versionRev);
    }
    if (rel.toLaneId === callerLaneId) {
      const prev = maxReleasedToCaller.get(key);
      if (prev === undefined || rel.versionRev > prev) maxReleasedToCaller.set(key, rel.versionRev);
    }
  }

  // 1. Markups
  const markups: { documentId: string; record: MarkupRecord }[] = [];
  const includedMarkupIds = new Set<string>();
  for (const m of input.markups) {
    if (m.record.deleted) continue;
    const rev = resolveAudienceVisibleRev(
      'markup',
      m.record.id,
      m.originLaneId,
      m.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    const projected = projectRecordAtRev('markup', m.record.id, m.rev, m.record, rev, itemVersions);
    if (!projected || projected.deleted) continue;
    markups.push({ documentId: m.documentId, record: projected });
    includedMarkupIds.add(projected.id);
  }

  // 2. Placements (only for included markups)
  const placements: Placement[] = [];
  for (const p of input.placements) {
    if (p.record.deleted || !includedMarkupIds.has(p.record.markupId)) continue;
    const rev = resolveAudienceVisibleRev(
      'placement',
      p.record.id,
      p.originLaneId,
      p.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    const projected = projectRecordAtRev('placement', p.record.id, p.rev, p.record, rev, itemVersions);
    if (!projected || projected.deleted) continue;
    placements.push(projected);
  }

  // 2b. Placement versions the audience may see, only for where a markup was raised: each one
  // released to it, plus the one it would be shown of each placement (which covers its own).
  const raisedOnPlacements: Placement[] = [];
  const releasedVersions = new Set(
    input.releases
      .filter((r) => r.itemKind === 'placement' && r.toLaneId === audienceLaneId)
      .map((r) => versionKey('placement', r.itemId, r.versionRev)),
  );
  const latestVersions = new Map<string, { originLaneId: string | null; rev: number; record: Placement }>();
  for (const p of input.placementVersions ?? []) {
    if (!includedMarkupIds.has(p.record.markupId)) continue;
    if (releasedVersions.has(versionKey('placement', p.record.id, p.rev))) raisedOnPlacements.push(structuredClone(p.record));
    const latest = latestVersions.get(p.record.id);
    if (!latest || p.rev > latest.rev) latestVersions.set(p.record.id, p);
  }
  for (const p of latestVersions.values()) {
    const rev = resolveAudienceVisibleRev(
      'placement',
      p.record.id,
      p.originLaneId,
      p.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    const projected = projectRecordAtRev('placement', p.record.id, p.rev, p.record, rev, itemVersions);
    if (projected) raisedOnPlacements.push(projected);
  }

  // 3. Issues
  const issues: Issue[] = [];
  const includedIssueIds = new Set<string>();
  for (const iss of input.issues) {
    if (iss.record.deleted) continue;
    const rev = resolveAudienceVisibleRev(
      'issue',
      iss.record.id,
      iss.originLaneId,
      iss.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    const projected = projectRecordAtRev('issue', iss.record.id, iss.rev, iss.record, rev, itemVersions);
    if (!projected || projected.deleted) continue;
    // A tick given since by a side it was sent to is the audience's too.
    const tick = input.sharedTicks?.get(projected.id)?.at(-1);
    if (tick && tick.rev > rev) projected.checked = tick.checked;
    // Strip any unlinked/hidden markup ids from the projected issue record.
    projected.markupIds = (projected.markupIds ?? []).filter((mid) => includedMarkupIds.has(mid));
    issues.push(projected);
    includedIssueIds.add(projected.id);
  }

  // 4. Issue links (both ends must be included)
  const issueLinks = input.issueLinks.filter(
    (link) => includedIssueIds.has(link.issueId) && includedMarkupIds.has(link.markupId),
  );

  // 5. Status events (strictly released to audienceLaneId, or internal to audienceLaneId when caller is in it)
  const statusEvents: StatusEvent[] = [];
  for (const ev of input.statusEvents) {
    if (!includedIssueIds.has(ev.issueId)) continue;
    const rev = resolveAudienceVisibleRev(
      'statusEvent',
      ev.id,
      ev.laneId,
      ev.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    statusEvents.push(structuredClone(ev));
  }
  statusEvents.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  // 6. Audience lane statuses for included issues.
  //    - If caller is in `audienceLaneId`, use caller's own lane status (already RLS-visible).
  //    - Otherwise, compute the shared status across the wall between `callerLaneId` and
  //      `audienceLaneId` strictly from caller-visible releases and status events so neither
  //      side's unreleased internal status can leak to the other.
  const defaultOpenStatus = input.statuses.find((s) => s.category === 'open')?.id ?? 'open';
  const laneStatuses = new Map<string, LaneStatus>();
  const eventsByIssue = new Map<string, StatusEvent[]>();
  for (const ev of statusEvents) {
    const list = eventsByIssue.get(ev.issueId) ?? [];
    list.push(ev);
    eventsByIssue.set(ev.issueId, list);
  }

  const pairReleases: IssueStatusReleaseRow[] = input.releases
    .filter(
      (r): r is AudienceReleaseRow & { itemKind: 'issue' | 'statusEvent' } =>
        (r.itemKind === 'issue' || r.itemKind === 'statusEvent') &&
        ((r.fromLaneId === callerLaneId && r.toLaneId === audienceLaneId) ||
          (r.fromLaneId === audienceLaneId && r.toLaneId === callerLaneId)),
    )
    .map((r) => ({
      id: r.id,
      itemKind: r.itemKind,
      itemId: r.itemId,
      fromLaneId: r.fromLaneId,
      toLaneId: r.toLaneId,
      releasedAt: r.releasedAt,
    }));

  const callerEventsByIssue = new Map<string, StatusEvent[]>();
  for (const ev of input.statusEvents) {
    const list = callerEventsByIssue.get(ev.issueId) ?? [];
    list.push(ev);
    callerEventsByIssue.set(ev.issueId, list);
  }

  for (const issue of issues) {
    if (audienceLaneId === callerLaneId) {
      const own = input.callerLaneStatuses.get(issue.id);
      if (own) laneStatuses.set(issue.id, { ...own });
      continue;
    }
    const sharedEvents = eventsByIssue.get(issue.id) ?? [];
    if (sharedEvents.length > 0) {
      const latest = sharedEvents.at(-1)!;
      laneStatuses.set(issue.id, { status: latest.to, eventId: latest.id });
      continue;
    }
    const callerStatus = input.callerLaneStatuses.get(issue.id)?.status ?? null;
    const shared = computeIssueSharedState({
      issueId: issue.id,
      callerLaneIds: [callerLaneId],
      isSingleLaneScope: false,
      localStatus: callerStatus,
      statusEvents: callerEventsByIssue.get(issue.id) ?? [],
      releases: pairReleases,
      defaultOpenStatus,
    });
    const status = shared.sharedStatus ?? defaultOpenStatus;
    laneStatuses.set(issue.id, { status, eventId: null });
  }

  // 7. Responses (strictly released to audienceLaneId, or internal to audienceLaneId when caller is in it;
  //    parent issue or markup must be included).
  const responses: OpsResponse[] = [];
  for (const resp of input.responses) {
    if (resp.record.deleted) continue;
    const parentIncluded =
      resp.record.parent.kind === 'issue'
        ? includedIssueIds.has(resp.record.parent.id)
        : includedMarkupIds.has(resp.record.parent.id);
    if (!parentIncluded) continue;
    const rev = resolveAudienceVisibleRev(
      'response',
      resp.record.id,
      resp.originLaneId,
      resp.rev,
      callerLaneId,
      audienceLaneId,
      maxReleasedToAudience,
      maxReleasedToCaller,
      audienceAccessMaxRev,
    );
    if (rev === null) continue;
    const projected = projectRecordAtRev('response', resp.record.id, resp.rev, resp.record, rev, itemVersions);
    if (!projected || projected.deleted) continue;
    responses.push(projected);
  }

  return {
    markups,
    placements,
    raisedOnPlacements,
    issues,
    issueLinks,
    laneStatuses,
    statusEvents,
    responses,
  };
}

function issueSampleTitle(issue: Issue, markupsById: ReadonlyMap<string, MarkupRecord>, linksByIssue: ReadonlyMap<string, string[]>): string {
  if (issue.title.trim()) return issue.title.trim();
  const linked = linksByIssue.get(issue.id) ?? issue.markupIds ?? [];
  for (const mid of linked) {
    const m = markupsById.get(mid);
    if (!m || !isRecord(m.content)) continue;
    const content = m.content as Record<string, unknown>;
    for (const field of ['comment', 'text', 'subject', 'label']) {
      const val = content[field];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  return '';
}

interface LoadedCallerProjectData {
  access: {
    userId: string;
    projectId: string;
    scopeId: string;
    laneId: string;
  };
  audienceLane: { id: string; name: string } | null;
  project: { id: string; name: string; number: string | null; description: string | null };
  statuses: readonly StatusDef[];
  isSingleLaneScope: boolean;
  docRows: { id: string; number: string; title: string; discipline: string | null }[];
  revRows: { id: string; document_id: string; label: string; created_at: Date }[];
  pageRows: { id: string; revision_id: string; position: number; sheet_number: string | null }[];
  markups: { documentId: string; originLaneId: string | null; rev: number; record: MarkupRecord }[];
  placements: { originLaneId: string | null; rev: number; record: Placement }[];
  /** Every visible placement version of visible markups, used only for the revision a markup was raised on. */
  placementVersions: { originLaneId: string | null; rev: number; record: Placement }[];
  issues: { originLaneId: string; rev: number; record: Issue }[];
  issueLinks: { issueId: string; markupId: string }[];
  callerLaneStatuses: Map<string, LaneStatus>;
  statusEvents: StatusEvent[];
  responses: { originLaneId: string; rev: number; record: OpsResponse }[];
  releases: AudienceReleaseRow[];
  itemVersions: Map<string, Record<string, unknown>>;
  sharedTicks: ReadonlyMap<string, readonly SharedTick[]>;
  audienceAccessMaxRev: Map<string, number>;
}

type MarkupRow = { id: string; stream_id: string; origin_lane_id: string | null; rev: number; record_json: unknown };
type PlacementRow = { id: string; markup_id: string; origin_lane_id: string | null; rev: number; record_json: unknown };
type ItemRow = { id: string; origin_lane_id: string; rev: number; record_json: unknown };

/*
 * What another side released to the caller's side and has amended since is exported as it was
 * released: each of these adds those to the rows the caller was given.
 */
async function withSentMarkups(trx: Transaction<Database>, received: Received, rows: readonly MarkupRow[]): Promise<MarkupRow[]> {
  const sent = await lastReleased(trx, 'markup', received.markup, rows);
  return [...rows, ...sent.map((r) => ({ id: r.id, stream_id: r.streamId!, origin_lane_id: r.originLaneId, rev: r.rev, record_json: r.record }))];
}

async function withSentPlacements(trx: Transaction<Database>, received: Received, rows: readonly PlacementRow[]): Promise<PlacementRow[]> {
  const sent = await lastReleased(trx, 'placement', received.placement, rows);
  return [...rows, ...sent.map((r) => ({ id: r.id, markup_id: r.markupId!, origin_lane_id: r.originLaneId, rev: r.rev, record_json: r.record }))];
}

async function withSentItems(trx: Transaction<Database>, kind: 'issue' | 'response', refs: Received['issue'], rows: readonly ItemRow[]): Promise<ItemRow[]> {
  const sent = await lastReleased(trx, kind, refs, rows);
  return [...rows, ...sent.map((r) => ({ id: r.id, origin_lane_id: r.originLaneId, rev: r.rev, record_json: r.record }))];
}

/** Every shared tick in the project, to be read with the rows it is laid over. */
async function projectTicks(trx: Transaction<Database>, projectId: string) {
  const issues = await trx.selectFrom('issues').select('id').where('project_id', '=', projectId).execute();
  return sharedTicks(trx, issues.map((issue) => issue.id));
}

/**
 * Loads all caller-visible project review data strictly under `readAsUser` RLS inside a
 * repeatable-read transaction, validating active membership, optional `audienceLaneId` scope
 * membership, and optional `revisionId` project membership.
 */
async function loadCallerProjectReviewData(
  db: Kysely<Database>,
  userId: string,
  projectId: string,
  options: { audienceLaneId?: string | null; revisionId?: string | null } = {},
): Promise<LoadedCallerProjectData | null> {
  const audienceLaneId = options.audienceLaneId ?? null;
  const revisionId = options.revisionId ?? null;

  const raw = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveProjectAccess(trx, userId, projectId);
      if (!access) return null;

      const project = await trx
        .selectFrom('projects')
        .select(['id', 'name', 'number', 'description'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) return null;

      let audienceLane: { id: string; name: string } | null = null;
      if (audienceLaneId !== null) {
        const laneRow = await trx
          .selectFrom('lanes')
          .select(['id', 'name'])
          .where('id', '=', audienceLaneId)
          .where('project_id', '=', projectId)
          .where('scope_id', '=', access.scopeId)
          .executeTakeFirst();
        if (!laneRow) return null;
        audienceLane = { id: laneRow.id, name: laneRow.name };
      }

      const statuses = await loadProjectStatuses(trx, projectId);
      const scopeLaneCountRow = await trx
        .selectFrom('lanes')
        .select(sql<string>`count(*)`.as('count'))
        .where('scope_id', '=', access.scopeId)
        .executeTakeFirst();
      const isSingleLaneScope = Number(scopeLaneCountRow?.count ?? 1) <= 1;

      const docRows = await trx
        .selectFrom('documents')
        .select(['id', 'number', 'title', 'discipline'])
        .where('project_id', '=', projectId)
        .orderBy('number', 'asc')
        .execute();
      const docIds = docRows.map((d) => d.id);

      const revRows = docIds.length
        ? await trx
            .selectFrom('revisions')
            .select(['id', 'document_id', 'label', 'created_at'])
            .where('document_id', 'in', docIds)
            .where('processing_status', '=', 'ready')
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .execute()
        : [];
      if (revisionId !== null && !revRows.some((r) => r.id === revisionId)) {
        return null;
      }
      const revIds = revRows.map((r) => r.id);

      const pageRows = revIds.length
        ? await trx
            .selectFrom('pages')
            .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
            .select([
              'pages.id as id',
              'pages.revision_id as revision_id',
              'pages.position as position',
              'sheets.sheet_number as sheet_number',
            ])
            .where('pages.revision_id', 'in', revIds)
            .orderBy('pages.position', 'asc')
            .execute()
        : [];

      const received = await findReceived(trx, projectId, access.laneId, docIds);
      // Switch to RLS reader role for all review content tables.
      const ticks = await projectTicks(trx, projectId);
      await readAsUser(trx, userId);

      const currentMarkupRows = docIds.length
        ? await trx
            .selectFrom('markups')
            .select(['id', 'stream_id', 'origin_lane_id', 'rev', 'record_json'])
            .where(sql<boolean>`stream_id = ANY(${docIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const markupRows = await withSentMarkups(trx, received, currentMarkupRows);
      const visibleMarkupIds = markupRows.map((m) => m.id);

      const currentPlacementRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('placements')
            .select(['id', 'markup_id', 'origin_lane_id', 'rev', 'record_json'])
            .where(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const placementRows = await withSentPlacements(trx, received, currentPlacementRows);
      // Every placement version the caller may see, only for where each markup was raised (see
      // `readProjectRegister`). The audience filter then drops those the audience may not see.
      const placementVersionRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('item_versions')
            .select(['item_id', 'version_rev', 'origin_lane_id', 'record_json'])
            .where('project_id', '=', projectId)
            .where('item_kind', '=', 'placement')
            .where(sql<boolean>`record_json->>'markupId' = ANY(${visibleMarkupIds}::text[])`)
            .execute()
        : [];

      const linkRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('issue_links')
            .select(['issue_id', 'markup_id'])
            .where(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`)
            .orderBy('created_at', 'asc')
            .orderBy('issue_id', 'asc')
            .execute()
        : [];

      const currentIssueRows = await trx
        .selectFrom('issues')
        .select(['id', 'origin_lane_id', 'rev', 'record_json'])
        .where('project_id', '=', projectId)
        .where('scope_id', '=', access.scopeId)
        .where('deleted', '=', false)
        .execute();
      const issueRows = await withSentItems(trx, 'issue', received.issue, currentIssueRows);
      const visibleIssueIds = issueRows.map((i) => i.id);

      const laneRows = visibleIssueIds.length
        ? await trx
            .selectFrom('issue_lane_state')
            .select(['issue_id', 'lane_id', 'status', 'status_event_id'])
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .where('lane_id', '=', access.laneId)
            .execute()
        : [];

      const statusEventRows = visibleIssueIds.length
        ? await trx
            .selectFrom('status_events')
            .selectAll()
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .execute()
        : [];

      const currentResponseRows =
        visibleMarkupIds.length || visibleIssueIds.length
          ? await trx
              .selectFrom('responses')
              .select(['id', 'origin_lane_id', 'rev', 'record_json'])
              .where('project_id', '=', projectId)
              .where('deleted', '=', false)
              .where((eb) => {
                const conds = [];
                if (visibleIssueIds.length) conds.push(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`);
                if (visibleMarkupIds.length) conds.push(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`);
                return eb.or(conds);
              })
              .execute()
          : [];
      const responseRows = await withSentItems(
        trx,
        'response',
        received.response.filter(
          (ref) => (ref.issueId !== null && visibleIssueIds.includes(ref.issueId)) || (ref.markupId !== null && visibleMarkupIds.includes(ref.markupId)),
        ),
        currentResponseRows,
      );

      const allVisibleIds = [
        ...new Set([
          ...visibleMarkupIds,
          ...placementRows.map((p) => p.id),
          ...placementVersionRows.map((p) => p.item_id),
          ...visibleIssueIds,
          ...statusEventRows.map((e) => e.id),
          ...responseRows.map((r) => r.id),
        ]),
      ];

      const releaseRows = allVisibleIds.length
        ? await trx
            .selectFrom('releases')
            .select(['id', 'item_kind', 'item_id', 'version_rev', 'from_lane_id', 'to_lane_id', 'released_at'])
            .where('project_id', '=', projectId)
            .where('scope_id', '=', access.scopeId)
            .where('withdrawn_at', 'is', null)
            .where('item_kind', 'in', ['issue', 'markup', 'placement', 'response', 'statusEvent'])
            .where(sql<boolean>`item_id = ANY(${allVisibleIds}::text[])`)
            .orderBy('released_at', 'asc')
            .orderBy('id', 'asc')
            .execute()
        : [];

      const versionRows =
        audienceLaneId !== null && allVisibleIds.length
          ? await trx
              .selectFrom('item_versions')
              .select(['item_kind', 'item_id', 'version_rev', 'record_json'])
              .where('project_id', '=', projectId)
              .where('item_kind', 'in', ['issue', 'markup', 'placement', 'response', 'statusEvent'])
              .where(sql<boolean>`item_id = ANY(${allVisibleIds}::text[])`)
              .execute()
          : [];

      return {
        access,
        audienceLane,
        project,
        statuses,
        isSingleLaneScope,
        docRows,
        revRows,
        pageRows,
        markupRows,
        placementRows,
        placementVersionRows,
        linkRows,
        issueRows,
        laneRows,
        statusEventRows,
        responseRows,
        releaseRows,
        ticks,
        versionRows,
        allVisibleIds,
      };
    });

  if (!raw) return null;

  // When exporting for the caller's own lane, read `item_access` ONLY for the already-RLS-visible
  // ids so private drafts (which have no `item_access` row for the lane) are excluded.
  const audienceAccessMaxRev =
    audienceLaneId !== null && audienceLaneId === raw.access.laneId
      ? await ownSideAccessMaxRev(db, audienceLaneId, raw.allVisibleIds)
      : new Map<string, number>();

  const callerLaneStatuses = new Map<string, LaneStatus>();
  for (const row of raw.laneRows) {
    callerLaneStatuses.set(row.issue_id, { status: row.status, eventId: row.status_event_id });
  }

  const itemVersions = new Map<string, Record<string, unknown>>();
  for (const v of raw.versionRows) {
    if (isRecord(v.record_json)) {
      itemVersions.set(versionKey(v.item_kind as ItemKind, v.item_id, v.version_rev), v.record_json);
    }
  }

  return {
    access: {
      userId: raw.access.userId,
      projectId: raw.access.projectId,
      scopeId: raw.access.scopeId,
      laneId: raw.access.laneId,
    },
    audienceLane: raw.audienceLane,
    project: raw.project,
    statuses: raw.statuses,
    isSingleLaneScope: raw.isSingleLaneScope,
    docRows: raw.docRows,
    revRows: raw.revRows,
    pageRows: raw.pageRows,
    markups: raw.markupRows.map((r) => ({
      documentId: r.stream_id,
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as MarkupRecord,
    })),
    placements: raw.placementRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: withoutPlacementApproval(r.record_json as Placement),
    })),
    placementVersions: raw.placementVersionRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.version_rev,
      record: r.record_json as Placement,
    })),
    issues: raw.issueRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as Issue,
    })),
    issueLinks: raw.linkRows.map((l) => ({ issueId: l.issue_id, markupId: l.markup_id })),
    callerLaneStatuses,
    statusEvents: raw.statusEventRows.map((r) => statusEventFromRow(r)),
    responses: raw.responseRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as OpsResponse,
    })),
    releases: raw.releaseRows.map((r) => ({
      id: r.id,
      itemKind: r.item_kind as ItemKind,
      itemId: r.item_id,
      versionRev: r.version_rev,
      fromLaneId: r.from_lane_id,
      toLaneId: r.to_lane_id,
      releasedAt: r.released_at.getTime(),
    })),
    itemVersions,
    audienceAccessMaxRev,
    sharedTicks: raw.ticks,
  };
}

/**
 * Reads an audience-limited project register for `userId` on `projectId` targeted at `audienceLaneId`.
 * Returns `{ kind: 'denied' }` if `userId` is not an active member or `audienceLaneId` is not a lane
 * in this project's scope.
 */
export async function readAudienceProjectRegister(
  db: Kysely<Database>,
  userId: string,
  projectId: string,
  audienceLaneId: string,
): Promise<ProjectRegisterRead> {
  const loaded = await loadCallerProjectReviewData(db, userId, projectId, { audienceLaneId });
  if (!loaded || !loaded.audienceLane) return { kind: 'denied' };

  const filtered = filterReviewDataForAudience({
    callerLaneId: loaded.access.laneId,
    audienceLaneId,
    statuses: loaded.statuses,
    markups: loaded.markups,
    placements: loaded.placements,
    placementVersions: loaded.placementVersions,
    issues: loaded.issues,
    issueLinks: loaded.issueLinks,
    callerLaneStatuses: loaded.callerLaneStatuses,
    statusEvents: loaded.statusEvents,
    responses: loaded.responses,
    releases: loaded.releases,
    itemVersions: loaded.itemVersions,
    audienceAccessMaxRev: loaded.audienceAccessMaxRev,
      sharedTicks: loaded.sharedTicks,
  });

  // Resolve display names ONLY for users referenced in the audience-filtered output.
  const userIds = new Set<string>();
  for (const m of filtered.markups) userIds.add(m.record.owner.userId);
  for (const i of filtered.issues) userIds.add(i.owner.userId);
  for (const ev of filtered.statusEvents) userIds.add(ev.actor.userId);
  for (const r of filtered.responses) userIds.add(r.owner.userId);

  const names = new Map<string, string>();
  if (userIds.size) {
    const users = await db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', 'in', [...userIds])
      .execute();
    for (const u of users) names.set(u.id, u.name);
  }

  const revisions: RegisterBuildRevision[] = loaded.revRows.map((r, index) => ({
    id: r.id,
    documentId: r.document_id,
    label: r.label,
    order: index,
  }));

  const pages: RegisterBuildPage[] = loaded.pageRows.map((p) => ({
    id: p.id,
    revisionId: p.revision_id,
    position: p.position,
    sheetNumber: p.sheet_number,
  }));

  const register: ProjectRegisterData = buildProjectRegister({
    project: loaded.project,
    laneId: audienceLaneId,
    statuses: loaded.statuses,
    documents: loaded.docRows,
    revisions,
    pages,
    names,
    markups: filtered.markups,
    placements: filtered.placements,
    raisedOnPlacements: filtered.raisedOnPlacements,
    issues: filtered.issues,
    issueLinks: filtered.issueLinks,
    laneStatuses: filtered.laneStatuses,
    statusEvents: filtered.statusEvents,
    releases: [],
    isSingleLaneScope: true,
    responses: filtered.responses,
    generatedAt: new Date().toISOString(),
  });

  return { kind: 'register', register };
}

/**
 * Computes an export preview comparing the caller's own visible items against what `audienceLaneId`
 * may see (or the caller's full view when `audienceLaneId` is null/omitted).
 */
export async function previewAudienceExport(
  db: Kysely<Database>,
  userId: string,
  projectId: string,
  options: { audienceLaneId?: string | null; revisionId?: string | null } = {},
): Promise<AudienceExportPreviewRead> {
  const audienceLaneId = options.audienceLaneId ?? null;
  const revisionId = options.revisionId ?? null;

  const loaded = await loadCallerProjectReviewData(db, userId, projectId, { audienceLaneId, revisionId });
  if (!loaded) return { kind: 'denied' };

  // Optionally restrict caller-visible items to those placed on `revisionId`.
  let callerMarkups = loaded.markups;
  let callerPlacements = loaded.placements;
  let callerIssues = loaded.issues;
  let callerLinks = loaded.issueLinks;
  let callerResponses = loaded.responses;
  let callerStatusEvents = loaded.statusEvents;

  if (revisionId !== null) {
    callerPlacements = loaded.placements.filter(
      // Only confirmed positions are written into a PDF.
      (p) => !p.record.deleted && p.record.revisionId === revisionId && p.record.state === 'confirmed',
    );
    const revMarkupIds = new Set(callerPlacements.map((p) => p.record.markupId));
    callerMarkups = loaded.markups.filter((m) => revMarkupIds.has(m.record.id));
    callerLinks = loaded.issueLinks.filter((l) => revMarkupIds.has(l.markupId));
    const revIssueIds = new Set(callerLinks.map((l) => l.issueId));
    callerIssues = loaded.issues.filter((i) => revIssueIds.has(i.record.id));
    callerResponses = loaded.responses.filter((r) =>
      r.record.parent.kind === 'issue' ? revIssueIds.has(r.record.parent.id) : revMarkupIds.has(r.record.parent.id),
    );
    callerStatusEvents = loaded.statusEvents.filter((ev) => revIssueIds.has(ev.issueId));
  }

  const callerCounts: ExportPreviewCounts = {
    issues: callerIssues.length,
    markups: callerMarkups.length,
    replies: callerResponses.length,
    statusEvents: callerStatusEvents.length,
  };

  let includedIssues: Issue[];
  let includedMarkups: MarkupRecord[];
  let includedLinks: { issueId: string; markupId: string }[];
  let includedLaneStatuses: Map<string, LaneStatus>;
  let includedCounts: ExportPreviewCounts;

  if (audienceLaneId === null) {
    includedIssues = callerIssues.map((i) => i.record);
    includedMarkups = callerMarkups.map((m) => m.record);
    includedLinks = callerLinks;
    includedLaneStatuses = loaded.callerLaneStatuses;
    includedCounts = { ...callerCounts };
  } else {
    const filtered = filterReviewDataForAudience({
      callerLaneId: loaded.access.laneId,
      audienceLaneId,
      statuses: loaded.statuses,
      markups: callerMarkups,
      placements: callerPlacements,
      issues: callerIssues,
      issueLinks: callerLinks,
      callerLaneStatuses: loaded.callerLaneStatuses,
      statusEvents: callerStatusEvents,
      responses: callerResponses,
      releases: loaded.releases,
      itemVersions: loaded.itemVersions,
      audienceAccessMaxRev: loaded.audienceAccessMaxRev,
      sharedTicks: loaded.sharedTicks,
    });
    includedIssues = filtered.issues;
    includedMarkups = filtered.markups.map((m) => m.record);
    includedLinks = filtered.issueLinks;
    includedLaneStatuses = filtered.laneStatuses;
    includedCounts = {
      issues: filtered.issues.length,
      markups: filtered.markups.length,
      replies: filtered.responses.length,
      statusEvents: filtered.statusEvents.length,
    };
  }

  const excluded: ExportPreviewCounts = {
    issues: Math.max(0, callerCounts.issues - includedCounts.issues),
    markups: Math.max(0, callerCounts.markups - includedCounts.markups),
    replies: Math.max(0, callerCounts.replies - includedCounts.replies),
    statusEvents: Math.max(0, callerCounts.statusEvents - includedCounts.statusEvents),
  };

  const markupsById = new Map<string, MarkupRecord>(includedMarkups.map((m) => [m.id, m]));
  const linksByIssue = new Map<string, string[]>();
  for (const link of includedLinks) {
    const list = linksByIssue.get(link.issueId) ?? [];
    list.push(link.markupId);
    linksByIssue.set(link.issueId, list);
  }

  const sortedIssues = [...includedIssues].sort((a, b) => {
    const aHas = a.number !== null;
    const bHas = b.number !== null;
    if (aHas && bHas && a.number !== b.number) return a.number! - b.number!;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const sampleIssues: ExportPreviewSampleIssue[] = sortedIssues.slice(0, SAMPLE_ISSUES_LIMIT).map((iss) => ({
    issueId: iss.id,
    issueNumber: iss.number,
    tempLabel: iss.number === null ? issueTempLabel(iss.id) : null,
    title: issueSampleTitle(iss, markupsById, linksByIssue),
    statusId: includedLaneStatuses.get(iss.id)?.status ?? 'none',
  }));

  let unconfirmedOpen = 0;
  const documentId = loaded.revRows.find((r) => r.id === revisionId)?.document_id;
  if (revisionId !== null && documentId) {
    const carry = await readCarryList(db, userId, { projectId, documentId, revisionId });
    let unconfirmed = carry?.items.filter((i) => i.placement?.state !== 'confirmed') ?? [];
    if (audienceLaneId !== null) {
      // Only comments this audience would be given at all, wherever they stand.
      const theirs = filterReviewDataForAudience({
        callerLaneId: loaded.access.laneId,
        audienceLaneId,
        statuses: loaded.statuses,
        markups: loaded.markups,
        placements: [],
        issues: [],
        issueLinks: [],
        callerLaneStatuses: loaded.callerLaneStatuses,
        statusEvents: [],
        responses: [],
        releases: loaded.releases,
        itemVersions: loaded.itemVersions,
        audienceAccessMaxRev: loaded.audienceAccessMaxRev,
      sharedTicks: loaded.sharedTicks,
      });
      const ids = new Set(theirs.markups.map((m) => m.record.id));
      unconfirmed = unconfirmed.filter((i) => ids.has(i.markupId));
    }
    unconfirmedOpen = unconfirmed.length;
  }

  return {
    kind: 'preview',
    preview: {
      audienceLane: loaded.audienceLane,
      included: includedCounts,
      excluded,
      sampleIssues,
      unconfirmedOpen,
    },
  };
}

export type AudienceRevisionSnapshotRead =
  | { kind: 'denied' }
  | {
      kind: 'snapshot';
      laneId: string;
      state: OpsState;
      members: { userId: string; name: string }[];
    };

/**
 * Reads an audience-limited `OpsState` snapshot for one document (for annotated PDF export).
 * Strictly intersects caller RLS visibility with `audienceLaneId` visibility and resolves member
 * names ONLY for users referenced in the filtered output.
 */
export async function readAudienceRevisionSnapshot(
  db: Kysely<Database>,
  userId: string,
  projectId: string,
  documentId: string,
  audienceLaneId: string,
): Promise<AudienceRevisionSnapshotRead> {
  const raw = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveDocumentAccess(trx, userId, documentId);
      if (!access || access.projectId !== projectId) return null;

      const laneRow = await trx
        .selectFrom('lanes')
        .select(['id', 'name'])
        .where('id', '=', audienceLaneId)
        .where('project_id', '=', projectId)
        .where('scope_id', '=', access.scopeId)
        .executeTakeFirst();
      if (!laneRow) return null;

      const statuses = await loadProjectStatuses(trx, projectId);

      const received = await findReceived(trx, projectId, access.laneId, [documentId]);
      const ticks = await projectTicks(trx, projectId);
      await readAsUser(trx, userId);

      const currentMarkupRows = await trx
        .selectFrom('markups')
        .select(['id', 'stream_id', 'origin_lane_id', 'rev', 'record_json'])
        .where('stream_id', '=', documentId)
        .where('deleted', '=', false)
        .execute();
      const markupRows = await withSentMarkups(trx, received, currentMarkupRows);
      const visibleMarkupIds = markupRows.map((m) => m.id);

      const currentPlacementRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('placements')
            .select(['id', 'markup_id', 'origin_lane_id', 'rev', 'record_json'])
            .where(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const placementRows = await withSentPlacements(trx, received, currentPlacementRows);

      const linkRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('issue_links')
            .select(['issue_id', 'markup_id'])
            .where(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`)
            .execute()
        : [];
      const linkedIssueIds = [...new Set(linkRows.map((l) => l.issue_id))];

      const currentIssueRows = linkedIssueIds.length
        ? await trx
            .selectFrom('issues')
            .select(['id', 'origin_lane_id', 'rev', 'record_json'])
            .where(sql<boolean>`id = ANY(${linkedIssueIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const issueRows = await withSentItems(trx, 'issue', received.issue.filter((ref) => linkedIssueIds.includes(ref.id)), currentIssueRows);
      const visibleIssueIds = issueRows.map((i) => i.id);

      const laneRows = visibleIssueIds.length
        ? await trx
            .selectFrom('issue_lane_state')
            .select(['issue_id', 'lane_id', 'status', 'status_event_id'])
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .where('lane_id', '=', access.laneId)
            .execute()
        : [];

      const statusEventRows = visibleIssueIds.length
        ? await trx
            .selectFrom('status_events')
            .selectAll()
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .execute()
        : [];

      const currentResponseRows =
        visibleMarkupIds.length || visibleIssueIds.length
          ? await trx
              .selectFrom('responses')
              .select(['id', 'origin_lane_id', 'rev', 'record_json'])
              .where('project_id', '=', projectId)
              .where('deleted', '=', false)
              .where((eb) => {
                const conds = [];
                if (visibleIssueIds.length) conds.push(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`);
                if (visibleMarkupIds.length) conds.push(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`);
                return eb.or(conds);
              })
              .execute()
          : [];
      const responseRows = await withSentItems(
        trx,
        'response',
        received.response.filter(
          (ref) => (ref.issueId !== null && visibleIssueIds.includes(ref.issueId)) || (ref.markupId !== null && visibleMarkupIds.includes(ref.markupId)),
        ),
        currentResponseRows,
      );

      const allVisibleIds = [
        ...new Set([
          ...visibleMarkupIds,
          ...placementRows.map((p) => p.id),
          ...visibleIssueIds,
          ...statusEventRows.map((e) => e.id),
          ...responseRows.map((r) => r.id),
        ]),
      ];

      const releaseRows = allVisibleIds.length
        ? await trx
            .selectFrom('releases')
            .select(['id', 'item_kind', 'item_id', 'version_rev', 'from_lane_id', 'to_lane_id', 'released_at'])
            .where('project_id', '=', projectId)
            .where('scope_id', '=', access.scopeId)
            .where('withdrawn_at', 'is', null)
            .where('item_kind', 'in', ['issue', 'markup', 'placement', 'response', 'statusEvent'])
            .where(sql<boolean>`item_id = ANY(${allVisibleIds}::text[])`)
            .orderBy('released_at', 'asc')
            .orderBy('id', 'asc')
            .execute()
        : [];

      const versionRows = allVisibleIds.length
        ? await trx
            .selectFrom('item_versions')
            .select(['item_kind', 'item_id', 'version_rev', 'record_json'])
            .where('project_id', '=', projectId)
            .where('item_kind', 'in', ['issue', 'markup', 'placement', 'response', 'statusEvent'])
            .where(sql<boolean>`item_id = ANY(${allVisibleIds}::text[])`)
            .execute()
        : [];

      return {
        access,
        statuses,
        markupRows,
        placementRows,
        linkRows,
        issueRows,
        laneRows,
        statusEventRows,
        responseRows,
        releaseRows,
        ticks,
        versionRows,
        allVisibleIds,
      };
    });

  if (!raw) return { kind: 'denied' };

  const audienceAccessMaxRev =
    audienceLaneId === raw.access.laneId
      ? await ownSideAccessMaxRev(db, audienceLaneId, raw.allVisibleIds)
      : new Map<string, number>();

  const callerLaneStatuses = new Map<string, LaneStatus>();
  for (const row of raw.laneRows) {
    callerLaneStatuses.set(row.issue_id, { status: row.status, eventId: row.status_event_id });
  }

  const itemVersions = new Map<string, Record<string, unknown>>();
  for (const v of raw.versionRows) {
    if (isRecord(v.record_json)) {
      itemVersions.set(versionKey(v.item_kind as ItemKind, v.item_id, v.version_rev), v.record_json);
    }
  }

  const filtered = filterReviewDataForAudience({
    callerLaneId: raw.access.laneId,
    audienceLaneId,
    statuses: raw.statuses,
    markups: raw.markupRows.map((r) => ({
      documentId: r.stream_id,
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as MarkupRecord,
    })),
    placements: raw.placementRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: withoutPlacementApproval(r.record_json as Placement),
    })),
    issues: raw.issueRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as Issue,
    })),
    issueLinks: raw.linkRows.map((l) => ({ issueId: l.issue_id, markupId: l.markup_id })),
    callerLaneStatuses,
    statusEvents: raw.statusEventRows.map((r) => statusEventFromRow(r)),
    responses: raw.responseRows.map((r) => ({
      originLaneId: r.origin_lane_id,
      rev: r.rev,
      record: r.record_json as OpsResponse,
    })),
    releases: raw.releaseRows.map((r) => ({
      id: r.id,
      itemKind: r.item_kind as ItemKind,
      itemId: r.item_id,
      versionRev: r.version_rev,
      fromLaneId: r.from_lane_id,
      toLaneId: r.to_lane_id,
      releasedAt: r.released_at.getTime(),
    })),
    itemVersions,
    audienceAccessMaxRev,
    sharedTicks: raw.ticks,
  });

  const markups: Record<string, MarkupRecord> = {};
  const userIds = new Set<string>();
  for (const m of filtered.markups) {
    markups[m.record.id] = m.record;
    userIds.add(m.record.owner.userId);
  }
  const placements: Record<string, Placement> = {};
  for (const p of filtered.placements) placements[p.id] = p;
  const issues: Record<string, Issue> = {};
  for (const i of filtered.issues) {
    issues[i.id] = i;
    userIds.add(i.owner.userId);
  }
  const laneStatus: Record<string, Record<string, LaneStatus>> = Object.fromEntries(
    Array.from(filtered.laneStatuses.entries(), ([issueId, status]) => [
      issueId,
      Object.fromEntries([[audienceLaneId, status]]),
    ]),
  );
  const statusEvents: Record<string, StatusEvent> = {};
  for (const ev of filtered.statusEvents) {
    // Normalize `laneId` to `audienceLaneId` so `projectMarkups(..., { laneId: audienceLaneId })`
    // includes every released status event for this audience and excludes nothing that passed the filter.
    statusEvents[ev.id] = { ...ev, laneId: audienceLaneId };
    userIds.add(ev.actor.userId);
  }
  const responses: Record<string, OpsResponse> = {};
  for (const r of filtered.responses) {
    responses[r.id] = r;
    userIds.add(r.owner.userId);
  }

  const members: { userId: string; name: string }[] = [];
  if (userIds.size) {
    const users = await db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', 'in', [...userIds])
      .execute();
    for (const u of users) members.push({ userId: u.id, name: u.name });
  }

  return {
    kind: 'snapshot',
    laneId: audienceLaneId,
    state: {
      ...emptyState(),
      markups,
      placements,
      issues,
      laneStatus,
      statusEvents,
      responses,
    },
    members,
  };
}
