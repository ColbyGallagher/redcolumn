import type { Issue, MarkupGeometry, MarkupRecord, Placement, PlacementMethod, PlacementState, PlacementUnfoundReason, StatusDef } from '@nb/ops';
import { sql, type Kysely } from 'kysely';
import type { Database, ProjectRole } from './db.ts';
import { loadProjectStatuses, policyConfig, resolveDocumentAccess } from './documentAccess.ts';
import { findReceived, lastReleased } from './received.ts';
import { readAsUser } from './syncFeed.ts';

/*
 * The open comments of earlier revisions, as they stand on a newer one. A comment is one markup with
 * a placement per revision, so carrying it makes a placement and never a copy. The server has no PDF
 * renderer, so the browser aligns the sheets and writes what it finds as ordinary placement
 * operations; this says what there is to place and where each belongs.
 *
 * Nothing here is stored. A comment with no placement on the revision is in the list because it is
 * open, so one that was never aligned, or whose sheet has no page here, cannot drop out of sight.
 *
 * Walls: content is read under row-level security as the person asking. A placement belongs to the
 * lane its markup started in and reaches another lane only when released to it, so until then that
 * lane reads exactly what it would if nothing had been carried. Only someone in the markup's lane who
 * wrote it, or a project admin there, may place it.
 */

/**
 * Why a comment cannot be given a page on this revision:
 * - `sheet_match_unconfirmed`: nobody has said yet which sheets the new pages continue;
 * - `sheet_not_in_revision`: the revision has no page of the comment's sheet;
 * - `no_sheet`: the page it is on was never matched to a sheet.
 */
export type CarryBlocked = 'sheet_match_unconfirmed' | 'sheet_not_in_revision' | 'no_sheet';

export interface CarrySource {
  revisionId: string;
  revisionLabel: string;
  pageId: string;
  pageIndex: number;
  sheetNumber: string | null;
  geometry: MarkupGeometry;
}

export interface CarryPlacement {
  id: string;
  pageId: string;
  pageIndex: number;
  method: PlacementMethod;
  confidence: number | null;
  state: PlacementState;
  reason: PlacementUnfoundReason | null;
  geometry: MarkupGeometry;
  /** The versions an operation changing it is based on. */
  geometryVersion: number;
  stateVersion: number;
  /** Whether a release has already taken it to another lane. Told only to someone who may change it. */
  sentAcross: boolean;
  /** Sent, in a project that lets nothing sent be changed. */
  held?: boolean;
}

export interface CarryItem {
  markupId: string;
  markupType: string;
  /** The comment's text, or its subject, for telling items apart. */
  title: string;
  issueId: string | null;
  issueNumber: number | null;
  /** Where it was last confirmed before this revision. */
  source: CarrySource;
  /** The page of the same sheet on this revision, or null with `blocked` saying why there is none. */
  targetPageId: string | null;
  blocked: CarryBlocked | null;
  /** Its placement on this revision, if the reader can see one. */
  placement: CarryPlacement | null;
  canPlace: boolean;
}

export interface CarryList {
  revisionId: string;
  streamId: string;
  pages: { id: string; pageIndex: number; sheetNumber: string | null; width: number; height: number }[];
  items: CarryItem[];
}

export interface CarryBuildInput {
  revisionId: string;
  streamId: string;
  userId: string;
  role: ProjectRole;
  laneId: string;
  statuses: readonly StatusDef[];
  /** The document's revisions that finished processing, oldest first. */
  revisions: readonly { id: string; label: string; sheetMatch: 'proposed' | 'confirmed' | null }[];
  pages: readonly { id: string; revisionId: string; position: number; sheetId: string | null; sheetNumber: string | null; width: number; height: number }[];
  markups: readonly { record: MarkupRecord; originLaneId: string | null }[];
  placements: readonly Placement[];
  /** Live issues, with the markups they are linked to in the order they were linked. */
  issues: readonly Issue[];
  issueLinks: readonly { issueId: string; markupId: string }[];
  /** Each issue's status in the reader's lane. */
  laneStatuses: ReadonlyMap<string, string>;
  /** The placements the reader's lane has released to another, and not withdrawn. */
  sentPlacementIds?: ReadonlySet<string>;
  /** Whether this project stops what has been sent from being changed. */
  amendmentsOff?: boolean;
  /** When true, reviewers on the same side may place/edit anyone's comments. */
  reviewersMayEditAny?: boolean;
  onlyAuthorMayEdit?: boolean;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The list for one revision, or null when the revision is not one of those given. */
export function buildCarryList(input: CarryBuildInput): CarryList | null {
  const order = new Map(input.revisions.map((r, i) => [r.id, i]));
  const target = order.get(input.revisionId);
  if (target === undefined) return null;
  const revision = input.revisions[target]!;

  const pageById = new Map<string, CarryBuildInput['pages'][number] & { pageIndex: number }>();
  const pagesByRevision = new Map<string, number>();
  for (const page of [...input.pages].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))) {
    const pageIndex = pagesByRevision.get(page.revisionId) ?? 0;
    pagesByRevision.set(page.revisionId, pageIndex + 1);
    pageById.set(page.id, { ...page, pageIndex });
  }
  const targetPages = [...pageById.values()].filter((p) => p.revisionId === input.revisionId).sort((a, b) => a.pageIndex - b.pageIndex);
  const targetBySheet = new Map(targetPages.flatMap((p) => (p.sheetId ? [[p.sheetId, p] as const] : [])));

  const issueById = new Map(input.issues.filter((i) => !i.deleted).map((i) => [i.id, i]));
  const issueByMarkup = new Map<string, Issue>();
  for (const link of input.issueLinks) {
    const issue = issueById.get(link.issueId);
    if (issue && !issueByMarkup.has(link.markupId)) issueByMarkup.set(link.markupId, issue);
  }
  const category = new Map(input.statuses.map((s) => [s.id, s.category]));

  const placementsByMarkup = new Map<string, Placement[]>();
  for (const placement of input.placements) {
    if (placement.deleted) continue;
    const list = placementsByMarkup.get(placement.markupId) ?? [];
    list.push(placement);
    placementsByMarkup.set(placement.markupId, list);
  }

  const items: CarryItem[] = [];
  for (const { record, originLaneId } of input.markups) {
    if (record.deleted) continue;
    const issue = issueByMarkup.get(record.id);
    const status = issue ? input.laneStatuses.get(issue.id) : undefined;
    // A comment with no issue, or whose status this lane has not been told, is open: never dropped.
    const meaning = status === undefined ? undefined : category.get(status);
    if (meaning === 'closed' || meaning === 'void') continue;

    const placements = placementsByMarkup.get(record.id) ?? [];
    // Its places on earlier revisions, newest first.
    const earlier = placements
      .filter((p) => {
        const at = order.get(p.revisionId);
        return at !== undefined && at < target && p.state !== 'not_found' && pageById.get(p.pageId)?.revisionId === p.revisionId;
      })
      .sort((a, b) => order.get(b.revisionId)! - order.get(a.revisionId)!);
    if (!earlier.length) continue;
    // Start from a position a person has confirmed, so one unchecked guess is never built on
    // another, and from one whose page has a sheet where there is a choice.
    const confirmed = earlier.filter((p) => p.state === 'confirmed');
    const usable = confirmed.length ? confirmed : earlier;
    const from = usable.find((p) => pageById.get(p.pageId)!.sheetId) ?? usable[0]!;
    const fromPage = pageById.get(from.pageId)!;

    const here = placements.find((p) => p.revisionId === input.revisionId && pageById.get(p.pageId)?.revisionId === input.revisionId);
    let blocked: CarryBlocked | null = null;
    let targetPageId: string | null = null;
    if (revision.sheetMatch === 'proposed') blocked = 'sheet_match_unconfirmed';
    else if (!fromPage.sheetId) blocked = 'no_sheet';
    else {
      targetPageId = targetBySheet.get(fromPage.sheetId)?.id ?? null;
      if (!targetPageId) blocked = 'sheet_not_in_revision';
    }

    const content = record.content as unknown as Record<string, unknown>;
    const canPlace =
      input.role !== 'viewer' &&
      originLaneId === input.laneId &&
      (record.owner.userId === input.userId ||
        (!input.onlyAuthorMayEdit && (input.role === 'project_admin' || (input.reviewersMayEditAny === true && input.role === 'reviewer'))));
    // Sent, and the project lets nothing sent be changed: it stays where it is.
    const held = canPlace && !!input.amendmentsOff && !!here && !!input.sentPlacementIds?.has(here.id);
    items.push({
      markupId: record.id,
      markupType: record.type,
      title: text(content.comment) || text(content.text) || text(content.subject),
      issueId: issue?.id ?? null,
      issueNumber: issue?.number ?? null,
      source: {
        revisionId: from.revisionId,
        revisionLabel: input.revisions[order.get(from.revisionId)!]!.label,
        pageId: from.pageId,
        pageIndex: fromPage.pageIndex,
        sheetNumber: fromPage.sheetNumber,
        geometry: from.geometry,
      },
      targetPageId,
      blocked,
      placement: here
        ? {
            id: here.id,
            pageId: here.pageId,
            pageIndex: pageById.get(here.pageId)!.pageIndex,
            method: here.method,
            confidence: here.confidence,
            state: here.state,
            reason: here.reason ?? null,
            geometry: here.geometry,
            geometryVersion: here.versions.geometry?.v ?? 0,
            stateVersion: here.versions.state?.v ?? 0,
            sentAcross: canPlace && !!input.sentPlacementIds?.has(here.id),
            ...(held ? { held: true } : {}),
          }
        : null,
      canPlace: canPlace && !held,
    });
  }
  items.sort(
    (a, b) =>
      (a.issueNumber ?? Infinity) - (b.issueNumber ?? Infinity) || a.source.pageIndex - b.source.pageIndex || a.markupId.localeCompare(b.markupId),
  );

  return {
    revisionId: input.revisionId,
    streamId: input.streamId,
    pages: targetPages.map((p) => ({ id: p.id, pageIndex: p.pageIndex, sheetNumber: p.sheetNumber, width: p.width, height: p.height })),
    items,
  };
}

/** The list for a revision as `userId` may see it, or null when they cannot open it. */
export async function readCarryList(
  db: Kysely<Database>,
  userId: string,
  params: { projectId: string; documentId: string; revisionId: string },
): Promise<CarryList | null> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveDocumentAccess(trx, userId, params.documentId);
      if (!access || access.projectId !== params.projectId) return null;
      const statuses = await loadProjectStatuses(trx, access.projectId);
      const revisions = await trx
        .selectFrom('revisions')
        .leftJoin('revision_sheet_matches', 'revision_sheet_matches.revision_id', 'revisions.id')
        .select(['revisions.id as id', 'revisions.label as label', 'revision_sheet_matches.state as sheet_match'])
        .where('revisions.document_id', '=', params.documentId)
        .where('revisions.processing_status', '=', 'ready')
        .orderBy('revisions.created_at', 'asc')
        .orderBy('revisions.id', 'asc')
        .execute();
      if (!revisions.some((r) => r.id === params.revisionId)) return null;
      const pages = await trx
        .selectFrom('pages')
        .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
        .select([
          'pages.id as id',
          'pages.revision_id as revision_id',
          'pages.position as position',
          'pages.width as width',
          'pages.height as height',
          'pages.sheet_id as sheet_id',
          'sheets.sheet_number as sheet_number',
        ])
        .where(
          'pages.revision_id',
          'in',
          revisions.map((r) => r.id),
        )
        .execute();

      // Read before dropping to the reader's role, and only what their own lane sent out.
      const sent = await trx
        .selectFrom('releases')
        .innerJoin('placements', 'placements.id', 'releases.item_id')
        .select('releases.item_id as id')
        .where('releases.item_kind', '=', 'placement')
        .where('releases.from_lane_id', '=', access.laneId)
        .where('releases.to_lane_id', '!=', access.laneId)
        .where('releases.withdrawn_at', 'is', null)
        .where('placements.stream_id', '=', params.documentId)
        .where('placements.revision_id', '=', params.revisionId)
        .execute();

      const received = await findReceived(trx, params.projectId, access.laneId, [params.documentId]);
      // Review content is read as the person asking, so walls and drafts hold.
      await readAsUser(trx, userId);
      const currentMarkups = await trx
        .selectFrom('markups')
        .select(['id', 'origin_lane_id', 'record_json'])
        .where('stream_id', '=', params.documentId)
        .where('deleted', '=', false)
        .execute();
      const markups = [
        ...currentMarkups,
        ...(await lastReleased(trx, 'markup', received.markup, currentMarkups)).map((r) => ({ id: r.id, origin_lane_id: r.originLaneId, record_json: r.record })),
      ];
      const markupIds = markups.map((m) => m.id);
      const anyMarkup = sql<boolean>`markup_id = ANY(${markupIds}::text[])`;
      const currentPlacements = await trx.selectFrom('placements').select(['id', 'record_json']).where(anyMarkup).where('deleted', '=', false).execute();
      const placements = [
        ...currentPlacements,
        ...(await lastReleased(trx, 'placement', received.placement, currentPlacements)).map((r) => ({ id: r.id, record_json: r.record })),
      ];
      const links = await trx
        .selectFrom('issue_links')
        .select(['issue_id', 'markup_id'])
        .where(anyMarkup)
        .orderBy('created_at', 'asc')
        .orderBy('issue_id', 'asc')
        .execute();
      const issueIds = [...new Set(links.map((l) => l.issue_id))];
      const anyIssue = sql<boolean>`id = ANY(${issueIds}::text[])`;
      const currentIssues = await trx.selectFrom('issues').select(['id', 'number', 'record_json']).where(anyIssue).where('deleted', '=', false).execute();
      const sentIssues = await lastReleased(trx, 'issue', received.issue.filter((ref) => issueIds.includes(ref.id)), currentIssues);
      const issues = [...currentIssues, ...sentIssues.map((r) => ({ id: r.id, number: (r.record as Issue).number, record_json: r.record }))];
      const lanes = await trx
        .selectFrom('issue_lane_state')
        .select(['issue_id', 'status'])
        .where(sql<boolean>`issue_id = ANY(${issueIds}::text[])`)
        .where('lane_id', '=', access.laneId)
        .execute();

      return buildCarryList({
        revisionId: params.revisionId,
        streamId: params.documentId,
        userId,
        role: access.role,
        laneId: access.laneId,
        reviewersMayEditAny: access.reviewersMayEditAny,
        onlyAuthorMayEdit: access.onlyAuthorMayEdit,
        statuses,
        revisions: revisions.map((r) => ({ id: r.id, label: r.label, sheetMatch: r.sheet_match })),
        pages: pages.map((p) => ({
          id: p.id,
          revisionId: p.revision_id,
          position: p.position,
          sheetId: p.sheet_id,
          sheetNumber: p.sheet_number,
          width: p.width,
          height: p.height,
        })),
        markups: markups.map((m) => ({ record: m.record_json as MarkupRecord, originLaneId: m.origin_lane_id })),
        placements: placements.map((p) => p.record_json as Placement),
        issues: issues.map((i) => ({ ...(i.record_json as Issue), id: i.id, number: i.number })),
        issueLinks: links.map((l) => ({ issueId: l.issue_id, markupId: l.markup_id })),
        laneStatuses: new Map(lanes.map((l) => [l.issue_id, l.status])),
        sentPlacementIds: new Set(sent.map((s) => s.id)),
        amendmentsOff: !policyConfig(access, statuses).process.allowAmendmentWhileOpen,
      });
    });
}
