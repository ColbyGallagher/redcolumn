import { randomUUID } from 'node:crypto';
import {
  emptyState,
  kindOf,
  PROTOCOL_VERSION,
  type Actor,
  type AnyOperation,
  type Issue,
  type ItemKind,
  type MarkupRecord,
  type Operation,
  type OpsState,
  type Placement,
  type Rejection,
  type Response,
  type StatusDef,
  type StatusEvent,
} from '@nb/ops';
import {
  authorizeOp,
  canMemberCloseIssue,
  computeItemAudiences,
  DEFAULT_STATUSES,
  itemKey,
  type ClosingConfig,
  type DraftVisibility,
  type Grant,
  type ItemMeta,
  type PolicyDenyReason,
  type PolicyState,
  type ProcessConfig,
  type ProjectConfig,
  type RoleAssignment,
} from '@nb/policy';
import type { StatusRules } from '@nb/sync';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database, ProjectRole } from './db.ts';
import { withoutPlacementApproval } from './placementApproval.ts';

/*
 * Who may use a project's streams, and what each accepted change makes visible.
 *
 * A document's stream has the document's id and holds its markups and their placements. A
 * project's stream has the project's id and holds its issues and their status changes. An issue is
 * linked to markups of one document, and through them to its pages and places on them. Everything
 * belongs to the project's first review scope, and everyone on the project works in that scope's
 * first lane. Permission is decided by `@nb/policy` from the rows in force at the time, and every
 * accepted version of an item is given explicit audience rows, which the row-level security
 * policies check when the item is read back.
 */

export interface ProjectAccess {
  userId: string;
  projectId: string;
  role: ProjectRole;
  scopeId: string;
  scopeKind: 'review' | 'session';
  scopeName: string;
  laneId: string;
  laneName: string;
  /** The member's firm on the project, if they are given one. */
  partyId: string | null;
  /** Whether the side lets its firms see each other's work. */
  partyVisibility: 'open' | 'separated' | 'custom';
  /** Where it does not: the firms whose work this member's firm may see. */
  visibleParties: readonly string[];
  draftVisibility: DraftVisibility;
  autoRelease: boolean;
  numberingMode: 'on_create' | 'on_first_crossing';
  tickClosesIssue: boolean;
  allowAmendmentWhileOpen: boolean;
  /** When true (only on single-side open projects), reviewers may edit, move and delete anyone's markups, comments and replies. */
  reviewersMayEditAny?: boolean;
  /** Nobody but the author may change or delete a comment, admins included. */
  onlyAuthorMayEdit?: boolean;
  sessionState: 'open' | 'locked' | 'closed' | null;
  /** Who may move an issue into a closed status. */
  closing: ClosingConfig;
}

/**
 * Whether `viewer` may be shown that `other` is here, and where they point. Both are on the same
 * side, and on a side that keeps its firms apart, `other`'s firm is one whose work `viewer` may see.
 * Someone with no firm on such a side sees, and is seen by, only themself.
 */
export function maySee(viewer: ProjectAccess, other: ProjectAccess): boolean {
  if (viewer.laneId !== other.laneId) return false;
  if (viewer.userId === other.userId || viewer.partyVisibility === 'open') return true;
  if (viewer.partyId === null || other.partyId === null) return false;
  return viewer.partyId === other.partyId || viewer.visibleParties.includes(other.partyId);
}

/** Whether two readings of one member's access answer `maySee` alike. */
export function sameSight(a: ProjectAccess, b: ProjectAccess): boolean {
  return (
    a.laneId === b.laneId &&
    a.partyId === b.partyId &&
    a.partyVisibility === b.partyVisibility &&
    a.visibleParties.join() === b.visibleParties.join()
  );
}

/** A project member's access, seen through one of its documents. */
export interface DocumentAccess extends ProjectAccess {
  documentId: string;
}

/** The document a markup is on, or null for a markup that is not known. */
export type DocumentOf = (markupId: string) => string | null;

/** Who may close an issue in a legacy project that has not said: its admins. */
export const DEFAULT_CLOSING: ClosingConfig = { allowedClosers: [{ kind: 'role', role: 'project_admin' }] };

/** Who may close an issue in a new "Everyone sees everything" project: every admin and reviewer (never viewers). */
export const OPEN_PROCESS_CLOSING: ClosingConfig = {
  allowedClosers: [
    { kind: 'role', role: 'project_admin' },
    { kind: 'role', role: 'reviewer' },
  ],
};

/** A scope's stored closing rules. An empty list would leave nobody able to close, so it is the default. */
function closingOf(stored: unknown): ClosingConfig {
  const closing = stored as Partial<ClosingConfig> | null;
  if (!Array.isArray(closing?.allowedClosers) || !closing.allowedClosers.length) return DEFAULT_CLOSING;
  return { allowedClosers: closing.allowedClosers, closerNotResponder: closing.closerNotResponder === true };
}

type Db = Kysely<Database> | Transaction<Database>;

/** The project's statuses, in their order. */
export async function loadProjectStatuses(db: Db, projectId: string): Promise<readonly StatusDef[]> {
  const rows = await db
    .selectFrom('statuses')
    .select(['id', 'name', 'category'])
    .where('project_id', '=', projectId)
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.length ? rows : DEFAULT_STATUSES;
}

/** The document a stream belongs to, or null for a stream that is not a document's. */
export async function documentOfStream(db: Db, streamId: string): Promise<{ documentId: string; projectId: string } | null> {
  const row = await db.selectFrom('documents').select(['id', 'project_id']).where('id', '=', streamId).executeTakeFirst();
  return row ? { documentId: row.id, projectId: row.project_id } : null;
}

/** Whether a stream is a project's. */
export async function isProjectStream(db: Db, streamId: string): Promise<boolean> {
  return !!(await db.selectFrom('projects').select('id').where('id', '=', streamId).executeTakeFirst());
}

/**
 * The access `userId` has to a document stream right now, or null when they have none: the stream
 * is not a document, or they have no access to its project. A missing document and a hidden one
 * give the same answer.
 */
export async function resolveDocumentAccess(db: Db, userId: string, streamId: string): Promise<DocumentAccess | null> {
  const document = await documentOfStream(db, streamId);
  if (!document) return null;
  const access = await resolveProjectAccess(db, userId, document.projectId);
  return access && { ...access, documentId: document.documentId };
}

/**
 * The access `userId` has to a project right now, or null when they have none: there is no such
 * project, it is archived, or they are not an active member of it and its lane.
 */
export async function resolveProjectAccess(db: Db, userId: string, projectId: string): Promise<ProjectAccess | null> {
  const member = await db
    .selectFrom('projects')
    .innerJoin('project_members', 'project_members.project_id', 'projects.id')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['projects.id as project_id', 'project_members.role as role', 'project_members.party_id as party_id'])
    .where('projects.id', '=', projectId)
    .where('projects.archived_at', 'is', null)
    .where('project_members.user_id', '=', userId)
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .executeTakeFirst();
  if (!member) return null;

  const lane = await db
    .selectFrom('scopes')
    .innerJoin('lanes', 'lanes.scope_id', 'scopes.id')
    .select([
      'scopes.id as scope_id',
      'scopes.kind as scope_kind',
      'scopes.name as scope_name',
      'scopes.default_draft_visibility as scope_draft_visibility',
      'scopes.auto_release_on_create as auto_release_on_create',
      'scopes.numbering_mode as numbering_mode',
      'scopes.tick_closes_issue as tick_closes_issue',
      'scopes.allow_amendment_while_open as allow_amendment_while_open',
      'scopes.reviewers_may_edit_any as reviewers_may_edit_any',
      'scopes.only_author_may_edit as only_author_may_edit',
      sql<number>`(select count(*)::int from lanes as sides where sides.scope_id = scopes.id)`.as('side_count'),
      'scopes.session_state as session_state',
      'scopes.closing_json as closing_json',
      'lanes.id as lane_id',
      'lanes.name as lane_name',
      'lanes.default_draft_visibility as lane_draft_visibility',
      'lanes.party_visibility_mode as party_visibility_mode',
      sql<string[]>`ARRAY(SELECT pv.owner_party_id FROM party_visibility pv
        WHERE pv.lane_id = lanes.id AND pv.viewer_party_id = ${member.party_id} ORDER BY pv.owner_party_id)`.as('visible_parties'),
    ])
    .where('scopes.project_id', '=', member.project_id)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('lane_members as lm')
          .select(sql`1`.as('one'))
          .whereRef('lm.lane_id', '=', 'lanes.id')
          .where((wb) => {
            const conds = [
              wb.and([wb('lm.subject_kind', '=', 'user'), wb('lm.subject_id', '=', userId)]),
              wb.and([
                wb('lm.subject_kind', '=', 'group'),
                wb.exists(
                  wb
                    .selectFrom('group_members as gm')
                    .select(sql`1`.as('one'))
                    .whereRef('gm.group_id', '=', 'lm.subject_id')
                    .where('gm.user_id', '=', userId),
                ),
              ]),
            ];
            if (member.party_id) {
              conds.push(wb.and([wb('lm.subject_kind', '=', 'party'), wb('lm.subject_id', '=', member.party_id)]));
            }
            return wb.or(conds);
          }),
      ),
    )
    .orderBy('scopes.created_at', 'asc')
    .orderBy('scopes.id', 'asc')
    .orderBy('lanes.position', 'asc')
    .executeTakeFirst();
  if (!lane) return null;

  return {
    userId,
    projectId: member.project_id,
    role: member.role,
    scopeId: lane.scope_id,
    scopeKind: lane.scope_kind,
    scopeName: lane.scope_name,
    laneId: lane.lane_id,
    laneName: lane.lane_name,
    partyId: member.party_id,
    partyVisibility: lane.party_visibility_mode,
    visibleParties: lane.visible_parties,
    draftVisibility: lane.lane_draft_visibility ?? lane.scope_draft_visibility,
    autoRelease: lane.auto_release_on_create,
    numberingMode: lane.numbering_mode,
    tickClosesIssue: lane.tick_closes_issue,
    allowAmendmentWhileOpen: lane.allow_amendment_while_open,
    // The setting belongs to a review with one side; with more, only admins change other people's.
    reviewersMayEditAny: lane.reviewers_may_edit_any === true && lane.side_count === 1,
    onlyAuthorMayEdit: lane.only_author_may_edit === true && lane.side_count === 1,
    sessionState: lane.session_state,
    closing: closingOf(lane.closing_json),
  };
}

/**
 * The project and review rules, as `@nb/policy` reads them, for one member. Reviewers change their
 * own markups, and set statuses and ticks on anyone's; project admins also change and delete
 * anyone's; viewers change nothing. Linking a markup to an issue, or taking it off one, counts as
 * changing the markup. Moving an issue into a closed status is for the closing list.
 */
export function policyConfig(access: ProjectAccess, statuses: readonly StatusDef[]): { project: ProjectConfig; process: ProcessConfig } {
  const subject = { kind: 'user', id: access.userId } as const;
  const assign = (role: RoleAssignment['role']): RoleAssignment => ({
    subject,
    role,
    level: 'project',
    ...(role === 'reviewer' ? { transitions: '*' as const } : {}),
  });
  const roles: RoleAssignment[] =
    access.role === 'project_admin'
      ? [assign('project_admin'), assign('reviewer')]
      : [assign(access.role === 'reviewer' ? 'reviewer' : 'viewer')];
  const mayEditAny = access.role === 'project_admin' || (access.role === 'reviewer' && access.reviewersMayEditAny === true);
  const grants: Grant[] = mayEditAny
    ? [
        { subject, level: 'project', action: 'comment.edit', scope: 'any' },
        { subject, level: 'project', action: 'comment.delete', scope: 'any' },
      ]
    : [];

  const project: ProjectConfig = {
    id: access.projectId,
    parties: [],
    groups: [],
    members: [{ userId: access.userId, partyId: null, groupIds: [], state: 'active' }],
    statuses,
    defaultClosing: access.closing,
    grants,
    roles,
  };
  const process: ProcessConfig = {
    id: access.scopeId,
    kind: access.scopeKind,
    lanes: [{ id: access.laneId, name: access.laneName, members: [subject], defaultDraftVisibility: access.draftVisibility }],
    gates: [],
    defaultDraftVisibility: access.draftVisibility,
    autoReleaseOnCreate: access.autoRelease,
    numberingMode: access.numberingMode,
    tickClosesIssue: access.tickClosesIssue,
    allowAmendmentWhileOpen: access.allowAmendmentWhileOpen,
    onlyAuthorMayEdit: access.onlyAuthorMayEdit === true,
    closing: access.closing,
    ...(access.sessionState ? { sessionState: access.sessionState } : {}),
  };
  return { project, process };
}

/** Where a stored item started and how it is shared, read with its record. */
export interface StoredItemRow {
  originLaneId: string;
  draftVisibility: DraftVisibility;
  released: boolean;
  /** True when the item was released to the actor's lane from another lane. */
  releasedToActorLane?: boolean;
  /** A reply released to the actor's lane from another: it may be answered, and nothing more. */
  answerable?: boolean;
  /** True when the record is locked against changes. */
  locked?: boolean;
}

/** The sharing state of the items an operation touches, by id. */
export interface ItemRows {
  markups: Map<string, StoredItemRow>;
  issues: Map<string, StoredItemRow>;
  responses: Map<string, StoredItemRow>;
  /** Per issue, everyone who has made a response to it, deleted ones included. */
  responders: Map<string, string[]>;
  /**
   * The other sides each item has been released to and not withdrawn from, by `itemKey`. Kept apart
   * from the rows so that it decides what may be done and never who sees a version.
   */
  released: ReleasedTo;
}

export type ReleasedTo = Map<string, string[]>;

export const emptyItemRows = (): ItemRows => ({ markups: new Map(), issues: new Map(), responses: new Map(), responders: new Map(), released: new Map() });

/** The releases of these items to sides other than `laneId` that still stand. */
export async function loadReleasedTo(db: Db, projectId: string, laneId: string, itemIds: readonly string[]): Promise<ReleasedTo> {
  const out: ReleasedTo = new Map();
  if (!itemIds.length) return out;
  const rows = await db
    .selectFrom('releases')
    .select(['item_kind', 'item_id', 'to_lane_id'])
    .distinct()
    .where('project_id', '=', projectId)
    .where(sql<boolean>`item_id = ANY(${[...itemIds]}::text[])`)
    .where('to_lane_id', '!=', laneId)
    .where('withdrawn_at', 'is', null)
    .execute();
  for (const row of rows) {
    const key = itemKey(row.item_kind as ItemKind, row.item_id);
    out.set(key, [...(out.get(key) ?? []), row.to_lane_id]);
  }
  return out;
}

/**
 * The stored sharing state of the markups loaded for an operation, by markup id. The caller has
 * already loaded them from streams the operation may read.
 */
export async function loadMarkupRows(db: Db, markupIds: readonly string[]): Promise<Map<string, StoredItemRow>> {
  const out = new Map<string, StoredItemRow>();
  if (!markupIds.length) return out;
  const rows = await db
    .selectFrom('markups')
    .select(['id', 'origin_lane_id', 'draft_visibility', 'checking_state'])
    .where('id', 'in', [...markupIds])
    .execute();
  for (const row of rows) {
    // A markup with no origin lane has no audience: it stays out of the policy state, so it reads as not found.
    if (!row.origin_lane_id) continue;
    out.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: row.draft_visibility ?? 'private',
      released: row.checking_state === 'released',
    });
  }
  return out;
}

/** The same for issues, including whether an issue from another lane has been released to the actor's lane. */
export async function loadIssueRows(db: Db, access: ProjectAccess, issueIds: readonly string[]): Promise<Map<string, StoredItemRow>> {
  const out = new Map<string, StoredItemRow>();
  if (!issueIds.length) return out;
  const [rows, releaseRows] = await Promise.all([
    db
      .selectFrom('issues')
      .select(['id', 'origin_lane_id'])
      .where('project_id', '=', access.projectId)
      .where('id', 'in', [...issueIds])
      .execute(),
    db
      .selectFrom('releases')
      .select('item_id')
      .distinct()
      .where('project_id', '=', access.projectId)
      .where('item_kind', '=', 'issue')
      .where('item_id', 'in', [...issueIds])
      .where('to_lane_id', '=', access.laneId)
      .where('withdrawn_at', 'is', null)
      .execute(),
  ]);
  const releasedToActor = new Set(releaseRows.map((r) => r.item_id));
  for (const row of rows) {
    out.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: access.draftVisibility,
      released: access.autoRelease,
      ...(releasedToActor.has(row.id) ? { releasedToActorLane: true } : {}),
    });
  }
  return out;
}

/**
 * The ids of what this side raised on a document and has released to another side: its markups,
 * their issues and the replies. The interface uses them to say what can no longer be changed.
 */
export async function loadReleasedOnStream(db: Db, access: ProjectAccess, streamId: string): Promise<string[]> {
  const { rows } = await sql<{ item_id: string }>`
    WITH linked AS (
      SELECT DISTINCT l.issue_id FROM issue_links l JOIN markups m ON m.id = l.markup_id WHERE m.stream_id = ${streamId}
    ), own (item_kind, item_id) AS (
      SELECT 'markup', id FROM markups WHERE stream_id = ${streamId} AND origin_lane_id = ${access.laneId}
      UNION ALL
      SELECT 'issue', i.id FROM issues i JOIN linked ON linked.issue_id = i.id WHERE i.origin_lane_id = ${access.laneId}
      UNION ALL
      SELECT 'response', r.id FROM responses r JOIN linked ON linked.issue_id = r.issue_id WHERE r.origin_lane_id = ${access.laneId}
    )
    SELECT DISTINCT r.item_id FROM own
    JOIN releases r ON r.item_kind = own.item_kind AND r.item_id = own.item_id
    WHERE r.project_id = ${access.projectId} AND r.to_lane_id <> ${access.laneId} AND r.withdrawn_at IS NULL
    ORDER BY r.item_id
  `.execute(db);
  return rows.map((r) => r.item_id);
}

/**
 * Who has responded to each issue. A closing list that excludes responders needs it whole, so it is
 * read from every response, whether or not the one being written is among those loaded. Deleted
 * responses count, and so do those in lanes the closer cannot see, so a closer cannot tell from the
 * refusal which of them it was.
 */
export async function loadResponders(db: Db, projectId: string, issueIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!issueIds.length) return out;
  const rows = await db
    .selectFrom('responses')
    .select(['issue_id', 'owner_user_id'])
    .distinct()
    .where('project_id', '=', projectId)
    .where('issue_id', 'in', [...issueIds])
    .execute();
  for (const row of rows) if (row.issue_id) out.set(row.issue_id, [...(out.get(row.issue_id) ?? []), row.owner_user_id]);
  return out;
}

/** The same for responses, which follow the scope's rules as issues do. */
export async function loadResponseRows(db: Db, access: ProjectAccess, responseIds: readonly string[]): Promise<Map<string, StoredItemRow>> {
  const out = new Map<string, StoredItemRow>();
  if (!responseIds.length) return out;
  const [rows, releaseRows] = await Promise.all([
    db
      .selectFrom('responses')
      .select(['id', 'origin_lane_id'])
      .where('project_id', '=', access.projectId)
      .where('id', 'in', [...responseIds])
      .execute(),
    db
      .selectFrom('releases')
      .select('item_id')
      .distinct()
      .where('project_id', '=', access.projectId)
      .where('item_kind', '=', 'response')
      .where('item_id', 'in', [...responseIds])
      .where('to_lane_id', '=', access.laneId)
      .where('withdrawn_at', 'is', null)
      .execute(),
  ]);
  const sentToActor = new Set(releaseRows.map((r) => r.item_id));
  for (const row of rows) {
    out.set(row.id, {
      originLaneId: row.origin_lane_id,
      draftVisibility: access.draftVisibility,
      released: access.autoRelease,
      ...(sentToActor.has(row.id) && row.origin_lane_id !== access.laneId ? { answerable: true } : {}),
    });
  }
  return out;
}

/** What of a record the policy needs to say who may see and change it. */
interface ItemSource {
  kind: ItemKind;
  id: string;
  rev: number;
  scopeId: string;
  owner: Actor;
  /** Who has the rights to it as their own, when that is not the owner (see `ItemMeta`). */
  authorUserId?: string;
  modifiedAt: number;
  /** The document it is on or about. */
  documentId: string | null;
}

function metaFor(access: ProjectAccess, item: ItemSource, row: StoredItemRow, releasedTo?: ReleasedTo): ItemMeta {
  const releasesByLane: Record<string, ItemMeta['releasesByLane'][string]> = {};
  if (row.released) {
    releasesByLane[row.originLaneId] = [
      { releaseId: 'current', rev: item.rev, fromLaneId: row.originLaneId, gateId: null, at: item.modifiedAt, by: item.owner },
    ];
  }
  if (row.releasedToActorLane && access.laneId !== row.originLaneId) {
    releasesByLane[access.laneId] = [
      { releaseId: 'received', rev: item.rev, fromLaneId: row.originLaneId, gateId: null, at: item.modifiedAt, by: item.owner },
    ];
  }
  // Only the originating side is held by what it sent; what the others may do is unchanged.
  if (row.originLaneId === access.laneId) {
    for (const laneId of releasedTo?.get(itemKey(item.kind, item.id)) ?? []) {
      releasesByLane[laneId] = [
        { releaseId: 'sent', rev: item.rev, fromLaneId: row.originLaneId, gateId: null, at: item.modifiedAt, by: item.owner },
      ];
    }
  }
  return {
    kind: item.kind,
    id: item.id,
    scopeId: item.scopeId,
    originLaneId: row.originLaneId,
    owner: item.owner,
    ...(item.authorUserId === undefined ? {} : { authorUserId: item.authorUserId }),
    draftVisibility: row.draftVisibility,
    checkingState: row.released ? 'released' : 'draft',
    assignedCheckers: [],
    releasesByLane,
    latestRev: item.rev,
    documentId: item.documentId,
    history: [],
    ...(row.locked ? { locked: true } : {}),
  };
}

const markupSource = (markup: MarkupRecord, documentOf: DocumentOf): ItemSource => ({
  ...markup,
  kind: 'markup',
  documentId: documentOf(markup.id),
});
/** A placement is shared as the markup it places. */
const placementSource = (placement: Placement, markup: MarkupRecord, documentOf: DocumentOf): ItemSource => ({
  kind: 'placement',
  id: placement.id,
  rev: placement.rev,
  modifiedAt: placement.modifiedAt,
  scopeId: markup.scopeId,
  owner: markup.owner,
  documentId: documentOf(markup.id),
});
/** The document an issue is about: that of its markups, which are all on one. */
const documentOfIssue = (issue: Issue, documentOf: DocumentOf): string | null =>
  issue.markupIds.map(documentOf).find((id) => id !== null) ?? null;
const issueSource = (issue: Issue, documentOf: DocumentOf): ItemSource => ({
  ...issue,
  kind: 'issue',
  authorUserId: issue.raisedBy.userId,
  documentId: documentOfIssue(issue, documentOf),
});
/** A response belongs to the scope of the issue it answers, and is about that issue's document. */
const responseSource = (response: Response, issue: Issue, documentOf: DocumentOf): ItemSource => ({
  ...response,
  kind: 'response',
  scopeId: issue.scopeId,
  documentId: documentOfIssue(issue, documentOf),
});
const statusEventSource = (event: StatusEvent, issue: Issue, documentOf: DocumentOf): ItemSource => ({
  kind: 'statusEvent',
  id: event.id,
  rev: event.rev,
  modifiedAt: event.at,
  scopeId: issue.scopeId,
  owner: event.actor,
  documentId: documentOfIssue(issue, documentOf),
});

function policyState(access: ProjectAccess, state: OpsState, rows: ItemRows, documentOf: DocumentOf): PolicyState {
  const meta: Record<string, ItemMeta> = {};
  for (const markup of Object.values(state.markups)) {
    const row = rows.markups.get(markup.id);
    if (row) meta[itemKey('markup', markup.id)] = metaFor(access, markupSource(markup, documentOf), row, rows.released);
  }
  for (const placement of Object.values(state.placements)) {
    const markup = Object.hasOwn(state.markups, placement.markupId) ? state.markups[placement.markupId] : undefined;
    const row = rows.markups.get(placement.markupId);
    if (markup && row) {
      meta[itemKey('placement', placement.id)] = metaFor(access, placementSource(placement, markup, documentOf), row, rows.released);
    }
  }
  for (const issue of Object.values(state.issues)) {
    const row = rows.issues.get(issue.id);
    if (!row) continue;
    // Those stored, and those of this write, which may have made the first response.
    const responders = new Set(rows.responders.get(issue.id));
    for (const response of Object.values(state.responses)) if (response.parent.id === issue.id) responders.add(response.owner.userId);
    meta[itemKey('issue', issue.id)] = {
      ...metaFor(access, issueSource(issue, documentOf), row, rows.released),
      initialStatus: state.laneStatus[issue.id]?.[access.laneId]?.status ?? null,
      responderUserIds: [...responders],
    };
  }
  for (const response of Object.values(state.responses)) {
    const row = rows.responses.get(response.id);
    const issue = response.parent.kind === 'issue' && Object.hasOwn(state.issues, response.parent.id) ? state.issues[response.parent.id] : undefined;
    if (row && issue) meta[itemKey('response', response.id)] = metaFor(access, responseSource(response, issue, documentOf), row, rows.released);
  }
  return { ops: state, meta, versions: {}, nextIssueNumber: 1 };
}

/** Whether `op` is allowed against `state` under the rules in force now; the reason when it is not. */
export function authorizeStreamOp(
  access: ProjectAccess,
  statuses: readonly StatusDef[],
  op: Operation,
  state: OpsState,
  rows: ItemRows,
  documentOf: DocumentOf,
): { ok: true } | { ok: false; reason: PolicyDenyReason } {
  const { project, process } = policyConfig(access, statuses);
  const answered = op.type === 'response.create' && op.payload.inReplyTo ? rows.responses.get(op.payload.inReplyTo) : undefined;
  if (op.type === 'response.create' && op.payload.inReplyTo && answered?.answerable) {
    // Only while asking about the answer: the reply stays out of reach of every other operation.
    rows = { ...rows, responses: new Map(rows.responses).set(op.payload.inReplyTo, { ...answered, releasedToActorLane: true }) };
  }
  const decision = authorizeOp(op, {
    actorUserId: access.userId,
    actorLaneId: access.laneId,
    project,
    process,
    state: policyState(access, state, rows, documentOf),
  });
  // A closing list can name someone through what they raised. A viewer still changes nothing; they
  // are told so only for what they may see, so a hidden record stays "not found".
  if (decision.ok && access.role === 'viewer') return { ok: false, reason: { code: 'forbidden', action: op.type } };
  return decision;
}

/** Whether any of these items has a record lock, as the review store keeps them in a project's settings. */
async function hasRecordLock(db: Db, projectId: string, scopeId: string, keys: readonly string[]): Promise<boolean> {
  const row = await db.selectFrom('projects').select('settings_json').where('id', '=', projectId).executeTakeFirst();
  const settings = row?.settings_json as { scopes?: Record<string, { state?: { meta?: Record<string, { locked?: boolean }> } }> } | null | undefined;
  const meta = settings?.scopes?.[scopeId]?.state?.meta;
  return keys.some((key) => meta?.[key]?.locked === true);
}

/**
 * Whether this member could change a stored placement right now, asked before work that is only
 * worth doing if the result can be saved. A lock on the markup or on the placement counts.
 */
export async function authorizePlacementChange(
  db: Db,
  userId: string,
  target: { documentId: string; markupId: string; placementId: string },
): Promise<{ ok: true } | { ok: false; reason: PolicyDenyReason }> {
  const { documentId, markupId, placementId } = target;
  const missing = { ok: false, reason: { code: 'not_found', kind: 'placement', id: placementId } } as const;
  const access = await resolveDocumentAccess(db, userId, documentId);
  if (!access) return missing;
  const markup = await db.selectFrom('markups').select('record_json').where('stream_id', '=', documentId).where('id', '=', markupId).executeTakeFirst();
  const placement = await db
    .selectFrom('placements')
    .select('record_json')
    .where('stream_id', '=', documentId)
    .where('markup_id', '=', markupId)
    .where('id', '=', placementId)
    .executeTakeFirst();
  if (!markup || !placement) return missing;
  const record = markup.record_json as MarkupRecord;
  const rows = {
    ...emptyItemRows(),
    markups: await loadMarkupRows(db, [markupId]),
    released: await loadReleasedTo(db, access.projectId, access.laneId, [markupId, placementId]),
  };
  const row = rows.markups.get(markupId);
  if (row && (await hasRecordLock(db, access.projectId, record.scopeId, [itemKey('markup', markupId), itemKey('placement', placementId)]))) {
    rows.markups.set(markupId, { ...row, locked: true });
  }
  const op: Operation = {
    opId: randomUUID(),
    schemaVersion: PROTOCOL_VERSION,
    streamId: documentId,
    type: 'placement.patch',
    entityId: placementId,
    payload: { placed: { state: 'suggested' } },
  };
  const state: OpsState = {
    ...emptyState(),
    markups: { [markupId]: record },
    placements: { [placementId]: withoutPlacementApproval(placement.record_json as Placement) },
  };
  return authorizeStreamOp(access, await loadProjectStatuses(db, access.projectId), op, state, rows, () => documentId);
}

/** What this member may do with statuses and ticks, for the interface to show. */
export function statusRules(access: ProjectAccess): StatusRules {
  const closers: NonNullable<StatusRules['closers']> = access.closing.allowedClosers.map((ref) => {
    if (ref.kind === 'role') return { kind: 'role', role: ref.role };
    if (ref.kind === 'lane') return { kind: 'lane', name: ref.id === access.laneId ? access.laneName : '' };
    return { kind: ref.kind };
  });
  const writes = access.role !== 'viewer' && access.sessionState !== 'locked' && access.sessionState !== 'closed';
  if (!writes) return { changeStatus: false, tick: false, close: 'none', editAny: false, closers };
  const editAny = !access.onlyAuthorMayEdit && (access.role === 'project_admin' || (access.role === 'reviewer' && access.reviewersMayEditAny === true));
  const { project, process } = policyConfig(access, DEFAULT_STATUSES);
  const member = project.members[0]!;
  const mayCloseIssueOf = (userId: string) =>
    canMemberCloseIssue(
      member,
      [access.laneId],
      project,
      process,
      metaFor(
        access,
        {
          kind: 'issue',
          id: '',
          rev: 1,
          scopeId: access.scopeId,
          owner: { userId, partyId: null, groupId: null },
          authorUserId: userId,
          modifiedAt: 0,
          documentId: null,
        },
        newItemRow(access),
      ),
    ).allowed;
  // No user has an empty id, so this asks about an issue someone else raised.
  const close = mayCloseIssueOf('') ? 'any' : mayCloseIssueOf(access.userId) ? 'own' : 'none';
  return { changeStatus: true, tick: true, close, editAny, closers, ...(access.tickClosesIssue ? { tickCloses: true } : {}) };
}

/** The sharing state an item made now by this member starts with. */
export const newItemRow = (access: ProjectAccess): StoredItemRow => ({
  originLaneId: access.laneId,
  draftVisibility: access.draftVisibility,
  released: access.autoRelease,
});

/** The records a project's streams keep versions of. */
export type VersionedKind = 'markup' | 'placement' | 'issue' | 'statusEvent' | 'response';

/** One accepted version of an item, made or changed by one operation. */
export interface ItemVersion {
  kind: VersionedKind;
  record: MarkupRecord | Placement | Issue | StatusEvent | Response;
  source: ItemSource;
  row: StoredItemRow;
}

/** The version `op` produced or left in place, read from the state right after it. */
export function versionAfter(
  access: ProjectAccess,
  op: AnyOperation,
  state: OpsState,
  rows: ItemRows,
  documentOf: DocumentOf,
): ItemVersion | null {
  const own = <T>(map: Readonly<Record<string, T>>, id: string): T | undefined => (Object.hasOwn(map, id) ? map[id] : undefined);
  const version = (record: ItemVersion['record'], source: ItemSource, row: StoredItemRow | undefined): ItemVersion => ({
    kind: source.kind as VersionedKind,
    record,
    source,
    row: row ?? newItemRow(access),
  });
  switch (kindOf(op)) {
    case 'markup': {
      const markup = own(state.markups, op.entityId);
      return markup ? version(markup, markupSource(markup, documentOf), rows.markups.get(markup.id)) : null;
    }
    case 'placement': {
      const placement = own(state.placements, op.entityId);
      const markup = placement && own(state.markups, placement.markupId);
      return placement && markup
        ? version(placement, placementSource(placement, markup, documentOf), rows.markups.get(markup.id))
        : null;
    }
    case 'issue': {
      const issue = own(state.issues, op.entityId);
      return issue ? version(issue, issueSource(issue, documentOf), rows.issues.get(issue.id)) : null;
    }
    case 'statusEvent': {
      const event = own(state.statusEvents, op.entityId);
      const issue = event && own(state.issues, event.issueId);
      // A status event originates in the actor's lane, never the issue's origin lane.
      return event && issue ? version(event, statusEventSource(event, issue, documentOf), newItemRow(access)) : null;
    }
    case 'response': {
      const response = own(state.responses, op.entityId);
      const issue = response && response.parent.kind === 'issue' ? own(state.issues, response.parent.id) : undefined;
      return response && issue
        ? version(response, responseSource(response, issue, documentOf), rows.responses.get(response.id))
        : null;
    }
    default:
      return null;
  }
}

/**
 * Stores one item version with the rows that say who may see it. A version already stored (an
 * operation that changed nothing) is left as it is.
 */
export async function writeItemVersion(
  trx: Transaction<Database>,
  access: ProjectAccess,
  op: AnyOperation,
  version: ItemVersion,
  receivedAt: Date,
): Promise<void> {
  const { kind, record, source, row } = version;
  // A side an issue was sent to writes only what is shared, its tick, onto the issue's own record.
  const theirs = kind === 'issue' && row.originLaneId !== access.laneId;
  const inserted = await trx
    .insertInto('item_versions')
    .values({
      item_kind: kind,
      item_id: record.id,
      version_rev: record.rev,
      project_id: access.projectId,
      scope_id: source.scopeId,
      origin_lane_id: row.originLaneId,
      edited_in_lane_id: theirs ? access.laneId : null,
      author_user_id: access.userId,
      author_party_id: null,
      record_json: sql`${JSON.stringify(record)}::jsonb`,
      op_id: op.opId,
      client_time: op.clientTime === undefined ? null : new Date(op.clientTime),
      received_at: receivedAt,
    })
    .onConflict((oc) => oc.doNothing())
    .executeTakeFirst();
  if (!inserted.numInsertedOrUpdatedRows) return;

  // Such a write changes nobody's view of the wording: whoever could read the version before it can
  // read this one, and nobody else. The writer's side included, which by now may be behind what its
  // own side has rewritten, and then reads what it was sent (see `received.ts`).
  // Nor does a tick by the issue's own side take it from the colleagues who could read the wording
  // it was made on.
  if (theirs) await keepReaders(trx, kind, record.id, record.rev);
  else if (kind === 'issue' && onlyTicks(record as Issue, op.opId)) await keepReaders(trx, kind, record.id, record.rev, row.originLaneId);
  // A receiving side's tick is nothing its own side has to check again: what was approved just before it
  // stays approved.
  if (theirs) {
    await trx.updateTable('issues').set({ approved_rev: record.rev }).where('id', '=', record.id).where('approved_rev', '=', record.rev - 1).execute();
  }
  const audiences = theirs ? { access: [], draftAccess: [] } : computeItemAudiences(metaFor(access, source, row));
  for (const rowAccess of audiences.access) {
    if (rowAccess.versionRev !== record.rev) continue;
    await trx
      .insertInto('item_access')
      .values({
        item_kind: kind,
        item_id: record.id,
        version_rev: record.rev,
        lane_id: rowAccess.laneId,
        kind: rowAccess.kind,
        owner_party_id: rowAccess.ownerPartyId,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  for (const draft of audiences.draftAccess) {
    if (draft.versionRev !== record.rev) continue;
    await trx
      .insertInto('item_draft_access')
      .values({
        item_kind: kind,
        item_id: record.id,
        version_rev: record.rev,
        subject_kind: draft.subject.kind,
        subject_id: draft.subject.id,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  if (row.released) {
    // One lane: each version is released to it as soon as it is made.
    await trx
      .insertInto('releases')
      .values({
        id: randomUUID(),
        project_id: access.projectId,
        scope_id: source.scopeId,
        batch_id: op.batchId ?? null,
        gate_id: null,
        from_lane_id: row.originLaneId,
        to_lane_id: row.originLaneId,
        item_kind: kind,
        item_id: record.id,
        version_rev: record.rev,
        released_by: access.userId,
        released_at: receivedAt,
      })
      .execute();
  }
}

/**
 * Lets those who could read the version before `rev` read `rev`, and nobody else: not a side the item
 * has since been withdrawn from. With `ofLane`, only those on that side.
 */
async function keepReaders(trx: Transaction<Database>, kind: string, itemId: string, rev: number, ofLane?: string): Promise<void> {
  await sql`
    INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id)
    SELECT item_kind, item_id, ${rev}::int, lane_id, kind, owner_party_id
    FROM item_access a WHERE item_kind = ${kind} AND item_id = ${itemId} AND version_rev = ${rev - 1}
      ${ofLane === undefined ? sql`` : sql`AND a.lane_id = ${ofLane}`}
      AND NOT (EXISTS (SELECT 1 FROM releases r WHERE r.item_kind = a.item_kind AND r.item_id = a.item_id AND r.to_lane_id = a.lane_id AND r.withdrawn_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.item_kind = a.item_kind AND r.item_id = a.item_id AND r.to_lane_id = a.lane_id AND r.withdrawn_at IS NULL))
    ON CONFLICT DO NOTHING`.execute(trx);
  await sql`
    INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
    SELECT item_kind, item_id, ${rev}::int, subject_kind, subject_id
    FROM item_draft_access WHERE item_kind = ${kind} AND item_id = ${itemId} AND version_rev = ${rev - 1}
    ON CONFLICT DO NOTHING`.execute(trx);
}

/** Whether `opId` changed the issue's tick and nothing else. */
const onlyTicks = (issue: Issue, opId: string): boolean =>
  issue.versions.checked?.op === opId && Object.entries(issue.versions).every(([group, version]) => group === 'checked' || version.op !== opId);

/** The first operation whose revision or page is not part of this document, if any. */
export async function findForeignPage(
  db: Db,
  documentId: string,
  ops: readonly Operation[],
): Promise<number | null> {
  const creates = ops.flatMap((op, index) => (op.type === 'placement.create' ? [{ index, ...op.payload }] : []));
  if (!creates.length) return null;
  const rows = await db
    .selectFrom('pages')
    .innerJoin('revisions', 'revisions.id', 'pages.revision_id')
    .select(['pages.id as page_id', 'revisions.id as revision_id'])
    .where('revisions.document_id', '=', documentId)
    .where('pages.id', 'in', [...new Set(creates.map((c) => c.pageId))])
    .execute();
  const known = new Set(rows.map((r) => `${r.revision_id}:${r.page_id}`));
  return creates.find((c) => !known.has(`${c.revisionId}:${c.pageId}`))?.index ?? null;
}

/**
 * For each revision that status changes say was checked, the document it is a revision of. Only a
 * revision that finished processing counts: one still processing, or failed, cannot have been open
 * in the viewer.
 */
export async function revisionsSeen(db: Db, ops: readonly Operation[]): Promise<Map<string, string>> {
  const ids = ops.flatMap((op) => (op.type === 'status.transition' && op.payload.revisionSeenId ? [op.payload.revisionSeenId] : []));
  if (!ids.length) return new Map();
  const rows = await db
    .selectFrom('revisions')
    .select(['id', 'document_id'])
    .where('id', 'in', [...new Set(ids)])
    .where('processing_status', '=', 'ready')
    .execute();
  return new Map(rows.map((r) => [r.id, r.document_id]));
}

/**
 * Whether a status change names a checked revision that is not of the document its issue is about.
 * An issue's markups are all on one document of the actor's project, and whoever may change the
 * issue's status may open every revision of that document, so this also keeps out revisions of other
 * documents and projects. Every such refusal gives the same answer as a revision that does not exist.
 * A change that names no revision passes here; a closing one is refused when applied, since closing
 * needs the revision that was checked.
 */
export function namesForeignRevision(
  op: Operation,
  state: OpsState,
  revisions: ReadonlyMap<string, string>,
  documentOf: DocumentOf,
): boolean {
  if (op.type !== 'status.transition' || op.payload.revisionSeenId == null) return false;
  const documentId = revisions.get(op.payload.revisionSeenId);
  const issue = Object.hasOwn(state.issues, op.payload.issueId) ? state.issues[op.payload.issueId] : undefined;
  return !documentId || !issue || documentOfIssue(issue, documentOf) !== documentId;
}

/** Whether `op` would give a markup a second live placement on one revision. */
export function addsSecondPlacement(op: Operation, state: OpsState): boolean {
  let markupId: string;
  let revisionId: string;
  if (op.type === 'placement.create') {
    ({ markupId, revisionId } = op.payload);
  } else if (op.type === 'placement.restore') {
    const current = Object.hasOwn(state.placements, op.entityId) ? state.placements[op.entityId] : undefined;
    if (!current || !current.deleted) return false;
    ({ markupId, revisionId } = current);
  } else {
    return false;
  }
  return Object.values(state.placements).some(
    (p) => !p.deleted && p.id !== op.entityId && p.markupId === markupId && p.revisionId === revisionId,
  );
}

/**
 * Why a response may not be made, or null when it may. On a server a response answers an issue, and
 * the issue is raised for a markup when the first one is made, so every response is found through
 * the markup's issue however it is shown.
 */
export function responseProblem(op: Operation): Rejection | null {
  if (op.type === 'response.create' && op.payload.parent.kind !== 'issue') {
    return { code: 'invalid', message: 'A response answers an issue' };
  }
  return null;
}

/** The markups an operation links an issue to. */
export const markupsLinked = (op: Operation): readonly string[] =>
  op.type === 'issue.create' ? (op.payload.markupIds ?? []) : op.type === 'issue.link' ? [op.payload.markupId] : [];

/** The markups an operation names: those it links an issue to, or takes off one. */
export const markupsNamed = (op: Operation): readonly string[] =>
  op.type === 'issue.unlink' ? [op.payload.markupId] : markupsLinked(op);

/**
 * Why an operation may not change which markups its issue is linked to, or null when it may. An
 * issue is raised for at least one markup and keeps at least one, which is how a document finds it.
 * Its markups are on one document, and a markup has one live issue: whoever raises it second is
 * told the status moved, to look again and decide.
 */
export function issueLinkProblem(op: Operation, state: OpsState, documentOf: DocumentOf): Rejection | null {
  if (op.type === 'issue.unlink') {
    const issue = Object.hasOwn(state.issues, op.entityId) ? state.issues[op.entityId] : undefined;
    return issue && !issue.markupIds.some((id) => id !== op.payload.markupId)
      ? { code: 'invalid', message: 'An issue keeps at least one markup' }
      : null;
  }
  if (op.type !== 'issue.create' && op.type !== 'issue.link') return null;
  const markupIds = markupsLinked(op);
  if (!markupIds.length) return { code: 'invalid', message: 'An issue is raised for at least one markup' };
  const linkedAlready =
    op.type === 'issue.link' && Object.hasOwn(state.issues, op.entityId) ? state.issues[op.entityId]!.markupIds : [];
  if (new Set([...linkedAlready, ...markupIds].map(documentOf)).size > 1) {
    return { code: 'invalid', message: 'The markups of an issue are on one document' };
  }
  for (const markupId of markupIds) {
    if (Object.hasOwn(state.markups, markupId) && state.markups[markupId]!.deleted) {
      return { code: 'deleted', kind: 'markup', id: markupId };
    }
    const other = Object.values(state.issues).find(
      (issue) => !issue.deleted && issue.id !== op.entityId && issue.markupIds.includes(markupId),
    );
    if (other) return { code: 'conflict', conflicts: [{ kind: 'issue', id: other.id, groups: ['status'] }] };
  }
  return null;
}
