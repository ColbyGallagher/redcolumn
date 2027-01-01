import { createHash, randomUUID } from 'node:crypto';
import type {
  AnyOperation,
  Issue,
  ItemKind,
  ItemRef,
  MarkupRecord,
  OperationOf,
  OpsState,
  Placement,
  Response as OpsResponse,
  StatusEvent,
} from '@nb/ops';
import { emptyState, PROTOCOL_VERSION } from '@nb/ops';
import {
  activeReleases,
  authorizeAction,
  authorizeOp,
  checkerGateFor,
  findActiveMember,
  gateCategoryOf,
  itemKey,
  memberLaneIds,
  metaOf,
  partyCanSeeInLane,
  releaseBundle,
  visibleVersionForMember,
  type CheckingState,
  type DraftAccessRef,
  type DraftVisibility,
  type GateConfig,
  type ItemMeta,
  type PolicyContext,
  type PolicyDenyReason,
  type PolicyState,
  type ProcessConfig,
  type ProjectConfig,
  type ReleasedVersionRecord,
} from '@nb/policy';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import { loadActiveLaneRecipients } from './accessPreview.ts';
import type { Broadcaster, StreamEvent } from './broadcaster.ts';
import type { Database } from './db.ts';
import { issueTempLabel, statusEventFromRow } from './issueRows.ts';
import { computeIssueSharedState, type IssueStatusReleaseRow } from './laneStatus.ts';
import {
  loadActiveLaneRecipient,
  recordAndDispatchNotifications,
  type NotificationDispatchDeps,
  type NotificationRecipient,
} from './notificationStore.ts';
import { sharedTicks } from './received.ts';
import type { JobRunner } from './pdfJob.ts';
import { approvedPlacementRev, PLACEMENT_APPROVAL_KEY, withoutPlacementApproval } from './placementApproval.ts';
import { detectPreset, processConfigFor, projectConfigFor, type ProcessPresetId } from './processSettings.ts';
import { callerOf, loadProcess, type Caller, type LoadedProcess } from './processStore.ts';
import type { ReleaseBatchStatus } from './schema.ts';
import { retryTransient } from './txRetry.ts';
import {
  CHECK_DELETE_EVENT,
  isCheckerEditableState,
  isReleasedAcrossWall,
  loadCheckerEvents,
  NO_CHECKER_SUMMARY,
  summarizeCheckerHistory,
  type CheckerSummary,
} from './checkerEvents.ts';

export const RELEASE_BATCH_JOB = 'release.batch';

export const MAX_WORKFLOW_ITEMS_PER_REQUEST = 500;
export const MAX_RETURN_NOTE_LENGTH = 2000;
const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type WorkflowItemKind = 'issue' | 'markup' | 'response' | 'statusEvent';

export interface WorkflowItemRef {
  kind: WorkflowItemKind;
  id: string;
}

export interface ReleaseItemInput extends WorkflowItemRef {
  expectedRev?: number;
}

export interface CheckingItemResult {
  kind: WorkflowItemKind;
  id: string;
  ok: boolean;
  checkingState?: CheckingState;
  approvedRev?: number | null;
  error?: string;
  detail?: string;
}

export interface ReleasePreviewItem {
  kind: WorkflowItemKind;
  id: string;
  title: string | null;
  /** An issue's project number, or `null` while it has none; absent for other items. */
  issueNumber?: number | null;
  /** An issue's temporary label while it has no number; `null` once numbered; absent for other items. */
  tempLabel?: string | null;
  /** True when releasing the issue now will be its first crossing of a wall, so it will be numbered. */
  willBeNumbered?: boolean;
  currentRev: number | null;
  canRelease: boolean;
  reason?: string;
  detail?: string;
  alreadyReleasedTo: string[];
}

export interface ReleasePreviewResult {
  gate: {
    id: string;
    name: string;
    fromLaneId: string;
    toLaneIds: string[];
    requiresCheck: boolean;
  };
  targetLanes: { id: string; name: string }[];
  items: ReleasePreviewItem[];
  summary: {
    releasableCount: number;
    blockedCount: number;
  };
}

export interface ReleaseBatchItemResult {
  kind: WorkflowItemKind;
  id: string;
  ok: boolean;
  rev?: number;
  /** An issue's project number after the release, or `null` if it still has none. Issues only. */
  number?: number | null;
  /** The issue's temporary label while `number` is `null`. Issues only. */
  tempLabel?: string | null;
  releaseIds?: string[];
  alreadyReleased?: boolean;
  error?: string;
  detail?: string;
}

export interface ReleaseBatchView {
  batchId: string;
  projectId: string;
  scopeId: string;
  gateId: string | null;
  targetLaneIds: string[];
  status: ReleaseBatchStatus;
  results: ReleaseBatchItemResult[];
  createdAt: string;
  completedAt: string | null;
}

export interface WorkflowItemSummary {
  kind: WorkflowItemKind;
  id: string;
  title: string;
  issueNumber: number | null;
  /** `Draft-XXXX` while an issue has no project number; `null` for a numbered issue and other items. */
  tempLabel: string | null;
  rev: number;
  originLaneId: string;
  checkingState: CheckingState;
  approvedRev: number | null;
  returnNote: string | null;
  releasedToLaneIds: string[];
  actions: {
    canSubmit: boolean;
    canApprove: boolean;
    canReturn: boolean;
    canRelease: boolean;
  };
  /** The caller may reword the item as a checker, which is possible only before it is released. */
  canCheckEdit: boolean;
  /** The caller may delete the item as a checker, which is possible only before it is released. */
  canCheckDelete: boolean;
  /**
   * What a checker did to the item before release, told only to its author and its originating
   * lane. Always null/0 for a lane the item was released to: nothing of this crosses a wall.
   */
  deletedAt: string | null;
  deletedByCheckerName: string | null;
  checkerNote: string | null;
  checkerEditCount: number;
  /** Caller's lane status for an issue (null for non-issues or when unset). */
  status: string | null;
  /** Latest status released across a wall for an issue, or null if never released across a wall. */
  sharedStatus: string | null;
  /** True when the caller's lane status differs from `sharedStatus`. */
  statusDivergesFromShared: boolean;
  /** Caller's own lane's latest unreleased `statusEvent` id when status diverges, or null. */
  pendingStatusEventId: string | null;
}

export interface WorkflowOverview {
  projectId: string;
  scopeId: string;
  preset?: ProcessPresetId | 'custom';
  actorLaneIds: string[];
  lanes: { id: string; name: string }[];
  gates: {
    id: string;
    name: string;
    fromLaneId: string;
    toLaneIds: string[];
    itemKinds: ('comment' | 'response' | 'status')[];
    requiresCheck: boolean;
  }[];
  items: WorkflowItemSummary[];
}

export type WorkflowError = {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code: string;
  detail?: string;
};

export type Db = Kysely<Database> | Transaction<Database>;

export interface LoadedItemData {
  kind: ItemKind;
  id: string;
  title: string;
  issueNumber: number | null;
  rev: number;
  originLaneId: string;
  ownerUserId: string;
  ownerPartyId: string | null;
  ownerGroupId: string | null;
  draftVisibility: DraftVisibility;
  checkingState: CheckingState;
  approvedRev: number | null;
  returnNote: string | null;
  checkedByGateId: string | null;
  checkingLaneId: string | null;
  streamId: string;
  /** A soft-deleted row, loaded only when the caller asks for deleted items. */
  deleted: boolean;
  record: Record<string, unknown>;
}

export interface ScopeContext {
  loaded: LoadedProcess;
  project: ProjectConfig;
  process: ProcessConfig;
  actorLaneIds: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidBatchId(value: unknown): value is string {
  return typeof value === 'string' && BATCH_ID_RE.test(value);
}

export function normalizeReleaseRequestHash(input: {
  scopeId: string;
  gateId: string;
  targetLaneIds: readonly string[];
  items: readonly ReleaseItemInput[];
}): string {
  const normalized = {
    scopeId: input.scopeId,
    gateId: input.gateId,
    targetLaneIds: [...new Set(input.targetLaneIds)].sort(),
    items: input.items.map((item) => ({
      kind: item.kind,
      id: item.id,
      ...(item.expectedRev !== undefined ? { expectedRev: item.expectedRev } : {}),
    })),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function formatDeny(reason: PolicyDenyReason): { error: string; detail?: string } {
  switch (reason.code) {
    case 'not_found':
      return { error: 'not_found' };
    case 'not_member':
      return { error: 'not_member' };
    case 'forbidden':
      return { error: 'forbidden', ...(reason.detail ? { detail: reason.detail } : {}) };
    case 'locked':
      return { error: 'locked', detail: reason.reason };
    case 'invalid_state':
      return { error: 'invalid_state', detail: reason.detail };
    case 'invalid_config':
      return { error: 'invalid_config' };
  }
}

export async function resolveScopeContext(
  db: Db,
  projectId: string,
  userId: string,
  scopeId?: string,
): Promise<{ ok: true; ctx: ScopeContext; caller: Caller } | WorkflowError> {
  const caller = await callerOf(db, projectId, userId);
  if (!caller) return { ok: false, status: 404, code: 'not_found' };
  const loaded = await loadProcess(db, projectId, scopeId);
  if (!loaded) return { ok: false, status: 404, code: 'not_found' };
  const project = projectConfigFor(projectId, loaded.directory, loaded.settings);
  const process = processConfigFor(loaded.scope, loaded.settings);
  const member = findActiveMember(project, userId);
  const actorLanes = member ? memberLaneIds(member, process) : [];
  return {
    ok: true,
    caller,
    ctx: { loaded, project, process, actorLaneIds: actorLanes },
  };
}

export function extractTitle(kind: ItemKind, record: Record<string, unknown>, fallback = ''): string {
  if (kind === 'issue') {
    return typeof record.title === 'string' ? record.title : fallback;
  }
  if (kind === 'markup') {
    const content = isRecord(record.content) ? record.content : {};
    for (const field of ['comment', 'text', 'subject', 'label']) {
      if (typeof content[field] === 'string' && content[field].trim()) return content[field];
    }
    return fallback;
  }
  if (kind === 'response') {
    return typeof record.body === 'string' ? record.body : fallback;
  }
  if (kind === 'statusEvent') {
    return typeof record.to === 'string' ? record.to : fallback;
  }
  return fallback;
}

/**
 * Loads the requested items (plus linked markups & placements for issues), their active releases,
 * and draft access rows into a `@nb/policy` `PolicyState` for authoritative evaluation.
 */
export async function buildPolicyStateForItems(
  db: Db,
  scopeCtx: ScopeContext,
  refs: readonly { kind: ItemKind; id: string }[],
  options: { includeDeleted?: boolean } = {},
): Promise<{ state: PolicyState; loadedItems: Map<string, LoadedItemData> }> {
  const { loaded, project, process } = scopeCtx;
  const projectId = loaded.projectId;
  const scopeId = loaded.scope.id;
  const baseOps = emptyState();
  const issues: Record<string, Issue> = {};
  const markups: Record<string, MarkupRecord> = {};
  const placements: Record<string, Placement> = {};
  const responses: Record<string, OpsResponse> = {};
  const statusEvents: Record<string, StatusEvent> = {};
  const loadedItems = new Map<string, LoadedItemData>();

  const issueIds = new Set<string>();
  const markupIds = new Set<string>();
  const responseIds = new Set<string>();
  const statusEventIds = new Set<string>();

  for (const ref of refs) {
    if (ref.kind === 'issue') issueIds.add(ref.id);
    else if (ref.kind === 'markup') markupIds.add(ref.id);
    else if (ref.kind === 'response') responseIds.add(ref.id);
    else if (ref.kind === 'statusEvent') statusEventIds.add(ref.id);
  }

  // Load issues and their linked markup ids first so linked markups & placements travel in releaseBundle.
  const issueLinksByIssue = new Map<string, string[]>();
  if (issueIds.size > 0) {
    const issueRows = await db
      .selectFrom('issues')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('scope_id', '=', scopeId)
      .where('id', 'in', [...issueIds])
      .$if(!options.includeDeleted, (qb) => qb.where('deleted', '=', false))
      .execute();

    const foundIssueIds = issueRows.map((r) => r.id);
    if (foundIssueIds.length > 0) {
      const linkRows = await db
        .selectFrom('issue_links')
        .select(['issue_id', 'markup_id'])
        .where('issue_id', 'in', foundIssueIds)
        .execute();
      for (const link of linkRows) {
        const list = issueLinksByIssue.get(link.issue_id) ?? [];
        list.push(link.markup_id);
        issueLinksByIssue.set(link.issue_id, list);
        markupIds.add(link.markup_id);
      }
    }

    for (const row of issueRows) {
      const rec = (isRecord(row.record_json) ? structuredClone(row.record_json) : {}) as Record<string, unknown>;
      const linkedMarkups = issueLinksByIssue.get(row.id) ?? (Array.isArray(rec.markupIds) ? (rec.markupIds as string[]) : []);
      const issueRec: Issue = {
        ...(rec as unknown as Issue),
        id: row.id,
        scopeId: row.scope_id,
        number: row.number,
        title: row.title || (typeof rec.title === 'string' ? rec.title : ''),
        markupIds: linkedMarkups,
        checked: row.ticked,
        owner: isRecord(rec.owner)
          ? (rec.owner as unknown as Issue['owner'])
          : { userId: row.owner_user_id, partyId: row.owner_party_id, groupId: row.owner_group_id },
        raisedBy: isRecord(rec.raisedBy)
          ? (rec.raisedBy as unknown as Issue['raisedBy'])
          : { userId: row.owner_user_id, partyId: row.owner_party_id, groupId: row.owner_group_id },
        rev: row.rev,
        deleted: row.deleted,
      };
      issues[row.id] = issueRec;
      loadedItems.set(itemKey('issue', row.id), {
        kind: 'issue',
        id: row.id,
        title: issueRec.title,
        issueNumber: row.number,
        rev: row.rev,
        originLaneId: row.origin_lane_id,
        ownerUserId: row.owner_user_id,
        ownerPartyId: row.owner_party_id,
        ownerGroupId: row.owner_group_id,
        draftVisibility: row.draft_visibility,
        checkingState: row.checking_state,
        approvedRev: row.approved_rev,
        returnNote: row.return_note,
        checkedByGateId: row.checked_by_gate_id,
        checkingLaneId: row.checking_lane_id,
        streamId: projectId,
        deleted: row.deleted,
        record: issueRec as unknown as Record<string, unknown>,
      });
    }
  }

  // Load markups and their placements.
  if (markupIds.size > 0) {
    const markupRows = await db
      .selectFrom('markups')
      .selectAll()
      .where('scope_id', '=', scopeId)
      .where('id', 'in', [...markupIds])
      .$if(!options.includeDeleted, (qb) => qb.where('deleted', '=', false))
      .execute();

    const foundMarkupIds: string[] = [];
    for (const row of markupRows) {
      if (!row.origin_lane_id) continue;
      foundMarkupIds.push(row.id);
      const rec = (isRecord(row.record_json) ? structuredClone(row.record_json) : {}) as Record<string, unknown>;
      const markupRec: MarkupRecord = {
        ...(rec as unknown as MarkupRecord),
        id: row.id,
        scopeId: row.scope_id,
        type: row.type as MarkupRecord['type'],
        owner: isRecord(rec.owner)
          ? (rec.owner as unknown as MarkupRecord['owner'])
          : { userId: row.owner_user_id, partyId: row.owner_party_id, groupId: row.owner_group_id },
        rev: row.rev,
        deleted: row.deleted,
      };
      markups[row.id] = markupRec;
      loadedItems.set(itemKey('markup', row.id), {
        kind: 'markup',
        id: row.id,
        title: extractTitle('markup', markupRec as unknown as Record<string, unknown>, row.type),
        issueNumber: null,
        rev: row.rev,
        originLaneId: row.origin_lane_id,
        ownerUserId: row.owner_user_id,
        ownerPartyId: row.owner_party_id,
        ownerGroupId: row.owner_group_id,
        draftVisibility: row.draft_visibility,
        checkingState: row.checking_state,
        approvedRev: row.approved_rev,
        returnNote: row.return_note,
        checkedByGateId: row.checked_by_gate_id,
        checkingLaneId: row.checking_lane_id,
        streamId: row.stream_id,
        deleted: row.deleted,
        record: markupRec as unknown as Record<string, unknown>,
      });
    }

    if (foundMarkupIds.length > 0) {
      const placementRows = await db
        .selectFrom('placements')
        .selectAll()
        .where('markup_id', 'in', foundMarkupIds)
        .where('deleted', '=', false)
        .execute();
      for (const row of placementRows) {
        const parent = loadedItems.get(itemKey('markup', row.markup_id));
        const originLaneId = row.origin_lane_id ?? parent?.originLaneId;
        if (!originLaneId || !parent) continue;
        const rec = (isRecord(row.record_json) ? withoutPlacementApproval(structuredClone(row.record_json)) : {}) as Record<string, unknown>;
        const placementRec: Placement = {
          ...(rec as unknown as Placement),
          id: row.id,
          markupId: row.markup_id,
          revisionId: row.revision_id,
          pageId: row.page_id,
          rev: row.rev,
          deleted: row.deleted,
        };
        placements[row.id] = placementRec;
        loadedItems.set(itemKey('placement', row.id), {
          kind: 'placement',
          id: row.id,
          title: parent.title,
          issueNumber: null,
          rev: row.rev,
          originLaneId,
          ownerUserId: parent.ownerUserId,
          ownerPartyId: row.owner_party_id ?? parent.ownerPartyId,
          ownerGroupId: parent.ownerGroupId,
          draftVisibility: parent.draftVisibility,
          checkingState: parent.checkingState,
          // Approved only if the parent still is and this placement has not moved since it was.
          approvedRev: parent.approvedRev !== null && approvedPlacementRev(row.record_json) === row.rev ? row.rev : null,
          returnNote: null,
          checkedByGateId: parent.checkedByGateId,
          checkingLaneId: parent.checkingLaneId,
          streamId: row.stream_id,
          deleted: row.deleted,
          record: placementRec as unknown as Record<string, unknown>,
        });
      }
    }
  }

  // Load responses.
  if (responseIds.size > 0) {
    const responseRows = await db
      .selectFrom('responses')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('scope_id', '=', scopeId)
      .where('id', 'in', [...responseIds])
      .$if(!options.includeDeleted, (qb) => qb.where('deleted', '=', false))
      .execute();
    for (const row of responseRows) {
      const rec = (isRecord(row.record_json) ? structuredClone(row.record_json) : {}) as Record<string, unknown>;
      const respRec: OpsResponse = {
        ...(rec as unknown as OpsResponse),
        id: row.id,
        kind: row.kind === 'formal' ? 'formal' : 'reply',
        owner: isRecord(rec.owner)
          ? (rec.owner as unknown as OpsResponse['owner'])
          : { userId: row.owner_user_id, partyId: row.owner_party_id, groupId: row.owner_group_id },
        rev: row.rev,
        deleted: row.deleted,
      };
      responses[row.id] = respRec;
      loadedItems.set(itemKey('response', row.id), {
        kind: 'response',
        id: row.id,
        title: extractTitle('response', respRec as unknown as Record<string, unknown>),
        issueNumber: null,
        rev: row.rev,
        originLaneId: row.origin_lane_id,
        ownerUserId: row.owner_user_id,
        ownerPartyId: row.owner_party_id,
        ownerGroupId: row.owner_group_id,
        draftVisibility: row.draft_visibility,
        checkingState: row.checking_state,
        approvedRev: row.approved_rev,
        returnNote: row.return_note,
        checkedByGateId: row.checked_by_gate_id,
        checkingLaneId: row.checking_lane_id,
        streamId: projectId,
        deleted: row.deleted,
        record: respRec as unknown as Record<string, unknown>,
      });
    }
  }

  // Load status events.
  if (statusEventIds.size > 0) {
    const evRows = await db
      .selectFrom('status_events')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('scope_id', '=', scopeId)
      .where('id', 'in', [...statusEventIds])
      .execute();
    for (const row of evRows) {
      const evRec: StatusEvent = {
        id: row.id,
        issueId: row.issue_id,
        laneId: row.origin_lane_id,
        from: row.from_status,
        to: row.to_status,
        actor: { userId: row.actor_user_id, partyId: row.actor_party_id, groupId: null },
        at: row.received_at.getTime(),
        clientTime: row.client_time ? row.client_time.getTime() : null,
        note: row.note,
        revisionSeenId: row.revision_seen_id,
        rev: 1,
      };
      statusEvents[row.id] = evRec;
      const laneDefaultDraft =
        process.lanes.find((l) => l.id === row.origin_lane_id)?.defaultDraftVisibility ??
        loaded.settings.defaultDraftVisibility;
      loadedItems.set(itemKey('statusEvent', row.id), {
        kind: 'statusEvent',
        id: row.id,
        title: row.to_status,
        issueNumber: null,
        rev: row.rev,
        originLaneId: row.origin_lane_id,
        ownerUserId: row.actor_user_id,
        ownerPartyId: row.actor_party_id,
        ownerGroupId: null,
        draftVisibility: laneDefaultDraft,
        checkingState: 'draft',
        // Status events are immutable and cannot undergo checking transitions; treat as approved for status gates.
        approvedRev: row.rev,
        returnNote: null,
        checkedByGateId: null,
        checkingLaneId: null,
        streamId: projectId,
        deleted: false,
        record: evRec as unknown as Record<string, unknown>,
      });
    }
  }

  // Load releases and draft access rows for all loaded items.
  const allIds = [...new Set([...loadedItems.values()].map((i) => i.id))];
  const releasesByKey = new Map<string, Record<string, ReleasedVersionRecord[]>>();
  const ticks = await sharedTicks(db, Object.keys(issues));
  const draftAccessByKey = new Map<string, DraftAccessRef[]>();

  if (allIds.length > 0) {
    const [releaseRows, draftRows] = await Promise.all([
      db
        .selectFrom('releases')
        .selectAll()
        .where('project_id', '=', projectId)
        .where('scope_id', '=', scopeId)
        .where('item_id', 'in', allIds)
        .orderBy('released_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      db
        .selectFrom('item_draft_access')
        .select(['item_kind', 'item_id', 'subject_kind', 'subject_id'])
        .where('item_id', 'in', allIds)
        .execute(),
    ]);

    for (const rel of releaseRows) {
      const k = itemKey(rel.item_kind as ItemKind, rel.item_id);
      if (!loadedItems.has(k)) continue;
      let byLane = releasesByKey.get(k);
      if (!byLane) {
        byLane = {};
        releasesByKey.set(k, byLane);
      }
      const list = byLane[rel.to_lane_id] ?? [];
      list.push({
        releaseId: rel.id,
        rev: rel.version_rev,
        fromLaneId: rel.from_lane_id,
        gateId: rel.gate_id,
        at: rel.released_at.getTime(),
        by: { userId: rel.released_by, partyId: null, groupId: null },
        ...(rel.withdrawn_at ? { withdrawn: true } : {}),
      });
      byLane[rel.to_lane_id] = list;
    }

    for (const draft of draftRows) {
      const k = itemKey(draft.item_kind as ItemKind, draft.item_id);
      if (!loadedItems.has(k)) continue;
      const list = draftAccessByKey.get(k) ?? [];
      if (!list.some((r) => r.kind === draft.subject_kind && r.id === draft.subject_id)) {
        list.push({ kind: draft.subject_kind, id: draft.subject_id });
      }
      draftAccessByKey.set(k, list);
    }
  }

  const meta: Record<string, ItemMeta> = {};
  for (const [key, item] of loadedItems.entries()) {
    const ownerMember = findActiveMember(project, item.ownerUserId);
    const category = gateCategoryOf(item.kind);
    const gateCheckers = process.gates
      .filter((g) => g.fromLaneId === item.originLaneId && g.itemKinds.includes(category))
      .flatMap((g) => g.checkers ?? []);
    const storedDraftRefs = (draftAccessByKey.get(key) ?? []).filter(
      (r) => !(r.kind === 'user' && r.id === item.ownerUserId),
    );
    const assignedCheckers: DraftAccessRef[] = [];
    const seen = new Set<string>();
    for (const ref of [...storedDraftRefs, ...gateCheckers]) {
      const rk = `${ref.kind}:${ref.id}`;
      if (seen.has(rk)) continue;
      seen.add(rk);
      assignedCheckers.push(ref);
    }

    const releasesByLane = releasesByKey.get(key) ?? {};
    const itemMeta: ItemMeta = {
      kind: item.kind,
      id: item.id,
      scopeId,
      originLaneId: item.originLaneId,
      owner: { userId: item.ownerUserId, partyId: item.ownerPartyId, groupId: item.ownerGroupId },
      ownerGroupIds: ownerMember ? [...ownerMember.groupIds] : [],
      draftVisibility: item.draftVisibility,
      checkingState: item.checkingState,
      approvedRev: item.approvedRev,
      returnNote: item.returnNote,
      checkedByGateId: item.checkedByGateId,
      checkingLaneId: item.checkingLaneId,
      assignedCheckers,
      releasesByLane,
      latestRev: item.rev,
      ...(ticks.has(item.id) ? { markedRevs: ticks.get(item.id)!.map((tick) => tick.rev) } : {}),
      history: [],
    };
    meta[key] = itemMeta;
  }

  const ops: OpsState = {
    ...baseOps,
    issues,
    markups,
    placements,
    responses,
    statusEvents,
  };

  return {
    state: { ops, meta, versions: {}, nextIssueNumber: 1 },
    loadedItems,
  };
}

/** Checkers who should gain `item_draft_access` when an item is submitted for internal check. */
function internalCheckersFor(scopeCtx: ScopeContext, originLaneId: string, kind: ItemKind): DraftAccessRef[] {
  const { loaded, project, process } = scopeCtx;
  const category = gateCategoryOf(kind);
  const refs: DraftAccessRef[] = [];
  const seen = new Set<string>();
  const add = (ref: DraftAccessRef) => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  for (const gate of process.gates) {
    if (gate.fromLaneId === originLaneId && gate.itemKinds.includes(category)) {
      for (const checker of gate.checkers ?? []) add(checker);
    }
  }
  // Project admins in the originating lane hold `check.review` via `lead_reviewer` / `review_coordinator`.
  for (const person of loaded.directory.people) {
    if (person.role !== 'project_admin' || person.state !== 'active') continue;
    const member = findActiveMember(project, person.userId);
    if (member && memberLaneIds(member, process).includes(originLaneId)) {
      add({ kind: 'user', id: person.userId });
    }
  }
  return refs;
}

export async function updateItemCheckingColumns(
  trx: Transaction<Database>,
  kind: ItemKind,
  id: string,
  values: {
    checking_state: CheckingState;
    approved_rev?: number | null;
    return_note?: string | null;
    checked_by_gate_id?: string | null;
    checking_lane_id?: string | null;
  },
  now: Date,
): Promise<void> {
  if (kind === 'issue') {
    await trx
      .updateTable('issues')
      .set({ ...values, updated_at: now })
      .where('id', '=', id)
      .execute();
  } else if (kind === 'markup') {
    await trx
      .updateTable('markups')
      .set({ ...values, updated_at: now })
      .where('id', '=', id)
      .execute();
  } else if (kind === 'response') {
    await trx
      .updateTable('responses')
      .set({ ...values, updated_at: now })
      .where('id', '=', id)
      .execute();
  }
  // `status_events` rows are immutable (enforced by trigger); releases/access rows govern them.
}

async function grantDraftAccess(
  trx: Transaction<Database>,
  kind: ItemKind,
  id: string,
  rev: number,
  refs: readonly DraftAccessRef[],
): Promise<void> {
  for (const ref of refs) {
    await trx
      .insertInto('item_draft_access')
      .values({
        item_kind: kind,
        item_id: id,
        version_rev: rev,
        subject_kind: ref.kind,
        subject_id: ref.id,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
}

// ---------------------------------------------------------------------------------------------
// Checking transitions: submit, approve, return
// ---------------------------------------------------------------------------------------------

function dedupeWorkflowItems(items: readonly WorkflowItemRef[]): WorkflowItemRef[] {
  const seen = new Set<string>();
  const out: WorkflowItemRef[] = [];
  for (const item of items) {
    const k = itemKey(item.kind, item.id);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

const STATUS_EVENT_IMMUTABLE_DETAIL = 'Status events are immutable and cannot undergo checking transitions';

function workflowItemLabel(kind: WorkflowItemKind, issueNumber: number | null): string {
  if (kind === 'issue') return issueNumber !== null ? `Issue #${issueNumber}` : 'Issue';
  if (kind === 'markup') return 'Markup';
  if (kind === 'response') return 'Response';
  return 'Status update';
}

async function resolveActiveOriginCheckers(
  db: Kysely<Database>,
  projectId: string,
  originLaneId: string,
  checkerRefs: readonly DraftAccessRef[],
  excludeUserId: string,
): Promise<NotificationRecipient[]> {
  if (checkerRefs.length === 0) return [];
  const laneRecipients = await loadActiveLaneRecipients(db, projectId, originLaneId, excludeUserId);
  if (laneRecipients.length === 0) return [];

  const checkerUserIds = new Set<string>();
  const groupIds: string[] = [];
  for (const ref of checkerRefs) {
    if (ref.kind === 'user') checkerUserIds.add(ref.id);
    else if (ref.kind === 'group') groupIds.push(ref.id);
  }

  if (groupIds.length > 0) {
    const groupRows = await db
      .selectFrom('group_members')
      .innerJoin('groups', 'groups.id', 'group_members.group_id')
      .select('group_members.user_id as user_id')
      .where('groups.project_id', '=', projectId)
      .where('group_members.group_id', 'in', groupIds)
      .execute();
    for (const row of groupRows) {
      checkerUserIds.add(row.user_id);
    }
  }

  return laneRecipients.filter((r) => checkerUserIds.has(r.userId));
}

export async function submitForCheck(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    items: readonly WorkflowItemRef[];
    notifications?: NotificationDispatchDeps;
  },
): Promise<{ ok: true; results: CheckingItemResult[] } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;

  const uniqueItems = dedupeWorkflowItems(input.items);
  const results: CheckingItemResult[] = [];

  for (const item of uniqueItems) {
    if (item.kind === 'statusEvent') {
      results.push({
        kind: item.kind,
        id: item.id,
        ok: false,
        error: 'invalid_state',
        detail: STATUS_EVENT_IMMUTABLE_DETAIL,
      });
      continue;
    }

    let pendingSubmit: {
      originLaneId: string;
      title: string;
      issueNumber: number | null;
      checkers: DraftAccessRef[];
    } | null = null;

    const itemResult = await db.transaction().execute(async (trx): Promise<CheckingItemResult> => {
      const now = new Date();
      await lockItemRow(trx, item.kind, item.id);

      const { state, loadedItems } = await buildPolicyStateForItems(trx, ctx, [item]);
      const policyCtx: PolicyContext = {
        actorUserId: input.actorUserId,
        project: ctx.project,
        process: ctx.process,
        state,
      };

      const decision = authorizeAction({ type: 'check.submit', itemKind: item.kind, itemId: item.id }, policyCtx);
      if (!decision.ok) {
        return { kind: item.kind, id: item.id, ok: false, ...formatDeny(decision.reason) };
      }

      const loaded = loadedItems.get(itemKey(item.kind, item.id));
      if (!loaded) {
        return { kind: item.kind, id: item.id, ok: false, error: 'not_found' };
      }

      const checkers = internalCheckersFor(ctx, loaded.originLaneId, item.kind);
      const linked = releaseBundle([{ kind: item.kind, id: item.id, rev: loaded.rev }], policyCtx);

      await updateItemCheckingColumns(
        trx,
        item.kind,
        item.id,
        { checking_state: 'submitted', approved_rev: null, return_note: null },
        now,
      );
      await grantDraftAccess(trx, item.kind, item.id, loaded.rev, checkers);

      for (const l of linked) {
        await lockItemRow(trx, l.kind, l.id);
        await updateItemCheckingColumns(
          trx,
          l.kind,
          l.id,
          { checking_state: 'submitted', approved_rev: null, return_note: null },
          now,
        );
        await grantDraftAccess(trx, l.kind, l.id, l.rev, checkers);
      }

      pendingSubmit = {
        originLaneId: loaded.originLaneId,
        title: loaded.title,
        issueNumber: loaded.issueNumber,
        checkers,
      };

      return { kind: item.kind, id: item.id, ok: true, checkingState: 'submitted', approvedRev: null };
    });

    if (itemResult.ok && pendingSubmit) {
      const info = pendingSubmit as {
        originLaneId: string;
        title: string;
        issueNumber: number | null;
        checkers: DraftAccessRef[];
      };
      try {
        const recipients = await resolveActiveOriginCheckers(
          db,
          input.projectId,
          info.originLaneId,
          info.checkers,
          input.actorUserId,
        );
        const label = workflowItemLabel(item.kind, info.issueNumber);
        await recordAndDispatchNotifications(
          db,
          recipients,
          {
            projectId: input.projectId,
            scopeId: ctx.loaded.scope.id,
            laneId: info.originLaneId,
            kind: 'item_submitted',
            itemKind: item.kind,
            itemId: item.id,
            title: `${label} submitted for checking`,
            body: info.title ? `${label}: ${info.title}` : `${label} was submitted for checking.`,
          },
          input.notifications,
        );
      } catch (err) {
        input.notifications?.logger?.warn({ err, itemId: item.id }, 'Failed to dispatch submit notifications');
      }
    }

    results.push(itemResult);
  }

  return { ok: true, results };
}

export async function approveCheckedItems(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    gateId?: string;
    items: readonly WorkflowItemRef[];
  },
): Promise<{ ok: true; results: CheckingItemResult[] } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;

  const requestedGate = input.gateId !== undefined ? ctx.process.gates.find((g) => g.id === input.gateId) : undefined;
  if (input.gateId !== undefined && !requestedGate) {
    return { ok: false, status: 404, code: 'not_found' };
  }

  const uniqueItems = dedupeWorkflowItems(input.items);
  const results: CheckingItemResult[] = [];

  for (const item of uniqueItems) {
    if (item.kind === 'statusEvent') {
      results.push({
        kind: item.kind,
        id: item.id,
        ok: false,
        error: 'invalid_state',
        detail: STATUS_EVENT_IMMUTABLE_DETAIL,
      });
      continue;
    }

    const itemResult = await db.transaction().execute(async (trx): Promise<CheckingItemResult> => {
      const now = new Date();
      // Approving a markup also writes to its placements: streams first, as every other writer does.
      await lockReleaseStreams(trx, input.projectId, item);
      await lockItemRow(trx, item.kind, item.id);

      const { state, loadedItems } = await buildPolicyStateForItems(trx, ctx, [item]);
      const policyCtx: PolicyContext = {
        actorUserId: input.actorUserId,
        project: ctx.project,
        process: ctx.process,
        state,
      };

      const decision = authorizeAction({ type: 'check.approve', itemKind: item.kind, itemId: item.id }, policyCtx);
      if (!decision.ok) {
        return { kind: item.kind, id: item.id, ok: false, ...formatDeny(decision.reason) };
      }

      const loaded = loadedItems.get(itemKey(item.kind, item.id));
      if (!loaded) {
        return { kind: item.kind, id: item.id, ok: false, error: 'not_found' };
      }

      if (requestedGate) {
        if (
          requestedGate.fromLaneId !== loaded.originLaneId ||
          !requestedGate.itemKinds.includes(gateCategoryOf(item.kind))
        ) {
          return {
            kind: item.kind,
            id: item.id,
            ok: false,
            error: 'forbidden',
            detail: 'Gate does not match item origin lane or kind',
          };
        }
        // Verify checker authority specifically against the requested gate, not any other gate on the lane.
        // Real visibility was already verified by `decision.ok` above; set `draftVisibility: 'lane'`
        // here so `authorizeAction` evaluates checker authority rather than turning it into `not_found`.
        const k = itemKey(item.kind, item.id);
        const itemMeta = state.meta[k]!;
        const gateScopedState: PolicyState = {
          ...state,
          meta: {
            ...state.meta,
            [k]: {
              ...itemMeta,
              draftVisibility: 'lane',
              assignedCheckers: [...(requestedGate.checkers ?? [])],
            },
          },
        };
        const gateDecision = authorizeAction(
          { type: 'check.approve', itemKind: item.kind, itemId: item.id },
          {
            actorUserId: input.actorUserId,
            project: ctx.project,
            process: { ...ctx.process, gates: [requestedGate] },
            state: gateScopedState,
          },
        );
        if (!gateDecision.ok) {
          return { kind: item.kind, id: item.id, ok: false, ...formatDeny(gateDecision.reason) };
        }
      }

      const linked = releaseBundle([{ kind: item.kind, id: item.id, rev: loaded.rev }], policyCtx);

      await updateItemCheckingColumns(
        trx,
        item.kind,
        item.id,
        { checking_state: 'approved', approved_rev: loaded.rev, return_note: null },
        now,
      );
      for (const l of linked) {
        await lockItemRow(trx, l.kind, l.id);
        await updateItemCheckingColumns(
          trx,
          l.kind,
          l.id,
          { checking_state: 'approved', approved_rev: l.rev, return_note: null },
          now,
        );
      }
      await approvePlacements(trx, ctx, input.actorUserId, state, [{ kind: item.kind, id: item.id }, ...linked]);

      return { kind: item.kind, id: item.id, ok: true, checkingState: 'approved', approvedRev: loaded.rev };
    });

    results.push(itemResult);
  }

  return { ok: true, results };
}

/**
 * Notes the approved revision on every placement that was approved: those listed, and those of the
 * listed markups, at the revision the checker can see.
 */
async function approvePlacements(
  trx: Transaction<Database>,
  ctx: ScopeContext,
  actorUserId: string,
  state: PolicyState,
  approved: readonly { kind: ItemKind; id: string }[],
): Promise<void> {
  const member = findActiveMember(ctx.project, actorUserId);
  if (!member) return;
  const approvedKeys = new Set(approved.map((ref) => itemKey(ref.kind, ref.id)));
  for (const placement of Object.values(state.ops.placements)) {
    if (!approvedKeys.has(itemKey('markup', placement.markupId)) && !approvedKeys.has(itemKey('placement', placement.id))) {
      continue;
    }
    const meta = metaOf(state, 'placement', placement.id);
    if (!meta || visibleVersionForMember(member, meta, ctx.project, ctx.process)?.rev !== placement.rev) continue;
    await trx
      .updateTable('placements')
      .set({
        record_json: sql`jsonb_set(record_json, ARRAY[${PLACEMENT_APPROVAL_KEY}::text], to_jsonb(${placement.rev}::int))`,
      })
      .where('id', '=', placement.id)
      .where('rev', '=', placement.rev)
      .execute();
  }
}

/**
 * Resolves `checking_lane_id` for a return transition: origin lane for internal returns, or the
 * receiving lane in `actorLaneIds` that received the item via `crossGate` (never `actorLaneIds[0]`).
 */
export function resolveCheckingLaneId(input: {
  isInternal: boolean;
  originLaneId: string;
  crossGate: Pick<GateConfig, 'id' | 'toLaneIds'> | undefined;
  actorLaneIds: readonly string[];
  meta: Pick<ItemMeta, 'releasesByLane'>;
}): string | null {
  if (input.isInternal) return input.originLaneId;
  const { crossGate, actorLaneIds, meta } = input;
  if (!crossGate) return null;
  return (
    actorLaneIds.find(
      (laneId) =>
        crossGate.toLaneIds.includes(laneId) &&
        activeReleases(meta as ItemMeta, laneId).some((r) => r.gateId === crossGate.id),
    ) ?? null
  );
}

export async function returnCheckedItems(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    gateId?: string;
    note?: string | null;
    items: readonly WorkflowItemRef[];
    notifications?: NotificationDispatchDeps;
  },
): Promise<{ ok: true; results: CheckingItemResult[] } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;

  const trimmedNote = typeof input.note === 'string' ? input.note.trim() : '';
  if (trimmedNote.length > MAX_RETURN_NOTE_LENGTH) {
    return { ok: false, status: 400, code: 'invalid_request', detail: 'Return note is too long' };
  }
  const normalizedNote = trimmedNote.length > 0 ? trimmedNote : null;

  const uniqueItems = dedupeWorkflowItems(input.items);
  const results: CheckingItemResult[] = [];

  for (const item of uniqueItems) {
    if (item.kind === 'statusEvent') {
      results.push({
        kind: item.kind,
        id: item.id,
        ok: false,
        error: 'invalid_state',
        detail: STATUS_EVENT_IMMUTABLE_DETAIL,
      });
      continue;
    }

    let pendingReturn: {
      originLaneId: string;
      ownerUserId: string;
      issueNumber: number | null;
    } | null = null;

    const itemResult = await db.transaction().execute(async (trx): Promise<CheckingItemResult> => {
      const now = new Date();
      await lockItemRow(trx, item.kind, item.id);

      const { state, loadedItems } = await buildPolicyStateForItems(trx, ctx, [item]);
      const policyCtx: PolicyContext = {
        actorUserId: input.actorUserId,
        project: ctx.project,
        process: ctx.process,
        state,
      };

      const meta = metaOf(state, item.kind, item.id);
      const isInternal = meta !== undefined && ctx.actorLaneIds.includes(meta.originLaneId);
      const decision = authorizeAction(
        {
          type: 'check.return',
          itemKind: item.kind,
          itemId: item.id,
          ...(!isInternal && input.gateId !== undefined ? { gateId: input.gateId } : {}),
        },
        policyCtx,
      );
      if (!decision.ok) {
        return { kind: item.kind, id: item.id, ok: false, ...formatDeny(decision.reason) };
      }

      const loaded = loadedItems.get(itemKey(item.kind, item.id));
      if (!loaded || !meta) {
        return { kind: item.kind, id: item.id, ok: false, error: 'not_found' };
      }

      const crossGate = checkerGateFor(policyCtx, item.kind, item.id, 'return');
      const checkingLaneId = resolveCheckingLaneId({
        isInternal,
        originLaneId: loaded.originLaneId,
        crossGate,
        actorLaneIds: ctx.actorLaneIds,
        meta,
      });
      const linked = releaseBundle([{ kind: item.kind, id: item.id, rev: loaded.rev }], policyCtx);

      await updateItemCheckingColumns(
        trx,
        item.kind,
        item.id,
        {
          checking_state: 'returned',
          approved_rev: null,
          return_note: normalizedNote,
          checked_by_gate_id: crossGate?.id ?? null,
          checking_lane_id: checkingLaneId,
        },
        now,
      );
      for (const l of linked) {
        await lockItemRow(trx, l.kind, l.id);
        await updateItemCheckingColumns(
          trx,
          l.kind,
          l.id,
          {
            checking_state: 'returned',
            approved_rev: null,
            return_note: normalizedNote,
            checked_by_gate_id: crossGate?.id ?? null,
            checking_lane_id: checkingLaneId,
          },
          now,
        );
      }

      pendingReturn = {
        originLaneId: loaded.originLaneId,
        ownerUserId: loaded.ownerUserId,
        issueNumber: loaded.issueNumber,
      };

      return { kind: item.kind, id: item.id, ok: true, checkingState: 'returned', approvedRev: null };
    });

    if (itemResult.ok && pendingReturn) {
      const info = pendingReturn as {
        originLaneId: string;
        ownerUserId: string;
        issueNumber: number | null;
      };
      if (info.ownerUserId !== input.actorUserId) {
        try {
          const recipient = await loadActiveLaneRecipient(db, input.projectId, info.originLaneId, info.ownerUserId);
          if (recipient) {
            const label = workflowItemLabel(item.kind, info.issueNumber);
            await recordAndDispatchNotifications(
              db,
              [recipient],
              {
                projectId: input.projectId,
                scopeId: ctx.loaded.scope.id,
                laneId: info.originLaneId,
                kind: 'item_returned',
                itemKind: item.kind,
                itemId: item.id,
                title: `${label} returned for changes`,
                body: normalizedNote ? `${label} was returned: ${normalizedNote}` : `${label} was returned for changes.`,
              },
              input.notifications,
            );
          }
        } catch (err) {
          input.notifications?.logger?.warn({ err, itemId: item.id }, 'Failed to dispatch return notification');
        }
      }
    }

    results.push(itemResult);
  }

  return { ok: true, results };
}

// ---------------------------------------------------------------------------------------------
// Release preview & bulk release job
// ---------------------------------------------------------------------------------------------

function resolveGateAndTargets(
  process: ProcessConfig,
  gateId: string,
  targetLaneIds?: readonly string[],
): { ok: true; gate: GateConfig; targetLaneIds: string[] } | WorkflowError {
  const gate = process.gates.find((g) => g.id === gateId);
  if (!gate) return { ok: false, status: 404, code: 'not_found' };
  const resolvedTargets = targetLaneIds && targetLaneIds.length > 0 ? [...new Set(targetLaneIds)] : [...gate.toLaneIds];
  if (resolvedTargets.length === 0 || !resolvedTargets.every((id) => gate.toLaneIds.includes(id))) {
    return { ok: false, status: 400, code: 'invalid_target_lanes' };
  }
  return { ok: true, gate, targetLaneIds: resolvedTargets };
}

export async function previewRelease(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    gateId: string;
    targetLaneIds?: readonly string[];
    items: readonly WorkflowItemRef[];
  },
): Promise<{ ok: true; preview: ReleasePreviewResult } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;

  const gateRes = resolveGateAndTargets(ctx.process, input.gateId, input.targetLaneIds);
  if (!gateRes.ok) return gateRes;
  const { gate, targetLaneIds } = gateRes;

  const { state, loadedItems } = await buildPolicyStateForItems(db, ctx, input.items);
  const member = findActiveMember(ctx.project, input.actorUserId);
  const actorLaneId = ctx.actorLaneIds.includes(gate.fromLaneId) ? gate.fromLaneId : ctx.actorLaneIds[0];
  const inGateFromLane = ctx.actorLaneIds.includes(gate.fromLaneId);
  const scopeId = ctx.loaded.scope.id;

  // Load immutable snapshots from item_versions for any item where the caller only sees an older rev.
  const olderVersionIds = new Set<string>();
  const visibleByKey = new Map<string, { rev: number; viaLaneId: string; visibility: 'draft' | 'internal' | 'released' }>();
  for (const item of input.items) {
    const key = itemKey(item.kind, item.id);
    const meta = metaOf(state, item.kind, item.id);
    const loaded = loadedItems.get(key);
    const visible = member && meta ? visibleVersionForMember(member, meta, ctx.project, ctx.process) : null;
    if (meta && loaded && visible) {
      visibleByKey.set(key, visible);
      if (visible.rev !== loaded.rev) {
        olderVersionIds.add(item.id);
      }
    }
  }

  const snapshotByKeyRev = new Map<string, Record<string, unknown>>();
  if (olderVersionIds.size > 0) {
    const rows = await db
      .selectFrom('item_versions')
      .select(['item_kind', 'item_id', 'version_rev', 'record_json'])
      .where('project_id', '=', input.projectId)
      .where('scope_id', '=', scopeId)
      .where('item_id', 'in', [...olderVersionIds])
      .execute();
    for (const row of rows) {
      if (isRecord(row.record_json)) {
        snapshotByKeyRev.set(`${row.item_kind}:${row.item_id}:${row.version_rev}`, row.record_json);
      }
    }
  }

  const laneNameById = new Map(ctx.process.lanes.map((l) => [l.id, l.name]));
  const items: ReleasePreviewItem[] = [];
  let releasableCount = 0;
  let blockedCount = 0;

  // An item a checker deleted is told to those who may see it as deleted, not as missing. It can never be released.
  const notShown = input.items.filter((item) => !visibleByKey.has(itemKey(item.kind, item.id)));
  const deletedByChecker = new Map(
    (notShown.length > 0 ? await listCheckerDeletedItems(db, ctx, input.actorUserId, notShown) : []).map((d) => [itemKey(d.kind, d.id), d]),
  );

  for (const item of input.items) {
    const key = itemKey(item.kind, item.id);
    const meta = metaOf(state, item.kind, item.id);
    const loaded = loadedItems.get(key);
    const visible = visibleByKey.get(key) ?? null;

    const gone = deletedByChecker.get(key);
    if (gone) {
      blockedCount += 1;
      items.push({
        kind: item.kind,
        id: item.id,
        title: gone.title,
        currentRev: gone.rev,
        canRelease: false,
        reason: 'deleted',
        detail: 'A checker deleted this item before release',
        alreadyReleasedTo: [],
      });
      continue;
    }

    if (!meta || !loaded || !visible) {
      blockedCount += 1;
      items.push({
        kind: item.kind,
        id: item.id,
        title: null,
        currentRev: null,
        canRelease: false,
        reason: 'not_found',
        alreadyReleasedTo: [],
      });
      continue;
    }

    const snapshotRec = visible.rev !== loaded.rev ? snapshotByKeyRev.get(`${item.kind}:${item.id}:${visible.rev}`) : undefined;
    const title = visible.rev !== loaded.rev ? (snapshotRec ? extractTitle(item.kind, snapshotRec, '') : '') : loaded.title;

    const inOriginLane = ctx.actorLaneIds.includes(meta.originLaneId);
    const alreadyReleasedTo = targetLaneIds.filter((laneId) => {
      if (!inGateFromLane && !ctx.actorLaneIds.includes(laneId)) return false;
      return activeReleases(meta, laneId).some(
        (r) =>
          r.rev === visible.rev &&
          (inOriginLane || r.fromLaneId === gate.fromLaneId || ctx.actorLaneIds.includes(laneId)),
      );
    });

    const policyCtx: PolicyContext = {
      actorUserId: input.actorUserId,
      ...(actorLaneId ? { actorLaneId } : {}),
      project: ctx.project,
      process: ctx.process,
      state,
    };
    const decision = authorizeOp(
      {
        opId: 'preview',
        schemaVersion: PROTOCOL_VERSION,
        streamId: scopeId,
        type: 'release.create',
        entityId: 'preview',
        payload: {
          gateId: gate.id,
          toLaneIds: targetLaneIds,
          items: [{ kind: item.kind, id: item.id, rev: visible.rev }],
        },
      },
      policyCtx,
    );

    const numbering: Pick<ReleasePreviewItem, 'issueNumber' | 'tempLabel' | 'willBeNumbered'> =
      item.kind === 'issue'
        ? {
            issueNumber: loaded.issueNumber,
            tempLabel: loaded.issueNumber === null ? issueTempLabel(item.id) : null,
            willBeNumbered:
              decision.ok &&
              loaded.issueNumber === null &&
              ctx.process.numberingMode === 'on_first_crossing' &&
              targetLaneIds.some((laneId) => laneId !== loaded.originLaneId),
          }
        : {};

    if (decision.ok) {
      releasableCount += 1;
      items.push({
        kind: item.kind,
        id: item.id,
        title,
        ...numbering,
        currentRev: visible.rev,
        canRelease: true,
        alreadyReleasedTo,
      });
    } else {
      blockedCount += 1;
      const formatted = formatDeny(decision.reason);
      items.push({
        kind: item.kind,
        id: item.id,
        title,
        ...numbering,
        currentRev: visible.rev,
        canRelease: false,
        reason: formatted.error,
        ...(formatted.detail ? { detail: formatted.detail } : {}),
        alreadyReleasedTo,
      });
    }
  }

  return {
    ok: true,
    preview: {
      gate: {
        id: gate.id,
        name: gate.name,
        fromLaneId: gate.fromLaneId,
        toLaneIds: [...gate.toLaneIds],
        requiresCheck: gate.requiresCheck,
      },
      targetLanes: targetLaneIds.map((id) => ({ id, name: laneNameById.get(id) ?? id })),
      items,
      summary: { releasableCount, blockedCount },
    },
  };
}

export interface ReleaseBatchJobPayload {
  batchId: string;
  projectId: string;
  scopeId: string;
  gateId: string;
  actorUserId: string;
  targetLaneIds: string[];
  items: ReleaseItemInput[];
}

export interface ReleaseJobDeps {
  db: Kysely<Database>;
  logger?: Logger;
  notifications?: NotificationDispatchDeps;
  /** Told of each stream event a release appends, once it is committed. */
  broadcaster?: Broadcaster;
}

/** How old a batch that no job has must be before it is taken to be abandoned. */
export const STALE_RELEASE_BATCH_MS = 5 * 60_000;

/** The batches with a job queued or running in this process, and how many jobs each has. */
const liveBatches = new Map<string, number>();

const liveBatchKey = (projectId: string, actorUserId: string, batchId: string): string =>
  JSON.stringify([projectId, actorUserId, batchId]);

function holdBatch(key: string): void {
  liveBatches.set(key, (liveBatches.get(key) ?? 0) + 1);
}

function releaseBatchHold(key: string): void {
  const left = (liveBatches.get(key) ?? 0) - 1;
  if (left > 0) liveBatches.set(key, left);
  else liveBatches.delete(key);
}

/**
 * Makes `write`, which sets a batch to `queued`, and enqueues its job if it wrote a row. The batch
 * counts as live from before the write until that job ends, so it is never taken for abandoned while
 * it waits its turn.
 */
async function queueBatch<T>(
  jobRunner: JobRunner,
  payload: ReleaseBatchJobPayload,
  write: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const key = liveBatchKey(payload.projectId, payload.actorUserId, payload.batchId);
  holdBatch(key);
  let enqueued = false;
  try {
    const row = await write();
    if (row !== undefined) {
      await jobRunner.enqueue<ReleaseBatchJobPayload>(RELEASE_BATCH_JOB, payload);
      enqueued = true;
    }
    return row;
  } finally {
    if (!enqueued) releaseBatchHold(key);
  }
}

/**
 * Marks a batch `failed`, so it can be retried, when it says it is queued or running but no job here
 * has it and it is older than `staleAfterMs`: the process that had it stopped.
 */
async function failIfAbandoned<
  R extends { id: string; project_id: string; actor_user_id: string; status: ReleaseBatchStatus; created_at: Date },
>(db: Kysely<Database>, row: R, staleAfterMs: number) {
  if (row.status !== 'queued' && row.status !== 'running') return row;
  if (liveBatches.has(liveBatchKey(row.project_id, row.actor_user_id, row.id))) return row;
  if (Date.now() - row.created_at.getTime() < staleAfterMs) return row;
  const failed = await db
    .updateTable('release_batches')
    .set({ status: 'failed', completed_at: new Date() })
    .where('project_id', '=', row.project_id)
    .where('actor_user_id', '=', row.actor_user_id)
    .where('id', '=', row.id)
    .where('status', 'in', ['queued', 'running'])
    .returningAll()
    .executeTakeFirst();
  return failed ?? row;
}

function parseStoredResults(raw: unknown): ReleaseBatchItemResult[] {
  if (!Array.isArray(raw)) return [];
  return raw as ReleaseBatchItemResult[];
}

function toBatchView(row: {
  id: string;
  project_id: string;
  scope_id: string;
  gate_id: string | null;
  target_lane_ids: string[];
  status: ReleaseBatchStatus;
  results_json: unknown;
  created_at: Date;
  completed_at: Date | null;
}): ReleaseBatchView {
  return {
    batchId: row.id,
    projectId: row.project_id,
    scopeId: row.scope_id,
    gateId: row.gate_id,
    targetLaneIds: [...row.target_lane_ids],
    status: row.status,
    results: parseStoredResults(row.results_json),
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
  };
}

export async function startReleaseBatch(
  db: Kysely<Database>,
  jobRunner: JobRunner,
  input: {
    batchId: string;
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    gateId: string;
    targetLaneIds?: readonly string[];
    items: readonly ReleaseItemInput[];
    retryFailed?: boolean;
    staleAfterMs?: number;
  },
): Promise<{ ok: true; status: 200 | 202; batch: ReleaseBatchView } | WorkflowError> {
  if (!isValidBatchId(input.batchId)) {
    return { ok: false, status: 400, code: 'invalid_batch_id' };
  }
  if (input.items.length === 0 || input.items.length > MAX_WORKFLOW_ITEMS_PER_REQUEST) {
    return { ok: false, status: 400, code: 'invalid_request', detail: 'Provide between 1 and 500 items' };
  }

  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;

  const gateRes = resolveGateAndTargets(ctx.process, input.gateId, input.targetLaneIds);
  if (!gateRes.ok) return gateRes;
  const { gate, targetLaneIds } = gateRes;

  const scopeId = ctx.loaded.scope.id;
  const requestHash = normalizeReleaseRequestHash({
    scopeId,
    gateId: gate.id,
    targetLaneIds,
    items: input.items,
  });

  const payload: ReleaseBatchJobPayload = {
    batchId: input.batchId,
    projectId: input.projectId,
    scopeId,
    gateId: gate.id,
    actorUserId: input.actorUserId,
    targetLaneIds,
    items: [...input.items],
  };

  const inserted = await queueBatch(jobRunner, payload, () =>
    db
      .insertInto('release_batches')
      .values({
        id: input.batchId,
        project_id: input.projectId,
        scope_id: scopeId,
        gate_id: gate.id,
        actor_user_id: input.actorUserId,
        target_lane_ids: targetLaneIds,
        status: 'queued',
        request_hash: requestHash,
        results_json: sql`'[]'::jsonb`,
        completed_at: null,
      })
      .onConflict((oc) => oc.columns(['project_id', 'actor_user_id', 'id']).doNothing())
      .returningAll()
      .executeTakeFirst(),
  );

  if (inserted) {
    return { ok: true, status: 202, batch: toBatchView(inserted) };
  }

  const found = await db
    .selectFrom('release_batches')
    .selectAll()
    .where('project_id', '=', input.projectId)
    .where('actor_user_id', '=', input.actorUserId)
    .where('id', '=', input.batchId)
    .executeTakeFirst();

  if (!found) {
    return { ok: false, status: 409, code: 'batch_conflict' };
  }
  if (found.request_hash !== requestHash) {
    return { ok: false, status: 409, code: 'batch_conflict' };
  }
  const existing = await failIfAbandoned(db, found, input.staleAfterMs ?? STALE_RELEASE_BATCH_MS);
  const existingResults = parseStoredResults(existing.results_json);
  const hasFailures = existingResults.some((r) => !r.ok);

  if (existing.status === 'completed' && !(input.retryFailed === true && hasFailures)) {
    return { ok: true, status: 200, batch: toBatchView(existing) };
  }
  if (existing.status === 'queued' || existing.status === 'running') {
    return { ok: true, status: 202, batch: toBatchView(existing) };
  }

  // Safe retry of a failed or partially-failed batch: guard against concurrent retries.
  const updated = await queueBatch(jobRunner, payload, () =>
    db
      .updateTable('release_batches')
      .set({ status: 'queued', completed_at: null })
      .where('project_id', '=', input.projectId)
      .where('actor_user_id', '=', input.actorUserId)
      .where('id', '=', input.batchId)
      .where('status', 'in', ['failed', 'completed'])
      .returningAll()
      .executeTakeFirst(),
  );

  if (!updated) {
    const current = await db
      .selectFrom('release_batches')
      .selectAll()
      .where('project_id', '=', input.projectId)
      .where('actor_user_id', '=', input.actorUserId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!current) return { ok: false, status: 404, code: 'not_found' };
    return { ok: true, status: current.status === 'completed' ? 200 : 202, batch: toBatchView(current) };
  }

  return { ok: true, status: 202, batch: toBatchView(updated) };
}

/**
 * A batch, for the person who started it only. Its results name items and say why they were refused,
 * which another lane may not know, so not even a project admin reads someone else's.
 */
export async function getReleaseBatch(
  db: Kysely<Database>,
  input: { projectId: string; batchId: string; actorUserId: string; staleAfterMs?: number },
): Promise<{ ok: true; batch: ReleaseBatchView } | WorkflowError> {
  const caller = await callerOf(db, input.projectId, input.actorUserId);
  if (!caller) return { ok: false, status: 404, code: 'not_found' };

  const row = await db
    .selectFrom('release_batches')
    .selectAll()
    .where('project_id', '=', input.projectId)
    .where('actor_user_id', '=', caller.userId)
    .where('id', '=', input.batchId)
    .executeTakeFirst();
  if (!row) return { ok: false, status: 404, code: 'not_found' };
  return { ok: true, batch: toBatchView(await failIfAbandoned(db, row, input.staleAfterMs ?? STALE_RELEASE_BATCH_MS)) };
}

export async function lockItemRow(trx: Transaction<Database>, kind: ItemKind, id: string): Promise<void> {
  if (kind === 'issue') {
    await trx.selectFrom('issues').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
  } else if (kind === 'markup') {
    await trx.selectFrom('markups').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
  } else if (kind === 'response') {
    await trx.selectFrom('responses').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
  } else if (kind === 'placement') {
    await trx.selectFrom('placements').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
  }
}

class MissingVersionSnapshotError extends Error {
  readonly itemKind: ItemKind;
  readonly itemId: string;
  readonly versionRev: number;

  constructor(itemKind: ItemKind, itemId: string, versionRev: number) {
    super(`Snapshot for ${itemKind} ${itemId} revision ${versionRev} is missing`);
    this.itemKind = itemKind;
    this.itemId = itemId;
    this.versionRev = versionRev;
  }
}

async function ensureStreamAndAppendReleaseEvent(
  trx: Transaction<Database>,
  input: {
    streamId: string;
    streamKind: 'document' | 'project';
    projectId: string;
    actorUserId: string;
    releaseId: string;
    itemKind: ItemKind;
    itemId: string;
    versionRev: number;
    originLaneId: string;
    gateId: string;
    targetLaneIds: readonly string[];
    now: Date;
  },
): Promise<StreamEvent> {
  await trx
    .insertInto('streams')
    .values({
      id: input.streamId,
      kind: input.streamKind,
      seq: '0',
      project_id: input.projectId,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

  const updated = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: input.now })
    .where('id', '=', input.streamId)
    .returning('seq')
    .executeTakeFirstOrThrow();

  const opId = randomUUID();
  const releaseOp: OperationOf<'release.create'> = {
    opId,
    schemaVersion: PROTOCOL_VERSION,
    streamId: input.streamId,
    type: 'release.create',
    entityId: input.releaseId,
    payload: {
      gateId: input.gateId,
      toLaneIds: [...input.targetLaneIds],
      items: [{ kind: input.itemKind, id: input.itemId, rev: input.versionRev }],
    },
  };

  await trx
    .insertInto('events')
    .values({
      stream_id: input.streamId,
      seq: updated.seq,
      op_id: opId,
      actor_id: input.actorUserId,
      op_type: 'release.create',
      entity_id: releaseOp.entityId,
      payload_json: sql`${JSON.stringify(releaseOp)}::jsonb`,
      received_at: input.now,
      client_time: null,
      item_kind: input.itemKind,
      version_rev: input.versionRev,
      lane_id: input.originLaneId,
    })
    .execute();
  return streamEventOf(releaseOp, Number(updated.seq), input.actorUserId, input.now);
}

const streamEventOf = (op: AnyOperation, seq: number, actorId: string, now: Date): StreamEvent => ({
  streamId: op.streamId,
  seq,
  opId: op.opId,
  actorId,
  opType: op.type,
  entityId: op.entityId,
  op,
  receivedAt: now.toISOString(),
});

async function lockReleaseStreams(
  trx: Transaction<Database>,
  projectId: string,
  entry: WorkflowItemRef,
): Promise<void> {
  const streams = new Map<string, 'document' | 'project'>();
  if (entry.kind !== 'markup') {
    streams.set(projectId, 'project');
  }
  if (entry.kind === 'markup') {
    const row = await trx.selectFrom('markups').select('stream_id').where('id', '=', entry.id).executeTakeFirst();
    if (row) streams.set(row.stream_id, 'document');
  } else if (entry.kind === 'issue') {
    const rows = await trx
      .selectFrom('issue_links')
      .innerJoin('markups', 'markups.id', 'issue_links.markup_id')
      .select('markups.stream_id')
      .where('issue_links.issue_id', '=', entry.id)
      .distinct()
      .execute();
    for (const row of rows) streams.set(row.stream_id, 'document');
  }

  const sorted = [...streams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length === 0) return;

  for (const [id, kind] of sorted) {
    await trx
      .insertInto('streams')
      .values({ id, kind, seq: '0', project_id: projectId })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }
  await trx
    .selectFrom('streams')
    .select('id')
    .where(
      'id',
      'in',
      sorted.map(([id]) => id),
    )
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
}

/**
 * Gives an issue the next project number, inside the caller's transaction. The project's stream row
 * is locked first (before any item row, matching `pipeline.ts`), so two releases or concurrent writes
 * never deadlock or take the same number; the next number is one past the highest ever given, and
 * issues are only ever marked deleted, so a number is never reused. Like `reduceIssue` in `@nb/ops`
 * and `packages/policy`, numbering advances the issue's revision by 1 (carrying over any approval
 * of the previous revision), updates `record_json` with the new number/rev/versions/modifiedAt, and
 * appends an `issue.number` event to the project stream so history and live sync stay 100% in sync.
 */
async function assignIssueNumber(
  trx: Transaction<Database>,
  input: {
    projectId: string;
    scopeId: string;
    issueId: string;
    actorUserId: string;
    ownerUserId: string;
    ownerPartyId: string | null;
    currentRev: number;
    record: Record<string, unknown>;
    originLaneId: string;
    now: Date;
  },
): Promise<{ number: number; rev: number; record: Record<string, unknown>; event: StreamEvent }> {
  await trx
    .insertInto('streams')
    .values({ id: input.projectId, kind: 'project', seq: '0', project_id: input.projectId })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const updated = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: input.now })
    .where('id', '=', input.projectId)
    .returning('seq')
    .executeTakeFirstOrThrow();

  const last = await trx
    .selectFrom('issues')
    .select(sql<number | null>`max(number)`.as('last'))
    .where('project_id', '=', input.projectId)
    .executeTakeFirst();
  const number = Number(last?.last ?? 0) + 1;

  const opId = randomUUID();
  const nextRev = input.currentRev + 1;
  const nowMs = input.now.getTime();
  const existingVersions = isRecord(input.record.versions) ? input.record.versions : {};
  const existingNumberVer = isRecord(existingVersions.number) && typeof existingVersions.number.v === 'number'
    ? existingVersions.number.v
    : 0;
  const nextRecord: Record<string, unknown> = {
    ...input.record,
    number,
    rev: nextRev,
    modifiedAt: nowMs,
    versions: {
      ...existingVersions,
      number: { v: existingNumberVer + 1, op: opId },
    },
  };

  await trx
    .updateTable('issues')
    .set({
      number,
      rev: nextRev,
      approved_rev: sql`CASE WHEN approved_rev = ${input.currentRev} THEN ${nextRev} ELSE approved_rev END`,
      record_json: sql`${JSON.stringify(nextRecord)}::jsonb`,
      updated_at: input.now,
    })
    .where('id', '=', input.issueId)
    .where('number', 'is', null)
    .executeTakeFirstOrThrow();

  await trx
    .insertInto('item_versions')
    .values({
      item_kind: 'issue',
      item_id: input.issueId,
      version_rev: nextRev,
      project_id: input.projectId,
      scope_id: input.scopeId,
      origin_lane_id: input.originLaneId,
      edited_in_lane_id: null,
      author_user_id: input.ownerUserId,
      author_party_id: input.ownerPartyId,
      record_json: sql`${JSON.stringify(nextRecord)}::jsonb`,
      op_id: opId,
      client_time: null,
      received_at: input.now,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();

  await sql`
    INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
    SELECT item_kind, item_id, ${nextRev}::int, subject_kind, subject_id
    FROM item_draft_access
    WHERE item_kind = 'issue' AND item_id = ${input.issueId} AND version_rev = ${input.currentRev}
    ON CONFLICT DO NOTHING`.execute(trx);
  await sql`
    INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id)
    SELECT item_kind, item_id, ${nextRev}::int, lane_id, kind, owner_party_id
    FROM item_access
    WHERE item_kind = 'issue' AND item_id = ${input.issueId} AND version_rev = ${input.currentRev} AND kind = 'internal'
    ON CONFLICT DO NOTHING`.execute(trx);
  await trx
    .insertInto('item_draft_access')
    .values({
      item_kind: 'issue',
      item_id: input.issueId,
      version_rev: nextRev,
      subject_kind: 'user',
      subject_id: input.ownerUserId,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();

  const numberOp: OperationOf<'issue.number'> = {
    opId,
    schemaVersion: PROTOCOL_VERSION,
    streamId: input.projectId,
    type: 'issue.number',
    entityId: input.issueId,
    payload: { number },
  };

  await trx
    .insertInto('events')
    .values({
      stream_id: input.projectId,
      seq: updated.seq,
      op_id: opId,
      actor_id: input.actorUserId,
      op_type: 'issue.number',
      entity_id: input.issueId,
      payload_json: sql`${JSON.stringify(numberOp)}::jsonb`,
      received_at: input.now,
      client_time: null,
      item_kind: 'issue',
      version_rev: nextRev,
      lane_id: input.originLaneId,
    })
    .execute();

  return { number, rev: nextRev, record: nextRecord, event: streamEventOf(numberOp, Number(updated.seq), input.actorUserId, input.now) };
}

/**
 * What this batch has already released of an item, when that reached every lane it asks for at the
 * revision the request names (or the one numbering made of it). Null otherwise.
 */
async function releasedByBatch(
  trx: Transaction<Database>,
  payload: ReleaseBatchJobPayload,
  entry: ReleaseItemInput,
): Promise<{ rev: number; releaseIds: string[] } | null> {
  const rows = await trx
    .selectFrom('releases')
    .select(['id', 'to_lane_id', 'version_rev'])
    .where('project_id', '=', payload.projectId)
    .where('batch_id', '=', payload.batchId)
    .where('released_by', '=', payload.actorUserId)
    .where('item_kind', '=', entry.kind)
    .where('item_id', '=', entry.id)
    .execute();
  if (rows.length === 0) return null;
  const rev = Math.max(...rows.map((r) => r.version_rev));
  const numbered = entry.kind === 'issue' && rev === (entry.expectedRev ?? rev) + 1;
  if (entry.expectedRev !== undefined && rev !== entry.expectedRev && !numbered) return null;
  const atRev = rows.filter((r) => r.version_rev === rev);
  if (!payload.targetLaneIds.every((laneId) => atRev.some((r) => r.to_lane_id === laneId))) return null;
  return { rev, releaseIds: atRev.map((r) => r.id) };
}

/**
 * Background job that executes a release batch item-by-item in deterministic ID order.
 * Each item runs in its own atomic transaction so one blocked/conflicted item never blocks others.
 */
export async function runReleaseBatchJob(deps: ReleaseJobDeps, payload: ReleaseBatchJobPayload): Promise<void> {
  const key = liveBatchKey(payload.projectId, payload.actorUserId, payload.batchId);
  // The hold was taken when the job was enqueued; one is taken here for a job run directly.
  if (!liveBatches.has(key)) holdBatch(key);
  try {
    await executeReleaseBatch(deps, payload);
  } finally {
    releaseBatchHold(key);
  }
}

async function executeReleaseBatch(deps: ReleaseJobDeps, payload: ReleaseBatchJobPayload): Promise<void> {
  const { db, logger } = deps;

  const batchRow = await db
    .updateTable('release_batches')
    .set({ status: 'running' })
    .where('project_id', '=', payload.projectId)
    .where('actor_user_id', '=', payload.actorUserId)
    .where('id', '=', payload.batchId)
    .where('status', '=', 'queued')
    .returningAll()
    .executeTakeFirst();

  if (!batchRow) return;

  const resultByKey = new Map<string, ReleaseBatchItemResult>();
  for (const r of parseStoredResults(batchRow.results_json)) {
    if (r.ok) resultByKey.set(itemKey(r.kind, r.id), r);
  }

  try {
    // Process in one fixed order, the same for every batch, so batches never wait on each other in
    // a circle. Issues go first, oldest first, because an issue unnumbered until now takes the next
    // number as it is released: numbers inside one bulk release follow creation time, whatever
    // order the request listed the issues in. Everything else follows by kind and id.
    const issueIds = payload.items.filter((item) => item.kind === 'issue').map((item) => item.id);
    const creationRank = new Map<string, number>();
    if (issueIds.length > 0) {
      const created = await db
        .selectFrom('issues')
        .select('id')
        .where('project_id', '=', payload.projectId)
        .where('id', 'in', issueIds)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      created.forEach((row, rank) => creationRank.set(row.id, rank));
    }
    const orderedItems = [...payload.items].sort((a, b) => {
      const ra = a.kind === 'issue' ? creationRank.get(a.id) : undefined;
      const rb = b.kind === 'issue' ? creationRank.get(b.id) : undefined;
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      const ka = `${a.kind}:${a.id}`;
      const kb = `${b.kind}:${b.id}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    for (const entry of orderedItems) {
      const k = itemKey(entry.kind, entry.id);
      if (resultByKey.has(k)) continue;

      let itemResult: ReleaseBatchItemResult;
      let pendingReleaseNotice: {
        targetLaneIds: string[];
        issueNumber: number | null;
        releasedTitle: string;
      } | null = null;
      const appended: StreamEvent[] = [];
      try {
        // A deadlock or serialization failure wrote nothing, so the item is simply tried again.
        itemResult = await retryTransient(() => db.transaction().execute(async (trx): Promise<ReleaseBatchItemResult> => {
          pendingReleaseNotice = null;
          appended.length = 0;
          const now = new Date();
          // Lock streams in ascending id order before any item row, matching `pipeline.ts`, so
          // concurrent ops and releases cannot deadlock on (streams, issues/markups).
          await lockReleaseStreams(trx, payload.projectId, entry);
          await lockItemRow(trx, entry.kind, entry.id);

          const resolved = await resolveScopeContext(trx, payload.projectId, payload.actorUserId, payload.scopeId);
          if (!resolved.ok) {
            return { kind: entry.kind, id: entry.id, ok: false, error: resolved.code };
          }
          const { ctx } = resolved;
          const gate = ctx.process.gates.find((g) => g.id === payload.gateId);
          if (!gate) {
            return { kind: entry.kind, id: entry.id, ok: false, error: 'not_found' };
          }

          const { state, loadedItems } = await buildPolicyStateForItems(trx, ctx, [entry]);
          const meta = metaOf(state, entry.kind, entry.id);
          const loaded = loadedItems.get(k);
          const member = findActiveMember(ctx.project, payload.actorUserId);
          const visible = member && meta ? visibleVersionForMember(member, meta, ctx.project, ctx.process) : null;

          if (!meta || !loaded || !visible) {
            // A checker may have deleted it since it was approved: told to those who may see it, as deleted.
            const [gone] = meta ? [] : await listCheckerDeletedItems(trx, ctx, payload.actorUserId, [entry]);
            if (gone) {
              return {
                kind: entry.kind,
                id: entry.id,
                ok: false,
                error: 'deleted',
                detail: 'A checker deleted this item before release',
              };
            }
            return { kind: entry.kind, id: entry.id, ok: false, error: 'not_found' };
          }

          // A job that stopped before storing its results may have released this already, and
          // numbering moved its revision on: report what that job did, not a revision mismatch.
          const done = await releasedByBatch(trx, payload, entry);
          if (done) {
            return {
              kind: entry.kind,
              id: entry.id,
              ok: true,
              rev: done.rev,
              ...(entry.kind === 'issue'
                ? { number: loaded.issueNumber, tempLabel: loaded.issueNumber === null ? issueTempLabel(entry.id) : null }
                : {}),
              releaseIds: done.releaseIds,
            };
          }

          if (entry.expectedRev !== undefined && visible.rev !== entry.expectedRev) {
            return {
              kind: entry.kind,
              id: entry.id,
              ok: false,
              error: 'rev_mismatch',
              rev: visible.rev,
              detail: `Expected revision ${entry.expectedRev} but current revision is ${visible.rev}`,
            };
          }

          const actorLaneId = ctx.actorLaneIds.includes(gate.fromLaneId) ? gate.fromLaneId : ctx.actorLaneIds[0]!;
          const policyCtx: PolicyContext = {
            actorUserId: payload.actorUserId,
            actorLaneId,
            project: ctx.project,
            process: ctx.process,
            state,
          };

          const primaryRef: ItemRef = { kind: entry.kind, id: entry.id, rev: visible.rev };
          const decision = authorizeOp(
            {
              opId: randomUUID(),
              schemaVersion: PROTOCOL_VERSION,
              streamId: payload.scopeId,
              type: 'release.create',
              entityId: payload.batchId,
              payload: {
                gateId: gate.id,
                toLaneIds: payload.targetLaneIds,
                items: [primaryRef],
              },
            },
            policyCtx,
          );

          if (!decision.ok) {
            return { kind: entry.kind, id: entry.id, ok: false, ...formatDeny(decision.reason) };
          }

          const bundle = releaseBundle([primaryRef], policyCtx);
          const allRefs: ItemRef[] = [primaryRef, ...bundle];
          const releaseIds: string[] = [];

          let numberedNow: number | null = null;
          let releasedPrimaryRev = visible.rev;

          for (const ref of allRefs) {
            const refLoaded = loadedItems.get(itemKey(ref.kind, ref.id));
            if (!refLoaded) continue;

            let effectiveRev = ref.rev;

            // First crossing of a wall: an issue still without a number takes the next one, bumping
            // its revision by 1 (matching `reduceIssue` and `@nb/policy`), so the version stored
            // below, the emitted `issue.number` event, and every reader stay in step. Releases to
            // the issue's own lane cross nothing, and an issue with a number keeps it.
            const crossesWall = payload.targetLaneIds.some((laneId) => laneId !== refLoaded.originLaneId);
            if (
              ref.kind === 'issue' &&
              refLoaded.issueNumber === null &&
              crossesWall &&
              ctx.process.numberingMode === 'on_first_crossing'
            ) {
              const prevRev = refLoaded.rev;
              const assigned = await assignIssueNumber(trx, {
                projectId: payload.projectId,
                scopeId: payload.scopeId,
                issueId: ref.id,
                actorUserId: payload.actorUserId,
                ownerUserId: refLoaded.ownerUserId,
                ownerPartyId: refLoaded.ownerPartyId,
                currentRev: prevRev,
                record: refLoaded.record,
                originLaneId: refLoaded.originLaneId,
                now,
              });
              refLoaded.issueNumber = assigned.number;
              refLoaded.rev = assigned.rev;
              refLoaded.record = assigned.record;
              appended.push(assigned.event);
              if (ref.rev === prevRev) {
                effectiveRev = assigned.rev;
              }
              if (ref.id === entry.id) {
                numberedNow = assigned.number;
                releasedPrimaryRev = effectiveRev;
              }
            }

            // Only create an item_versions snapshot from the live record when releasing the live rev.
            // When forwarding an older rev, verify the immutable snapshot already exists so newer drafts
            // can never overwrite an older revision snapshot.
            let releasedVersionRecord: Record<string, unknown> = refLoaded.record;
            if (effectiveRev === refLoaded.rev) {
              await trx
                .insertInto('item_versions')
                .values({
                  item_kind: ref.kind,
                  item_id: ref.id,
                  version_rev: effectiveRev,
                  project_id: payload.projectId,
                  scope_id: payload.scopeId,
                  origin_lane_id: refLoaded.originLaneId,
                  edited_in_lane_id: null,
                  author_user_id: refLoaded.ownerUserId,
                  author_party_id: refLoaded.ownerPartyId,
                  record_json: sql`${JSON.stringify(refLoaded.record)}::jsonb`,
                  op_id: payload.batchId,
                  client_time: null,
                  received_at: now,
                })
                .onConflict((oc) => oc.doNothing())
                .execute();
            } else {
              const existingSnapshot = await trx
                .selectFrom('item_versions')
                .select(['version_rev', 'record_json'])
                .where('item_kind', '=', ref.kind)
                .where('item_id', '=', ref.id)
                .where('version_rev', '=', effectiveRev)
                .executeTakeFirst();
              if (!existingSnapshot) {
                throw new MissingVersionSnapshotError(ref.kind, ref.id, effectiveRev);
              }
              releasedVersionRecord = isRecord(existingSnapshot.record_json) ? existingSnapshot.record_json : {};
            }

            // Ensure origin lane sees its own released version too (matching computeItemAudiences).
            await trx
              .insertInto('item_access')
              .values({
                item_kind: ref.kind,
                item_id: ref.id,
                version_rev: effectiveRev,
                lane_id: refLoaded.originLaneId,
                kind: 'released',
                owner_party_id: refLoaded.ownerPartyId,
              })
              .onConflict((oc) => oc.doNothing())
              .execute();

            const newTargetLaneIds: string[] = [];
            let firstNewReleaseId: string | undefined;

            for (const toLaneId of payload.targetLaneIds) {
              // Avoid duplicating a release row if this exact batch already released this rev to this lane.
              const dup = await trx
                .selectFrom('releases')
                .select('id')
                .where('project_id', '=', payload.projectId)
                .where('batch_id', '=', payload.batchId)
                .where('released_by', '=', payload.actorUserId)
                .where('item_kind', '=', ref.kind)
                .where('item_id', '=', ref.id)
                .where('version_rev', '=', effectiveRev)
                .where('to_lane_id', '=', toLaneId)
                .executeTakeFirst();

              if (dup) {
                if (ref.kind === entry.kind && ref.id === entry.id) releaseIds.push(dup.id);
              } else {
                const relId = randomUUID();
                await trx
                  .insertInto('releases')
                  .values({
                    id: relId,
                    project_id: payload.projectId,
                    scope_id: payload.scopeId,
                    batch_id: payload.batchId,
                    gate_id: gate.id,
                    from_lane_id: actorLaneId,
                    to_lane_id: toLaneId,
                    item_kind: ref.kind,
                    item_id: ref.id,
                    version_rev: effectiveRev,
                    released_by: payload.actorUserId,
                    released_at: now,
                  })
                  .execute();
                newTargetLaneIds.push(toLaneId);
                firstNewReleaseId ??= relId;
                if (ref.kind === entry.kind && ref.id === entry.id) releaseIds.push(relId);
              }

              await trx
                .insertInto('item_access')
                .values({
                  item_kind: ref.kind,
                  item_id: ref.id,
                  version_rev: effectiveRev,
                  lane_id: toLaneId,
                  kind: 'released',
                  owner_party_id: refLoaded.ownerPartyId,
                })
                .onConflict((oc) => oc.doNothing())
                .execute();
            }

            // Propagate issue status to newly released target lanes: seed on initial issue release,
            // update on statusEvent release (using newTargetLaneIds so retries remain idempotent).
            if (ref.kind === 'issue') {
              const senderState = await trx
                .selectFrom('issue_lane_state')
                .select('status')
                .where('issue_id', '=', ref.id)
                .where('lane_id', '=', actorLaneId)
                .executeTakeFirst();
              const seedStatus =
                senderState?.status ?? ctx.project.statuses.find((s) => s.category === 'open')?.id ?? 'open';
              for (const toLaneId of newTargetLaneIds) {
                await trx
                  .insertInto('issue_lane_state')
                  .values({
                    issue_id: ref.id,
                    lane_id: toLaneId,
                    status: seedStatus,
                    status_event_id: null,
                    version: 1,
                    updated_at: now,
                  })
                  .onConflict((oc) => oc.columns(['issue_id', 'lane_id']).doNothing())
                  .execute();
              }
            } else if (ref.kind === 'statusEvent') {
              const se = state.ops.statusEvents[ref.id];
              if (se) {
                for (const toLaneId of newTargetLaneIds) {
                  await trx
                    .insertInto('issue_lane_state')
                    .values({
                      issue_id: se.issueId,
                      lane_id: toLaneId,
                      status: se.to,
                      status_event_id: se.id,
                      version: 1,
                      updated_at: now,
                    })
                    .onConflict((oc) =>
                      oc.columns(['issue_id', 'lane_id']).doUpdateSet({
                        status: se.to,
                        status_event_id: se.id,
                        version: sql<number>`issue_lane_state.version + 1`,
                        updated_at: now,
                      }),
                    )
                    .execute();
                }
              }
            }

            if (refLoaded.originLaneId === actorLaneId && effectiveRev === refLoaded.rev) {
              await updateItemCheckingColumns(trx, ref.kind, ref.id, { checking_state: 'released' }, now);
            }

            if (newTargetLaneIds.length > 0 && firstNewReleaseId) {
              if (ref.kind === entry.kind && ref.id === entry.id) {
                pendingReleaseNotice = {
                  targetLaneIds: [...newTargetLaneIds],
                  issueNumber: entry.kind === 'issue' ? (numberedNow ?? refLoaded.issueNumber) : null,
                  releasedTitle: extractTitle(entry.kind, releasedVersionRecord, ''),
                };
              }
              const streamKind: 'document' | 'project' =
                ref.kind === 'markup' || ref.kind === 'placement' ? 'document' : 'project';
              const releaseEvent = await ensureStreamAndAppendReleaseEvent(trx, {
                streamId: refLoaded.streamId,
                streamKind,
                projectId: payload.projectId,
                actorUserId: payload.actorUserId,
                releaseId: firstNewReleaseId,
                itemKind: ref.kind,
                itemId: ref.id,
                versionRev: effectiveRev,
                originLaneId: refLoaded.originLaneId,
                gateId: gate.id,
                targetLaneIds: newTargetLaneIds,
                now,
              });
              appended.push(releaseEvent);
            }
          }

          const issueNumber = entry.kind === 'issue' ? (numberedNow ?? loaded.issueNumber) : undefined;
          return {
            kind: entry.kind,
            id: entry.id,
            ok: true,
            rev: releasedPrimaryRev,
            ...(entry.kind === 'issue'
              ? { number: issueNumber ?? null, tempLabel: issueNumber == null ? issueTempLabel(entry.id) : null }
              : {}),
            releaseIds,
          };
        }));
        for (const event of appended) deps.broadcaster?.publish(event);
      } catch (itemErr) {
        if (itemErr instanceof MissingVersionSnapshotError) {
          itemResult = {
            kind: entry.kind,
            id: entry.id,
            ok: false,
            error: 'invalid_state',
            detail: itemErr.message,
          };
        } else {
          throw itemErr;
        }
      }

      resultByKey.set(k, itemResult);

      if (itemResult.ok && pendingReleaseNotice) {
        const notice = pendingReleaseNotice as {
          targetLaneIds: string[];
          issueNumber: number | null;
          releasedTitle: string;
        };
        const label = workflowItemLabel(entry.kind, notice.issueNumber);
        const title = `${label} released`;
        const body = notice.releasedTitle ? `${label}: ${notice.releasedTitle}` : `${label} was released to your side.`;
        for (const toLaneId of notice.targetLaneIds) {
          try {
            const recipients = await loadActiveLaneRecipients(db, payload.projectId, toLaneId, payload.actorUserId);
            await recordAndDispatchNotifications(
              db,
              recipients,
              {
                projectId: payload.projectId,
                scopeId: payload.scopeId,
                laneId: toLaneId,
                kind: 'item_released',
                itemKind: entry.kind,
                itemId: entry.id,
                title,
                body,
              },
              deps.notifications,
            );
          } catch (notifyErr) {
            logger?.warn({ err: notifyErr, itemId: entry.id, toLaneId }, 'Failed to dispatch release notifications');
          }
        }
      }
    }

    // Preserve request item order in stored results.
    const finalResults: ReleaseBatchItemResult[] = payload.items.map(
      (item) => resultByKey.get(itemKey(item.kind, item.id)) ?? { kind: item.kind, id: item.id, ok: false, error: 'not_found' },
    );

    await db
      .updateTable('release_batches')
      .set({
        status: 'completed',
        results_json: sql`${JSON.stringify(finalResults)}::jsonb`,
        completed_at: new Date(),
      })
      .where('project_id', '=', payload.projectId)
      .where('actor_user_id', '=', payload.actorUserId)
      .where('id', '=', payload.batchId)
      .execute();
  } catch (err) {
    logger?.error({ err, batchId: payload.batchId, projectId: payload.projectId }, 'Release batch job failed');
    const partialResults: ReleaseBatchItemResult[] = payload.items.flatMap((item) => {
      const res = resultByKey.get(itemKey(item.kind, item.id));
      return res ? [res] : [];
    });
    await db
      .updateTable('release_batches')
      .set({
        status: 'failed',
        results_json: sql`${JSON.stringify(partialResults)}::jsonb`,
        completed_at: new Date(),
      })
      .where('project_id', '=', payload.projectId)
      .where('actor_user_id', '=', payload.actorUserId)
      .where('id', '=', payload.batchId)
      .execute();
  }
}

export function registerReleaseJobs(runner: JobRunner, deps: ReleaseJobDeps): void {
  runner.register<ReleaseBatchJobPayload>(RELEASE_BATCH_JOB, (payload) => runReleaseBatchJob(deps, payload));
}

// ---------------------------------------------------------------------------------------------
// Items a checker deleted before release
// ---------------------------------------------------------------------------------------------

type CheckableKind = Exclude<WorkflowItemKind, 'statusEvent'>;

export interface CheckerDeletedItem {
  kind: CheckableKind;
  id: string;
  title: string;
  issueNumber: number | null;
  rev: number;
  originLaneId: string;
  checkingState: CheckingState;
  summary: CheckerSummary;
}

/**
 * The items a checker soft-deleted before release that `actorUserId` may be told about: the author,
 * or a member of the originating lane who could see the draft. An item someone deleted by any other
 * means is not one of these, and a lane an item was released to never gets any (a deleted item is
 * never released, so no lane but its own ever saw it). Pass `only` to look at named items.
 */
export async function listCheckerDeletedItems(
  db: Db,
  ctx: ScopeContext,
  actorUserId: string,
  only?: readonly { kind: ItemKind; id: string }[],
): Promise<CheckerDeletedItem[]> {
  const isCheckable = (kind: ItemKind): kind is CheckableKind => kind === 'issue' || kind === 'markup' || kind === 'response';
  const member = findActiveMember(ctx.project, actorUserId);
  if (!member) return [];
  const projectId = ctx.loaded.projectId;
  const scopeId = ctx.loaded.scope.id;

  let refs: { kind: CheckableKind; id: string }[];
  if (only) {
    refs = only.flatMap((r) => (isCheckable(r.kind) ? [{ kind: r.kind, id: r.id }] : []));
  } else {
    // Start from the checker's own delete events, so the many items authors deleted themselves are
    // never loaded: only the entities a checker deleted in this project are looked at.
    const deleteEvents = await db
      .selectFrom('events')
      .select('entity_id')
      .distinct()
      .where('op_type', '=', CHECK_DELETE_EVENT)
      .where((eb) =>
        eb.or([
          eb('stream_id', '=', projectId),
          eb('stream_id', 'in', eb.selectFrom('streams').select('id').where('project_id', '=', projectId)),
        ]),
      )
      .execute();
    const deletedIds = deleteEvents.map((e) => e.entity_id);
    if (deletedIds.length === 0) return [];
    const [issueRows, markupRows, responseRows] = await Promise.all([
      db.selectFrom('issues').select('id').where('id', 'in', deletedIds).where('project_id', '=', projectId).where('scope_id', '=', scopeId).where('deleted', '=', true).execute(),
      db.selectFrom('markups').select('id').where('id', 'in', deletedIds).where('scope_id', '=', scopeId).where('deleted', '=', true).execute(),
      db.selectFrom('responses').select('id').where('id', 'in', deletedIds).where('project_id', '=', projectId).where('scope_id', '=', scopeId).where('deleted', '=', true).execute(),
    ]);
    refs = [
      ...issueRows.map((r) => ({ kind: 'issue' as const, id: r.id })),
      ...markupRows.map((r) => ({ kind: 'markup' as const, id: r.id })),
      ...responseRows.map((r) => ({ kind: 'response' as const, id: r.id })),
    ];
  }
  if (refs.length === 0) return [];

  const { state, loadedItems } = await buildPolicyStateForItems(db, ctx, refs, { includeDeleted: true });
  const candidates = refs.flatMap((ref) => {
    const loaded = loadedItems.get(itemKey(ref.kind, ref.id));
    const meta = metaOf(state, ref.kind, ref.id);
    if (!loaded || !meta || !loaded.deleted) return [];
    if (!ctx.actorLaneIds.includes(meta.originLaneId) && loaded.ownerUserId !== actorUserId) return [];
    if (!visibleVersionForMember(member, meta, ctx.project, ctx.process)) return [];
    return [{ ref, loaded }];
  });
  if (candidates.length === 0) return [];

  const events = await loadCheckerEvents(db, {
    streamIds: [...new Set(candidates.map((c) => c.loaded.streamId))],
    itemIds: candidates.map((c) => c.ref.id),
  });
  const out: CheckerDeletedItem[] = [];
  for (const { ref, loaded } of candidates) {
    const summary = summarizeCheckerHistory(events.get(itemKey(ref.kind, ref.id)));
    if (summary.deletedAt === null) continue;
    out.push({
      kind: ref.kind,
      id: ref.id,
      title: loaded.title,
      issueNumber: loaded.issueNumber,
      rev: loaded.rev,
      originLaneId: loaded.originLaneId,
      checkingState: loaded.checkingState,
      summary,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Workflow overview: visible items + checking state + available actions
// ---------------------------------------------------------------------------------------------

export async function listWorkflowItems(
  db: Kysely<Database>,
  input: { projectId: string; scopeId?: string; actorUserId: string },
): Promise<{ ok: true; overview: WorkflowOverview } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;
  const scopeId = ctx.loaded.scope.id;
  const member = findActiveMember(ctx.project, input.actorUserId);
  if (!member) return { ok: false, status: 404, code: 'not_found' };

  const [issueIds, markupIds, responseIds] = await Promise.all([
    db
      .selectFrom('issues')
      .select('id')
      .where('project_id', '=', input.projectId)
      .where('scope_id', '=', scopeId)
      .where('deleted', '=', false)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    db
      .selectFrom('markups')
      .select('id')
      .where('scope_id', '=', scopeId)
      .where('deleted', '=', false)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    db
      .selectFrom('responses')
      .select('id')
      .where('project_id', '=', input.projectId)
      .where('scope_id', '=', scopeId)
      .where('deleted', '=', false)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  const refs: WorkflowItemRef[] = [
    ...issueIds.map((r) => ({ kind: 'issue' as const, id: r.id })),
    ...markupIds.map((r) => ({ kind: 'markup' as const, id: r.id })),
    ...responseIds.map((r) => ({ kind: 'response' as const, id: r.id })),
  ];

  const { state, loadedItems } = await buildPolicyStateForItems(db, ctx, refs);

  // Load any older released snapshots from item_versions so receiving lanes see exact released wording.
  const olderVersionQueries: { kind: WorkflowItemKind; id: string; rev: number }[] = [];
  const visibleMap = new Map<string, { rev: number; viaLaneId: string; visibility: 'draft' | 'internal' | 'released' }>();

  for (const ref of refs) {
    const key = itemKey(ref.kind, ref.id);
    const meta = metaOf(state, ref.kind, ref.id);
    const loaded = loadedItems.get(key);
    if (!meta || !loaded) continue;
    const vis = visibleVersionForMember(member, meta, ctx.project, ctx.process);
    if (!vis) continue;
    visibleMap.set(key, vis);
    if (vis.rev !== loaded.rev) {
      olderVersionQueries.push({ kind: ref.kind, id: ref.id, rev: vis.rev });
    }
  }

  const snapshotByKeyRev = new Map<string, Record<string, unknown>>();
  if (olderVersionQueries.length > 0) {
    const ids = [...new Set(olderVersionQueries.map((q) => q.id))];
    const rows = await db
      .selectFrom('item_versions')
      .select(['item_kind', 'item_id', 'version_rev', 'record_json'])
      .where('project_id', '=', input.projectId)
      .where('scope_id', '=', scopeId)
      .where('item_id', 'in', ids)
      .execute();
    for (const row of rows) {
      if (isRecord(row.record_json)) {
        snapshotByKeyRev.set(`${row.item_kind}:${row.item_id}:${row.version_rev}`, row.record_json);
      }
    }
  }

  const outgoingGates = ctx.process.gates.filter((g) => ctx.actorLaneIds.includes(g.fromLaneId));
  const items: WorkflowItemSummary[] = [];

  // Load per-lane status and shared-state inputs strictly for visible issues and caller's lane(s).
  const visibleIssueIds = refs
    .filter((ref) => ref.kind === 'issue' && visibleMap.has(itemKey(ref.kind, ref.id)))
    .map((ref) => ref.id);
  const callerLaneStatusByIssue = new Map<string, string>();
  const visibleStatusEventsByIssue = new Map<string, StatusEvent[]>();
  const statusReleaseRows: IssueStatusReleaseRow[] = [];
  const isSingleLaneScope = ctx.process.lanes.length <= 1;
  const defaultOpenStatus = ctx.project.statuses.find((s) => s.category === 'open')?.id ?? null;

  if (visibleIssueIds.length > 0 && ctx.actorLaneIds.length > 0) {
    const [laneStateRows, rawStatusEventRows, rawReleaseRows] = await Promise.all([
      db
        .selectFrom('issue_lane_state')
        .select(['issue_id', 'lane_id', 'status'])
        .where('issue_id', 'in', visibleIssueIds)
        .where('lane_id', 'in', ctx.actorLaneIds)
        .execute(),
      db
        .selectFrom('status_events')
        .selectAll()
        .where('project_id', '=', input.projectId)
        .where('scope_id', '=', scopeId)
        .where('issue_id', 'in', visibleIssueIds)
        .execute(),
      db
        .selectFrom('releases')
        .select(['id', 'item_kind', 'item_id', 'from_lane_id', 'to_lane_id', 'released_at'])
        .where('project_id', '=', input.projectId)
        .where('scope_id', '=', scopeId)
        .where('withdrawn_at', 'is', null)
        .where('item_kind', 'in', ['issue', 'statusEvent'])
        .where((eb) =>
          eb.or([eb('from_lane_id', 'in', ctx.actorLaneIds), eb('to_lane_id', 'in', ctx.actorLaneIds)]),
        )
        .orderBy('released_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);

    // Prefer the first lane in `ctx.actorLaneIds` deterministically if a member belongs to multiple lanes.
    const laneRank = new Map(ctx.actorLaneIds.map((id, idx) => [id, idx]));
    laneStateRows.sort((a, b) => (laneRank.get(a.lane_id) ?? 999) - (laneRank.get(b.lane_id) ?? 999));
    for (const row of laneStateRows) {
      if (!callerLaneStatusByIssue.has(row.issue_id)) {
        callerLaneStatusByIssue.set(row.issue_id, row.status);
      }
    }

    const actorLaneSet = new Set(ctx.actorLaneIds);
    const releasedStatusEventIdsToActor = new Set<string>();
    for (const rel of rawReleaseRows) {
      if (rel.item_kind === 'statusEvent' && actorLaneSet.has(rel.to_lane_id)) {
        releasedStatusEventIdsToActor.add(rel.item_id);
      }
      if (rel.item_kind === 'issue' || rel.item_kind === 'statusEvent') {
        statusReleaseRows.push({
          id: rel.id,
          itemKind: rel.item_kind,
          itemId: rel.item_id,
          fromLaneId: rel.from_lane_id,
          toLaneId: rel.to_lane_id,
          releasedAt: rel.released_at.getTime(),
        });
      }
    }

    // Wall & intra-lane visibility invariant: include status events released to the caller's lane,
    // or own-lane status events that pass the lane's draft visibility & party visibility matrix.
    const laneById = new Map(ctx.process.lanes.map((l) => [l.id, l]));
    const callerMember = ctx.project.members.find((m) => m.userId === input.actorUserId);
    const callerPartyId = callerMember?.partyId ?? null;
    for (const row of rawStatusEventRows) {
      const releasedToCaller = releasedStatusEventIdsToActor.has(row.id);
      if (!releasedToCaller) {
        if (!actorLaneSet.has(row.origin_lane_id)) continue;
        const lane = laneById.get(row.origin_lane_id);
        const draftVis = lane?.defaultDraftVisibility ?? ctx.process.defaultDraftVisibility;
        if (draftVis === 'private' && row.actor_user_id !== input.actorUserId) continue;
        if (lane && !partyCanSeeInLane(lane, ctx.project, callerPartyId, row.actor_party_id)) continue;
      }
      const ev = statusEventFromRow(row);
      const list = visibleStatusEventsByIssue.get(ev.issueId) ?? [];
      list.push(ev);
      visibleStatusEventsByIssue.set(ev.issueId, list);
    }
  }

  // What a checker did before release is read only for the items whose author or originating lane
  // the caller belongs to; a lane an item was released to is never given any of it.
  const checkerOf = new Map<string, CheckerSummary>();
  {
    const mine = refs.filter((ref) => {
      const meta = metaOf(state, ref.kind, ref.id);
      const loaded = loadedItems.get(itemKey(ref.kind, ref.id));
      return meta && loaded && visibleMap.has(itemKey(ref.kind, ref.id)) && (ctx.actorLaneIds.includes(meta.originLaneId) || loaded.ownerUserId === input.actorUserId);
    });
    const events = await loadCheckerEvents(db, {
      streamIds: [...new Set(mine.map((ref) => loadedItems.get(itemKey(ref.kind, ref.id))!.streamId))],
      itemIds: mine.map((ref) => ref.id),
    });
    for (const ref of mine) checkerOf.set(itemKey(ref.kind, ref.id), summarizeCheckerHistory(events.get(itemKey(ref.kind, ref.id))));
  }

  for (const ref of refs) {
    const key = itemKey(ref.kind, ref.id);
    const vis = visibleMap.get(key);
    if (!vis) continue;
    const meta = metaOf(state, ref.kind, ref.id)!;
    const loaded = loadedItems.get(key)!;

    const inOriginLane = ctx.actorLaneIds.includes(meta.originLaneId);
    const inCheckingLane = meta.checkingLaneId !== null && meta.checkingLaneId !== undefined && ctx.actorLaneIds.includes(meta.checkingLaneId);

    const snapshotRec = vis.rev !== loaded.rev ? snapshotByKeyRev.get(`${ref.kind}:${ref.id}:${vis.rev}`) : undefined;
    const title = vis.rev !== loaded.rev ? (snapshotRec ? extractTitle(ref.kind, snapshotRec, '') : '') : loaded.title;
    const checkingState: CheckingState = inOriginLane ? meta.checkingState : 'released';
    const approvedRev = inOriginLane ? (meta.approvedRev ?? null) : null;
    // Return notes are strictly visible only to the originating lane (and the checking lane that wrote them).
    const returnNote = inOriginLane || inCheckingLane ? (meta.returnNote ?? null) : null;

    const releasedToLaneIds = Object.keys(meta.releasesByLane).filter(
      (laneId) =>
        laneId !== meta.originLaneId &&
        (inOriginLane || ctx.actorLaneIds.includes(laneId)) &&
        activeReleases(meta, laneId).length > 0,
    );

    const policyCtx: PolicyContext = {
      actorUserId: input.actorUserId,
      project: ctx.project,
      process: ctx.process,
      state,
    };

    const canSubmit = authorizeAction({ type: 'check.submit', itemKind: ref.kind, itemId: ref.id }, policyCtx).ok;
    const canApprove = authorizeAction({ type: 'check.approve', itemKind: ref.kind, itemId: ref.id }, policyCtx).ok;
    const canReturn = authorizeAction({ type: 'check.return', itemKind: ref.kind, itemId: ref.id }, policyCtx).ok;
    const canRelease = outgoingGates.some((gate) =>
      authorizeOp(
        {
          opId: 'check',
          schemaVersion: PROTOCOL_VERSION,
          streamId: scopeId,
          type: 'release.create',
          entityId: 'check',
          payload: {
            gateId: gate.id,
            toLaneIds: [...gate.toLaneIds],
            items: [{ kind: ref.kind, id: ref.id, rev: vis.rev }],
          },
        },
        { ...policyCtx, actorLaneId: gate.fromLaneId },
      ).ok,
    );

    // A checker may reword or delete only before the item is released across a wall.
    const checkerWindowOpen = !isReleasedAcrossWall(meta) && isCheckerEditableState(meta.checkingState);
    const canCheckEdit =
      checkerWindowOpen && authorizeAction({ type: 'check.edit', itemKind: ref.kind, itemId: ref.id }, policyCtx).ok;
    const canCheckDelete =
      checkerWindowOpen && authorizeAction({ type: 'check.delete', itemKind: ref.kind, itemId: ref.id }, policyCtx).ok;
    const checker = checkerOf.get(key) ?? NO_CHECKER_SUMMARY;

    const localStatus = ref.kind === 'issue' ? (callerLaneStatusByIssue.get(ref.id) ?? null) : null;
    const shared =
      ref.kind === 'issue'
        ? computeIssueSharedState({
            issueId: ref.id,
            callerLaneIds: ctx.actorLaneIds,
            isSingleLaneScope,
            localStatus,
            statusEvents: visibleStatusEventsByIssue.get(ref.id) ?? [],
            releases: statusReleaseRows,
            defaultOpenStatus,
          })
        : { sharedStatus: null, statusDivergesFromShared: false, pendingStatusEventId: null };

    items.push({
      kind: ref.kind,
      id: ref.id,
      title,
      issueNumber: loaded.issueNumber,
      tempLabel: ref.kind === 'issue' && loaded.issueNumber === null ? issueTempLabel(ref.id) : null,
      rev: vis.rev,
      originLaneId: meta.originLaneId,
      checkingState,
      approvedRev,
      returnNote,
      releasedToLaneIds,
      actions: { canSubmit, canApprove, canReturn, canRelease },
      canCheckEdit,
      canCheckDelete,
      ...checker,
      status: localStatus,
      sharedStatus: shared.sharedStatus,
      statusDivergesFromShared: shared.statusDivergesFromShared,
      pendingStatusEventId: shared.pendingStatusEventId,
    });
  }

  // Items a checker deleted before release stay in view for their author and originating lane, so
  // the author is told what became of their comment. They are never offered to anyone else.
  const deletedByChecker = await listCheckerDeletedItems(db, ctx, input.actorUserId);
  for (const gone of deletedByChecker) {
    items.push({
      kind: gone.kind,
      id: gone.id,
      title: gone.title,
      issueNumber: gone.issueNumber,
      tempLabel: gone.kind === 'issue' && gone.issueNumber === null ? issueTempLabel(gone.id) : null,
      rev: gone.rev,
      originLaneId: gone.originLaneId,
      checkingState: gone.checkingState,
      approvedRev: null,
      returnNote: null,
      releasedToLaneIds: [],
      actions: { canSubmit: false, canApprove: false, canReturn: false, canRelease: false },
      canCheckEdit: false,
      canCheckDelete: false,
      ...gone.summary,
      status: null,
      sharedStatus: null,
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });
  }

  return {
    ok: true,
    overview: {
      projectId: input.projectId,
      scopeId,
      preset: detectPreset(ctx.loaded.settings, ctx.loaded.directory),
      actorLaneIds: ctx.actorLaneIds,
      lanes: ctx.process.lanes.map((l) => ({ id: l.id, name: l.name })),
      gates: outgoingGates.map((g) => ({
        id: g.id,
        name: g.name,
        fromLaneId: g.fromLaneId,
        toLaneIds: [...g.toLaneIds],
        itemKinds: [...g.itemKinds],
        requiresCheck: g.requiresCheck,
      })),
      items,
    },
  };
}
