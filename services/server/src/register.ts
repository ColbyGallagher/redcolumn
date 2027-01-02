import type { Issue, LaneStatus, MarkupRecord, Placement, Response as OpsResponse, StatusDef, StatusEvent } from '@nb/ops';
import { itemKey } from '@nb/policy';
import type { StatusRules } from '@nb/sync';
import { sql, type Kysely } from 'kysely';
import type { Database, ProjectRole } from './db.ts';
import {
  loadProjectStatuses,
  loadReleasedTo,
  loadResponders,
  resolveProjectAccess,
  statusRules,
  type ItemRows,
  type ProjectAccess,
  type StoredItemRow,
} from './documentAccess.ts';
import { issueTempLabel, statusEventFromRow } from './issueRows.ts';
import { computeIssueSharedState, type IssueStatusReleaseRow } from './laneStatus.ts';
import {
  computeEntryPermissions,
  type RegisterDenyCode,
  type RegisterEntryPermissions,
  type RegisterReplyPermissions,
} from './registerPermissions.ts';
import { findReceived, lastReleased } from './received.ts';
import { readAsUser } from './syncFeed.ts';

export type { RegisterDenyCode, RegisterEntryPermissions, RegisterReplyPermissions };

/*
 * A project's live comment and issue register across all of its documents. Content tables are read
 * under row-level security as the requesting user (`readAsUser`), so drafts or lanes hidden from
 * them never appear in the register. Non-members receive the same 404 as a missing project.
 */

export interface ProjectRegisterReply {
  id: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: number;
  parentId: string | null;
  kind: 'reply' | 'formal' | 'note';
  /** Version of the reply body field group, for optimistic concurrency (`basedOn`). */
  bodyVersion?: number;
  canEdit?: boolean;
  canDelete?: boolean;
  editReason?: RegisterDenyCode;
  deleteReason?: RegisterDenyCode;
}

export interface RegisterEntryVersions {
  comment: number;
  text: number;
  subject: number;
  checked: number;
}

export interface ProjectRegisterStatusEvent {
  id: string;
  from: string | null;
  to: string;
  actorId: string;
  actorName: string;
  at: number;
  note: string | null;
}

export interface ProjectRegisterEntry {
  markupId: string;
  issueId: string | null;
  issueNumber: number | null;
  /** `Draft-XXXX` for an issue that has no number yet; `null` for a numbered issue or a markup without one. */
  issueTempLabel: string | null;
  statusId: string;
  sharedStatus: string | null;
  statusDivergesFromShared: boolean;
  pendingStatusEventId: string | null;
  checked: boolean;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  discipline: string | null;
  /** The newest revision the markup is placed on, where the page and sheet below are. */
  revisionId: string;
  revisionLabel: string;
  /** The revision of the markup's original placement: where the comment was raised. */
  revisionRaisedOnId: string;
  revisionRaisedOnLabel: string;
  pageIndex: number;
  sheetNumber: string;
  markupType: string;
  subject: string;
  label: string;
  comment: string;
  text: string;
  color: string;
  authorId: string;
  authorName: string;
  /** Name and timestamp of whoever last edited the wording when different from the original author (same side only). */
  modifiedByName?: string | null;
  wordingModifiedAt?: number | null;
  createdAt: number;
  modifiedAt: number;
  replies: ProjectRegisterReply[];
  statusHistory: ProjectRegisterStatusEvent[];
  closedById: string | null;
  closedByName: string | null;
  closedAt: number | null;
  /**
   * The revision named by the closing status event shown in `closedBy`/`closedAt`: the one the
   * person closing it was checking. Null while open, or when that event records no revision (data
   * imported or written before revisions were recorded) or names a revision the reader cannot see.
   */
  revisionCheckedId: string | null;
  revisionCheckedLabel: string | null;
  /** Group id when this markup is grouped with other markups as one comment. */
  groupId?: string | null;
  /** Field-group versions for optimistic concurrency (`basedOn`) when editing from the register. */
  versions?: RegisterEntryVersions;
  /** Server-evaluated permissions for the requesting user from `@nb/policy`. */
  permissions?: RegisterEntryPermissions;
}

export interface ProjectRegisterDocument {
  id: string;
  number: string;
  title: string;
  discipline: string | null;
  latestRevisionId: string | null;
  latestRevisionLabel: string | null;
}

export interface ProjectRegisterData {
  project: {
    id: string;
    name: string;
    number: string | null;
    description: string | null;
  };
  statuses: StatusDef[];
  documents: ProjectRegisterDocument[];
  entries: ProjectRegisterEntry[];
  generatedAt: string;
  /** Editing context for the requesting user (omitted for audience-preview exports). */
  scopeId?: string;
  laneId?: string;
  actorId?: string;
  role?: ProjectRole;
  sessionState?: 'open' | 'locked' | 'closed' | null;
  rules?: StatusRules;
}

export type ProjectRegisterRead = { kind: 'denied' } | { kind: 'register'; register: ProjectRegisterData };

export interface RegisterBuildDocument {
  id: string;
  number: string;
  title: string;
  discipline: string | null;
}

export interface RegisterBuildRevision {
  id: string;
  documentId: string;
  label: string;
  /** Monotonic order within the document (higher is newer). */
  order: number;
}

export interface RegisterBuildPage {
  id: string;
  revisionId: string;
  position: number;
  sheetNumber: string | null;
}

export interface RegisterBuildInput {
  project: { id: string; name: string; number: string | null; description: string | null };
  laneId: string;
  statuses: readonly StatusDef[];
  documents: readonly RegisterBuildDocument[];
  revisions: readonly RegisterBuildRevision[];
  pages: readonly RegisterBuildPage[];
  names: ReadonlyMap<string, string>;
  markups: readonly { documentId: string; record: MarkupRecord }[];
  placements: readonly Placement[];
  /**
   * More placements, earlier versions and soft-deleted ones included, used only to find the revision
   * each markup was raised on, so deleting its original placement does not move it. Never listed or
   * shown. Every one must be a version the register's reader may see.
   */
  raisedOnPlacements?: readonly Placement[];
  issues: readonly Issue[];
  issueLinks: readonly { issueId: string; markupId: string }[];
  laneStatuses: ReadonlyMap<string, LaneStatus>;
  statusEvents: readonly StatusEvent[];
  releases?: readonly IssueStatusReleaseRow[];
  isSingleLaneScope?: boolean;
  responses: readonly OpsResponse[];
  generatedAt: string;
  /** Optional access & item metadata used to compute `@nb/policy` edit permissions per row. */
  access?: ProjectAccess;
  itemRows?: ItemRows;
}

const UNKNOWN_USER = 'Unknown user';

function resolveName(names: ReadonlyMap<string, string>, userId: string): string {
  return names.get(userId) ?? UNKNOWN_USER;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strokeColor(content: Record<string, unknown>): string {
  const style = content.style;
  if (style && typeof style === 'object' && typeof (style as { stroke?: unknown }).stroke === 'string') {
    return (style as { stroke: string }).stroke;
  }
  return '';
}

/**
 * Pure projection of a project's documents, markups, placements, issues, status events and
 * responses into a sorted project register. Separated from the database read for direct unit
 * testing.
 */
export function buildProjectRegister(input: RegisterBuildInput): ProjectRegisterData {
  const statusById = new Map<string, StatusDef>(input.statuses.map((s) => [s.id, s]));
  const docById = new Map<string, RegisterBuildDocument>(input.documents.map((d) => [d.id, d]));

  const revById = new Map<string, RegisterBuildRevision>();
  const latestRevByDoc = new Map<string, RegisterBuildRevision>();
  for (const rev of input.revisions) {
    revById.set(rev.id, rev);
    const cur = latestRevByDoc.get(rev.documentId);
    if (!cur || rev.order > cur.order) latestRevByDoc.set(rev.documentId, rev);
  }

  // Pages indexed by pageId, with 0-based pageIndex in their revision.
  const pagesByRev = new Map<string, RegisterBuildPage[]>();
  for (const page of input.pages) {
    const list = pagesByRev.get(page.revisionId) ?? [];
    list.push(page);
    pagesByRev.set(page.revisionId, list);
  }
  const pageInfoById = new Map<string, { revisionId: string; pageIndex: number; sheetNumber: string }>();
  for (const [revisionId, list] of pagesByRev) {
    list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    list.forEach((p, idx) => {
      pageInfoById.set(p.id, { revisionId, pageIndex: idx, sheetNumber: p.sheetNumber ?? '' });
    });
  }

  // Pick the newest revision's live placement per markup. A position only suggested on a newer
  // revision does not count until someone confirms it, so carrying comments changes no register.
  const bestPlacementByMarkup = new Map<string, { placement: Placement; revision: RegisterBuildRevision; pageIndex: number; sheetNumber: string }>();
  for (const placement of input.placements) {
    if (placement.deleted || placement.state === 'not_found') continue;
    const rev = revById.get(placement.revisionId);
    const pageInfo = pageInfoById.get(placement.pageId);
    if (!rev || !pageInfo || pageInfo.revisionId !== rev.id) continue;
    const prev = bestPlacementByMarkup.get(placement.markupId);
    const confirmed = placement.state === 'confirmed';
    const prevConfirmed = prev?.placement.state === 'confirmed';
    if (!prev || (confirmed && !prevConfirmed) || (confirmed === prevConfirmed && rev.order > prev.revision.order)) {
      bestPlacementByMarkup.set(placement.markupId, {
        placement,
        revision: rev,
        pageIndex: pageInfo.pageIndex,
        sheetNumber: pageInfo.sheetNumber,
      });
    }
  }

  // Where each markup was raised: its original placement, else its placement on the oldest revision.
  // Placing a comment on a newer revision, or deleting a placement, never changes this, so issued
  // registers stay accurate.
  const raisedOnByMarkup = new Map<string, { revision: RegisterBuildRevision; original: boolean }>();
  for (const placement of [...input.placements, ...(input.raisedOnPlacements ?? [])]) {
    const rev = revById.get(placement.revisionId);
    if (!rev) continue;
    const original = placement.method === 'original';
    const prev = raisedOnByMarkup.get(placement.markupId);
    if (!prev || (original && !prev.original) || (original === prev.original && rev.order < prev.revision.order)) {
      raisedOnByMarkup.set(placement.markupId, { revision: rev, original });
    }
  }

  // First live issue linked to each markup, matching `issuesByMarkup` in `@nb/sync`.
  const liveIssueById = new Map<string, Issue>();
  for (const issue of input.issues) {
    if (!issue.deleted) liveIssueById.set(issue.id, issue);
  }
  const issueByMarkup = new Map<string, Issue>();
  for (const link of input.issueLinks) {
    if (issueByMarkup.has(link.markupId)) continue;
    const issue = liveIssueById.get(link.issueId);
    if (issue) issueByMarkup.set(link.markupId, issue);
  }

  // Responses indexed by markup and by issue, with deleted ancestors collapsed.
  const responseById = new Map<string, OpsResponse>(input.responses.map((r) => [r.id, r]));
  const liveParent = (r: OpsResponse): string | null => {
    let id = r.inReplyTo;
    for (let hops = 0; id && hops < 1000; hops++) {
      const up = responseById.get(id);
      if (!up) return null;
      if (!up.deleted) return id;
      id = up.inReplyTo;
    }
    return null;
  };
  const responsesByMarkup = new Map<string, OpsResponse[]>();
  const responsesByIssue = new Map<string, OpsResponse[]>();
  for (const resp of input.responses) {
    if (resp.deleted) continue;
    const bucket = resp.parent.kind === 'markup' ? responsesByMarkup : responsesByIssue;
    const list = bucket.get(resp.parent.id) ?? [];
    list.push(resp);
    bucket.set(resp.parent.id, list);
  }

  // Status events visible to the caller, indexed by issueId.
  const eventsByIssue = new Map<string, StatusEvent[]>();
  for (const ev of input.statusEvents) {
    const list = eventsByIssue.get(ev.issueId) ?? [];
    list.push(ev);
    eventsByIssue.set(ev.issueId, list);
  }

  const releases = input.releases ?? [];
  const isSingleLaneScope = input.isSingleLaneScope ?? false;
  const defaultOpenStatus = input.statuses.find((s) => s.category === 'open')?.id ?? null;

  const entries: ProjectRegisterEntry[] = [];
  for (const { documentId, record } of input.markups) {
    if (record.deleted) continue;
    const doc = docById.get(documentId);
    const placed = bestPlacementByMarkup.get(record.id);
    if (!doc || !placed) continue;

    const issue = issueByMarkup.get(record.id) ?? null;
    const laneStatus = issue ? input.laneStatuses.get(issue.id) : undefined;
    const statusId = laneStatus?.status ?? 'none';
    const statusDef = statusById.get(statusId);
    const shared = issue
      ? computeIssueSharedState({
          issueId: issue.id,
          callerLaneIds: [input.laneId],
          isSingleLaneScope,
          localStatus: laneStatus?.status ?? null,
          statusEvents: eventsByIssue.get(issue.id) ?? [],
          releases,
          defaultOpenStatus,
        })
      : { sharedStatus: null, statusDivergesFromShared: false, pendingStatusEventId: null };

    const rawReplies = [
      ...(responsesByMarkup.get(record.id) ?? []),
      ...(issue ? (responsesByIssue.get(issue.id) ?? []) : []),
    ];
    rawReplies.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

    const permResult =
      input.access && input.itemRows
        ? computeEntryPermissions({
            access: input.access,
            statuses: input.statuses,
            documentId: doc.id,
            markup: record,
            markupRow: input.itemRows.markups.get(record.id),
            issue,
            issueRow: issue ? input.itemRows.issues.get(issue.id) : undefined,
            laneStatus,
            responders: issue ? input.itemRows.responders.get(issue.id) : undefined,
            replies: rawReplies,
            responseRows: input.itemRows.responses,
            released: input.itemRows.released,
          })
        : null;

    const replies: ProjectRegisterReply[] = rawReplies.map((r) => {
      const rp = permResult?.replies.get(r.id);
      return {
        id: r.id,
        authorId: r.owner.userId,
        authorName: resolveName(input.names, r.owner.userId),
        text: r.body,
        createdAt: r.createdAt,
        parentId: liveParent(r),
        kind: r.kind,
        bodyVersion: r.versions?.body?.v ?? 0,
        ...(rp ? { canEdit: rp.canEdit, canDelete: rp.canDelete, ...(rp.editReason ? { editReason: rp.editReason } : {}), ...(rp.deleteReason ? { deleteReason: rp.deleteReason } : {}) } : {}),
      };
    });

    const issueEvents = issue
      ? [...(eventsByIssue.get(issue.id) ?? [])].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      : [];
    const statusHistory: ProjectRegisterStatusEvent[] = issueEvents.map((ev) => ({
      id: ev.id,
      from: ev.from,
      to: ev.to,
      actorId: ev.actor.userId,
      actorName: resolveName(input.names, ev.actor.userId),
      at: ev.at,
      note: ev.note,
    }));

    let closedById: string | null = null;
    let closedByName: string | null = null;
    let closedAt: number | null = null;
    let revisionChecked: RegisterBuildRevision | null = null;
    if (issue && statusDef?.category === 'closed') {
      const evs = issueEvents;
      let closeEvent: StatusEvent | undefined = laneStatus?.eventId
        ? evs.find((e) => e.id === laneStatus.eventId)
        : undefined;
      if (!closeEvent) {
        for (let i = evs.length - 1; i >= 0; i--) {
          if (evs[i]!.to === statusId || statusById.get(evs[i]!.to)?.category === 'closed') {
            closeEvent = evs[i];
            break;
          }
        }
      }
      if (closeEvent) {
        closedById = closeEvent.actor.userId;
        closedByName = resolveName(input.names, closeEvent.actor.userId);
        closedAt = closeEvent.at;
        // Only from the event shown, which the reader may see; never from one they may not.
        revisionChecked = (closeEvent.revisionSeenId && revById.get(closeEvent.revisionSeenId)) || null;
      }
    }

    const content = (record.content ?? {}) as Record<string, unknown>;
    entries.push({
      markupId: record.id,
      issueId: issue?.id ?? null,
      issueNumber: issue?.number ?? null,
      issueTempLabel: issue && issue.number === null ? issueTempLabel(issue.id) : null,
      statusId,
      sharedStatus: shared.sharedStatus,
      statusDivergesFromShared: shared.statusDivergesFromShared,
      pendingStatusEventId: shared.pendingStatusEventId,
      checked: !!issue?.checked,
      documentId: doc.id,
      documentNumber: doc.number,
      documentTitle: doc.title,
      discipline: doc.discipline,
      revisionId: placed.revision.id,
      revisionLabel: placed.revision.label,
      revisionRaisedOnId: (raisedOnByMarkup.get(record.id)?.revision ?? placed.revision).id,
      revisionRaisedOnLabel: (raisedOnByMarkup.get(record.id)?.revision ?? placed.revision).label,
      pageIndex: placed.pageIndex,
      sheetNumber: placed.sheetNumber,
      markupType: record.type,
      subject: asString(content.subject),
      label: asString(content.label),
      comment: asString(content.comment),
      text: asString(content.text),
      color: strokeColor(content),
      authorId: record.owner.userId,
      authorName: resolveName(input.names, record.owner.userId),
      ...(record.wordingModifiedBy && record.wordingModifiedBy !== record.owner.userId
        ? {
            modifiedByName: resolveName(input.names, record.wordingModifiedBy),
            wordingModifiedAt: record.wordingModifiedAt ?? record.modifiedAt,
          }
        : {}),
      createdAt: record.createdAt,
      modifiedAt: Math.max(record.modifiedAt, placed.placement.modifiedAt),
      replies,
      statusHistory,
      closedById,
      closedByName,
      closedAt,
      revisionCheckedId: revisionChecked?.id ?? null,
      revisionCheckedLabel: revisionChecked?.label ?? null,
      ...(asString(content.groupId) ? { groupId: asString(content.groupId) } : {}),
      versions: {
        comment: record.versions?.comment?.v ?? 0,
        text: record.versions?.text?.v ?? 0,
        subject: record.versions?.subject?.v ?? 0,
        checked: issue?.versions?.checked?.v ?? 0,
      },
      ...(permResult ? { permissions: permResult.entry } : {}),
    });
  }

  entries.sort((a, b) => {
    const aHas = a.issueNumber !== null;
    const bHas = b.issueNumber !== null;
    if (aHas && bHas && a.issueNumber !== b.issueNumber) return a.issueNumber! - b.issueNumber!;
    if (aHas !== bHas) return aHas ? -1 : 1;
    const docCmp = a.documentNumber.localeCompare(b.documentNumber, undefined, { numeric: true });
    if (docCmp !== 0) return docCmp;
    if (a.pageIndex !== b.pageIndex) return a.pageIndex - b.pageIndex;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.markupId.localeCompare(b.markupId);
  });

  const documents: ProjectRegisterDocument[] = [...input.documents]
    .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }) || a.id.localeCompare(b.id))
    .map((doc) => {
      const latest = latestRevByDoc.get(doc.id);
      return {
        id: doc.id,
        number: doc.number,
        title: doc.title,
        discipline: doc.discipline,
        latestRevisionId: latest?.id ?? null,
        latestRevisionLabel: latest?.label ?? null,
      };
    });

  return {
    project: input.project,
    statuses: [...input.statuses],
    documents,
    entries,
    generatedAt: input.generatedAt,
    ...(input.access
      ? {
          scopeId: input.access.scopeId,
          laneId: input.access.laneId,
          actorId: input.access.userId,
          role: input.access.role,
          sessionState: input.access.sessionState,
          rules: statusRules(input.access),
        }
      : {}),
  };
}

/**
 * Reads the live project register for `userId` on `projectId`. All review content is queried as
 * `redcolumn_reader` under PostgreSQL row-level security inside a repeatable-read transaction.
 */
export async function readProjectRegister(db: Kysely<Database>, userId: string, projectId: string): Promise<ProjectRegisterRead> {
  const raw = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveProjectAccess(trx, userId, projectId);
      if (!access) return null;

      const project = await trx
        .selectFrom('projects')
        .select(['id', 'name', 'number', 'description', 'settings_json'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) return null;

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
      const revIds = revRows.map((r) => r.id);

      const pageRows = revIds.length
        ? await trx
            .selectFrom('pages')
            .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
            .select(['pages.id as id', 'pages.revision_id as revision_id', 'pages.position as position', 'sheets.sheet_number as sheet_number'])
            .where('pages.revision_id', 'in', revIds)
            .orderBy('pages.position', 'asc')
            .execute()
        : [];

      const received = await findReceived(trx, projectId, access.laneId, docIds);
      // Switch to the RLS reader role for all review content tables.
      await readAsUser(trx, userId);

      const currentMarkups = docIds.length
        ? await trx
            .selectFrom('markups')
            .select(['id', 'stream_id', 'record_json', 'origin_lane_id', 'draft_visibility', 'checking_state'])
            .where(sql<boolean>`stream_id = ANY(${docIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      // What another side released and has amended since is listed as it was released.
      const markupRows = [
        ...currentMarkups,
        ...(await lastReleased(trx, 'markup', received.markup, currentMarkups)).map((r) => ({
          id: r.id,
          stream_id: r.streamId!,
          record_json: r.record,
          origin_lane_id: r.originLaneId,
          draft_visibility: null,
          checking_state: 'released' as const,
        })),
      ];
      const visibleMarkupIds = markupRows.map((m) => m.id);
      const attributedSameSideIds = markupRows
        .filter((m) => {
          if (m.origin_lane_id !== access.laneId) return false;
          const rec = m.record_json as MarkupRecord;
          return Boolean(rec.wordingModifiedBy && rec.wordingModifiedBy !== rec.owner.userId);
        })
        .map((m) => m.id);
      const visibleMarkupRevs = new Set<string>();
      if (attributedSameSideIds.length) {
        const verRows = await trx
          .selectFrom('item_versions')
          .select(['item_id', 'version_rev'])
          .where('project_id', '=', projectId)
          .where('item_kind', '=', 'markup')
          .where(sql<boolean>`item_id = ANY(${attributedSameSideIds}::text[])`)
          .execute();
        for (const v of verRows) visibleMarkupRevs.add(`${v.item_id}:${v.version_rev}`);
      }

      const currentPlacements = visibleMarkupIds.length
        ? await trx
            .selectFrom('placements')
            .select(['id', 'record_json'])
            .where(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const placementRows = [
        ...currentPlacements,
        ...(await lastReleased(trx, 'placement', received.placement, currentPlacements)).map((r) => ({ id: r.id, record_json: r.record })),
      ];
      // Every placement version the reader may see, only for where each markup was raised: that must
      // not move when the original placement is deleted. `placements` cannot say, since its rows are
      // readable only at their current rev, and a deletion is a rev no other lane is ever sent.
      const placementVersionRows = visibleMarkupIds.length
        ? await trx
            .selectFrom('item_versions')
            .select('record_json')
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

      const linkedIssueIds = [...new Set(linkRows.map((l) => l.issue_id))];
      const currentIssues = linkedIssueIds.length
        ? await trx
            .selectFrom('issues')
            .select(['id', 'record_json', 'origin_lane_id'])
            .where(sql<boolean>`id = ANY(${linkedIssueIds}::text[])`)
            .where('deleted', '=', false)
            .execute()
        : [];
      const sentIssues = received.issue.filter((ref) => linkedIssueIds.includes(ref.id));
      const issueRows = [
        ...currentIssues,
        ...(await lastReleased(trx, 'issue', sentIssues, currentIssues)).map((r) => ({ id: r.id, record_json: r.record, origin_lane_id: r.originLaneId })),
      ];
      const visibleIssueIds = issueRows.map((i) => i.id);

      const laneRows = visibleIssueIds.length
        ? await trx
            .selectFrom('issue_lane_state')
            .select(['issue_id', 'lane_id', 'status', 'status_event_id'])
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .where('lane_id', '=', access.laneId)
            .execute()
        : [];

      // Under RLS (`status_events_read`), this returns only the caller's visible own-lane events
      // and status events released to the caller's lane.
      const statusEventRows = visibleIssueIds.length
        ? await trx
            .selectFrom('status_events')
            .selectAll()
            .where(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`)
            .execute()
        : [];

      const visibleStatusEventIds = statusEventRows.map((e) => e.id);
      const releaseItemIds = [...visibleIssueIds, ...visibleStatusEventIds];
      const releaseRows = releaseItemIds.length
        ? await trx
            .selectFrom('releases')
            .select(['id', 'item_kind', 'item_id', 'from_lane_id', 'to_lane_id', 'released_at'])
            .where('project_id', '=', projectId)
            .where('withdrawn_at', 'is', null)
            .where('item_kind', 'in', ['issue', 'statusEvent'])
            .where(sql<boolean>`item_id = ANY(${releaseItemIds}::text[])`)
            .orderBy('released_at', 'asc')
            .orderBy('id', 'asc')
            .execute()
        : [];

      const currentResponses =
        visibleMarkupIds.length || visibleIssueIds.length
          ? await trx
              .selectFrom('responses')
              .select(['id', 'record_json', 'origin_lane_id'])
              .where('project_id', '=', projectId)
              .where((eb) => {
                const conds = [];
                if (visibleIssueIds.length) conds.push(sql<boolean>`issue_id = ANY(${visibleIssueIds}::text[])`);
                if (visibleMarkupIds.length) conds.push(sql<boolean>`markup_id = ANY(${visibleMarkupIds}::text[])`);
                return eb.or(conds);
              })
              .execute()
          : [];
      const sentResponses = received.response.filter(
        (ref) => (ref.issueId !== null && visibleIssueIds.includes(ref.issueId)) || (ref.markupId !== null && visibleMarkupIds.includes(ref.markupId)),
      );
      const responseRows = [
        ...currentResponses,
        ...(await lastReleased(trx, 'response', sentResponses, currentResponses)).map((r) => ({ id: r.id, record_json: r.record, origin_lane_id: r.originLaneId })),
      ];

      return {
        access,
        project,
        statuses,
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
        releaseRows,
        isSingleLaneScope,
        responseRows,
        visibleMarkupRevs,
      };
    });

  if (!raw) return { kind: 'denied' };

  // Resolve user display names as server role (not under RLS, includes former members).
  const userIds = new Set<string>();
  const markups = raw.markupRows.map((r) => {
    const rawRec = r.record_json as MarkupRecord;
    const sameSide = r.origin_lane_id === raw.access.laneId;
    const revVisible = !rawRec.wordingModifiedBy || raw.visibleMarkupRevs.has(`${rawRec.id}:${rawRec.rev}`);
    const allowAttribution = sameSide && revVisible;
    const record: MarkupRecord = allowAttribution
      ? rawRec
      : (({ wordingModifiedBy: _by, wordingModifiedAt: _at, ...rest }) => rest)(rawRec);
    userIds.add(record.owner.userId);
    if (allowAttribution && record.wordingModifiedBy) userIds.add(record.wordingModifiedBy);
    return { documentId: r.stream_id, record };
  });
  const issues = raw.issueRows.map((r) => {
    const record = r.record_json as Issue;
    userIds.add(record.owner.userId);
    return record;
  });
  const statusEvents = raw.statusEventRows.map((r) => {
    const ev = statusEventFromRow(r);
    userIds.add(ev.actor.userId);
    return ev;
  });
  const responses = raw.responseRows.map((r) => {
    const record = r.record_json as OpsResponse;
    userIds.add(record.owner.userId);
    return record;
  });

  const names = new Map<string, string>();
  if (userIds.size) {
    const users = await db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', 'in', [...userIds])
      .execute();
    for (const u of users) names.set(u.id, u.name);
  }

  const laneStatuses = new Map<string, LaneStatus>();
  for (const row of raw.laneRows) {
    laneStatuses.set(row.issue_id, { status: row.status, eventId: row.status_event_id });
  }

  const revisions: RegisterBuildRevision[] = raw.revRows.map((r, index) => ({
    id: r.id,
    documentId: r.document_id,
    label: r.label,
    order: index,
  }));

  const pages: RegisterBuildPage[] = raw.pageRows.map((p) => ({
    id: p.id,
    revisionId: p.revision_id,
    position: p.position,
    sheetNumber: p.sheet_number,
  }));

  const releases: IssueStatusReleaseRow[] = raw.releaseRows
    .filter((r): r is typeof r & { item_kind: 'issue' | 'statusEvent' } => r.item_kind === 'issue' || r.item_kind === 'statusEvent')
    .map((r) => ({
      id: r.id,
      itemKind: r.item_kind,
      itemId: r.item_id,
      fromLaneId: r.from_lane_id,
      toLaneId: r.to_lane_id,
      releasedAt: r.released_at.getTime(),
    }));

  // Build item metadata rows (including record locks & responders) so permissions come from `@nb/policy`.
  const settings = raw.project.settings_json as {
    scopes?: Record<string, { state?: { meta?: Record<string, { locked?: boolean }> } }>;
  } | null | undefined;
  const scopeMeta = settings?.scopes?.[raw.access.scopeId]?.state?.meta;
  const isLocked = (kind: 'markup' | 'issue' | 'response', id: string): boolean =>
    scopeMeta?.[itemKey(kind, id)]?.locked === true;

  const releasedIssuesToActor = new Set(
    releases
      .filter((r) => r.itemKind === 'issue' && r.toLaneId === raw.access.laneId)
      .map((r) => r.itemId),
  );

  const markupRowMap = new Map<string, StoredItemRow>();
  for (const row of raw.markupRows) {
    if (!row.origin_lane_id) continue;
    markupRowMap.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: row.draft_visibility ?? 'private',
      released: row.checking_state === 'released',
      ...(isLocked('markup', row.id) ? { locked: true } : {}),
    });
  }
  const issueRowMap = new Map<string, StoredItemRow>();
  for (const row of raw.issueRows) {
    issueRowMap.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: raw.access.draftVisibility,
      released: raw.access.autoRelease,
      ...(releasedIssuesToActor.has(row.id) ? { releasedToActorLane: true } : {}),
      ...(isLocked('issue', row.id) ? { locked: true } : {}),
    });
  }
  const responseRowMap = new Map<string, StoredItemRow>();
  for (const row of raw.responseRows) {
    responseRowMap.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: raw.access.draftVisibility,
      released: raw.access.autoRelease,
      ...(isLocked('response', row.id) ? { locked: true } : {}),
    });
  }
  const responders = await loadResponders(db, projectId, raw.issueRows.map((r) => r.id));
  const released = await loadReleasedTo(db, projectId, raw.access.laneId, [...markupRowMap.keys(), ...issueRowMap.keys(), ...responseRowMap.keys()]);

  const register = buildProjectRegister({
    project: {
      id: raw.project.id,
      name: raw.project.name,
      number: raw.project.number,
      description: raw.project.description,
    },
    laneId: raw.access.laneId,
    statuses: raw.statuses,
    documents: raw.docRows,
    revisions,
    pages,
    names,
    markups,
    placements: raw.placementRows.map((r) => r.record_json as Placement),
    raisedOnPlacements: raw.placementVersionRows.map((r) => r.record_json as Placement),
    issues,
    issueLinks: raw.linkRows.map((l) => ({ issueId: l.issue_id, markupId: l.markup_id })),
    laneStatuses,
    statusEvents,
    releases,
    isSingleLaneScope: raw.isSingleLaneScope,
    responses,
    generatedAt: new Date().toISOString(),
    access: raw.access,
    itemRows: {
      markups: markupRowMap,
      issues: issueRowMap,
      responses: responseRowMap,
      responders,
      released,
    },
  });

  return { kind: 'register', register };
}
