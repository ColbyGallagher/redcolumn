import {
  emptyState,
  PROTOCOL_VERSION,
  type Actor,
  type Issue,
  type LaneStatus,
  type MarkupRecord,
  type Operation,
  type OpsState,
  type Response as OpsResponse,
  type StatusDef,
} from '@nb/ops';
import type { PolicyDenyReason } from '@nb/policy';
import {
  authorizeStreamOp,
  emptyItemRows,
  newItemRow,
  type ItemRows,
  type ReleasedTo,
  type ProjectAccess,
  type StoredItemRow,
} from './documentAccess.ts';

/**
 * Short machine-readable codes explaining why an action in the project register is not permitted.
 * The client maps these to translated hover/focus hints; the server never hard-codes UI text.
 */
export type RegisterDenyCode =
  | 'viewer'
  | 'session_locked'
  | 'session_closed'
  | 'stage_closed'
  | 'stage_upcoming'
  | 'record_locked'
  | 'not_author'
  | 'only_author'
  | 'other_lane'
  | 'released'
  | 'released_no_delete'
  | 'cannot_close'
  | 'cannot_change_status'
  | 'cannot_tick'
  | 'cannot_reply'
  | 'forbidden';

export interface RegisterEntryPermissions {
  editMarkup: boolean;
  editMarkupReason?: RegisterDenyCode;
  changeStatus: boolean;
  changeStatusReason?: RegisterDenyCode;
  /** Status ids from `statuses` that the caller may set on this entry (including its current status when already set). */
  allowedStatuses: string[];
  closeReason?: RegisterDenyCode;
  tick: boolean;
  tickReason?: RegisterDenyCode;
  reply: boolean;
  replyReason?: RegisterDenyCode;
}

export interface RegisterReplyPermissions {
  canEdit: boolean;
  canDelete: boolean;
  editReason?: RegisterDenyCode;
  /** Why it cannot be deleted, when that is not why it cannot be edited. */
  deleteReason?: RegisterDenyCode;
}

export interface RegisterPermissionInput {
  access: ProjectAccess;
  statuses: readonly StatusDef[];
  documentId: string;
  markup: MarkupRecord;
  markupRow: StoredItemRow | undefined;
  issue: Issue | null;
  issueRow: StoredItemRow | undefined;
  laneStatus: LaneStatus | undefined;
  responders: readonly string[] | undefined;
  replies: readonly OpsResponse[];
  responseRows: ReadonlyMap<string, StoredItemRow>;
  /** What this side has sent to others, as `ItemRows.released`. */
  released?: ReleasedTo;
}

function mapDenyReason(
  reason: PolicyDenyReason,
  access: Pick<ProjectAccess, 'role' | 'onlyAuthorMayEdit'>,
  context: 'editMarkup' | 'status' | 'close' | 'tick' | 'reply' | 'editReply' | 'deleteReply',
): RegisterDenyCode {
  if (access.role === 'viewer') return 'viewer';
  if (reason.code === 'locked') return reason.reason;
  if (reason.code === 'invalid_state') {
    if (reason.detail.includes('Released items')) return context === 'deleteReply' ? 'released_no_delete' : 'released';
    return 'forbidden';
  }
  if (reason.code === 'forbidden') {
    const detail = reason.detail ?? '';
    if (detail.includes('Amendments after release')) return 'released';
    if (detail.includes('another lane')) return 'other_lane';
    if (context === 'close' || reason.action === 'status.change') {
      return context === 'close' ? 'cannot_close' : 'cannot_change_status';
    }
    if (context === 'tick' || reason.action === 'issue.tick') return 'cannot_tick';
    if (context === 'reply' || reason.action === 'response.create') return 'cannot_reply';
    if (context === 'editMarkup' || context === 'editReply' || reason.action === 'comment.edit' || reason.action === 'comment.delete') {
      return access.onlyAuthorMayEdit ? 'only_author' : 'not_author';
    }
  }
  return 'forbidden';
}

const dummyOp = <T extends Operation['type']>(
  streamId: string,
  type: T,
  entityId: string,
  payload: Extract<Operation, { type: T }>['payload'],
): Operation =>
  ({
    opId: 'perm-check',
    schemaVersion: PROTOCOL_VERSION,
    streamId,
    type,
    entityId,
    payload,
  }) as Operation;

/**
 * Evaluates register edit permissions for one entry and its replies using `@nb/policy` through the
 * exact same `authorizeStreamOp` entry point as the server's write pipeline.
 */
export function computeEntryPermissions(input: RegisterPermissionInput): {
  entry: RegisterEntryPermissions;
  replies: Map<string, RegisterReplyPermissions>;
} {
  const { access, statuses, documentId, markup, markupRow, issue, issueRow, laneStatus, responders, replies, responseRows } = input;
  const actor: Actor = { userId: access.userId, partyId: null, groupId: null };
  const docOf = (markupId: string) => (markupId === markup.id ? documentId : null);

  // Build a tiny per-entry OpsState and ItemRows so evaluation stays O(1) per row.
  const baseRows: ItemRows = emptyItemRows();
  if (markupRow) baseRows.markups.set(markup.id, markupRow);
  if (input.released) baseRows.released = input.released;

  const baseState: OpsState = {
    ...emptyState(),
    markups: { [markup.id]: markup },
  };

  // 1. Markup wording edit (`markup.patch`)
  const editDecision = authorizeStreamOp(
    access,
    statuses,
    dummyOp(documentId, 'markup.patch', markup.id, { set: { comment: '' } }),
    baseState,
    baseRows,
    docOf,
  );
  const editMarkup = editDecision.ok;
  const editMarkupReason = editDecision.ok ? undefined : mapDenyReason(editDecision.reason, access, 'editMarkup');

  // 2. Issue-backed actions: status, tick, reply.
  const firstOpen = statuses.find((s) => s.category === 'open') ?? statuses[0];
  let effectiveIssue = issue;
  let effectiveIssueRow = issueRow;
  let effectiveFrom: string | null = laneStatus?.status ?? null;
  let createDenied: PolicyDenyReason | null = null;

  if (!effectiveIssue) {
    const syntheticId = '__new_issue__';
    const createDecision = authorizeStreamOp(
      access,
      statuses,
      dummyOp(access.projectId, 'issue.create', syntheticId, {
        scopeId: access.scopeId,
        title: '',
        status: firstOpen?.id ?? 'open',
        markupIds: [markup.id],
      }),
      baseState,
      baseRows,
      docOf,
    );
    if (!createDecision.ok) {
      createDenied = createDecision.reason;
    } else {
      effectiveIssue = {
        id: syntheticId,
        rev: 1,
        scopeId: access.scopeId,
        originatingReviewId: access.scopeId,
        number: null,
        title: '',
        owner: actor,
        raisedBy: markup.owner,
        markupIds: [markup.id],
        checked: false,
        createdAt: 0,
        modifiedAt: 0,
        deleted: false,
        versions: {},
        createdBy: access.userId,
        clientTime: null,
      };
      effectiveIssueRow = newItemRow(access);
      effectiveFrom = firstOpen?.id ?? 'open';
    }
  }

  const issueState: OpsState = effectiveIssue
    ? {
        ...baseState,
        issues: { [effectiveIssue.id]: effectiveIssue },
        laneStatus: effectiveFrom
          ? { [effectiveIssue.id]: { [access.laneId]: { status: effectiveFrom, eventId: laneStatus?.eventId ?? null } } }
          : {},
      }
    : baseState;

  const issueRows: ItemRows = {
    markups: baseRows.markups,
    issues: new Map(effectiveIssue && effectiveIssueRow ? [[effectiveIssue.id, effectiveIssueRow]] : []),
    responses: new Map(),
    responders: new Map(effectiveIssue && responders ? [[effectiveIssue.id, [...responders]]] : []),
    released: baseRows.released,
  };

  // 2a. Allowed statuses
  const allowedStatuses: string[] = [];
  let changeStatusReason: RegisterDenyCode | undefined;
  let closeReason: RegisterDenyCode | undefined;

  if (createDenied || !effectiveIssue) {
    const code = createDenied ? mapDenyReason(createDenied, access, 'status') : 'forbidden';
    changeStatusReason = code;
    closeReason = createDenied ? mapDenyReason(createDenied, access, 'close') : 'cannot_close';
  } else {
    for (const s of statuses) {
      // Staying on the current status of an existing issue, or raising into the first open status.
      if (!issue && s.id === effectiveFrom) {
        allowedStatuses.push(s.id);
        continue;
      }
      if (issue && s.id === effectiveFrom) {
        allowedStatuses.push(s.id);
        continue;
      }
      const decision = authorizeStreamOp(
        access,
        statuses,
        dummyOp(access.projectId, 'status.transition', 'perm-ev', {
          issueId: effectiveIssue.id,
          from: effectiveFrom,
          to: s.id,
          revisionSeenId: 'perm-rev',
        }),
        issueState,
        issueRows,
        docOf,
      );
      if (decision.ok) {
        allowedStatuses.push(s.id);
      } else if (s.category === 'closed') {
        closeReason ??= mapDenyReason(decision.reason, access, 'close');
      } else {
        changeStatusReason ??= mapDenyReason(decision.reason, access, 'status');
      }
    }
  }

  // Can change status if there is at least one target status different from the current one (or raising an issue).
  const currentStatus = issue ? (laneStatus?.status ?? 'none') : 'none';
  const changeStatus = allowedStatuses.some((id) => id !== currentStatus);
  if (!changeStatus && !changeStatusReason) {
    changeStatusReason = closeReason ?? 'cannot_change_status';
  }

  // 2b. Tick (`issue.patch` touching only `checked`)
  let tick = false;
  let tickReason: RegisterDenyCode | undefined;
  if (createDenied || !effectiveIssue) {
    tickReason = createDenied ? mapDenyReason(createDenied, access, 'tick') : 'cannot_tick';
  } else {
    const targetChecked = !(issue?.checked ?? false);
    const tickDecision = authorizeStreamOp(
      access,
      statuses,
      dummyOp(access.projectId, 'issue.patch', effectiveIssue.id, { checked: targetChecked }),
      issueState,
      issueRows,
      docOf,
    );
    tick = tickDecision.ok;
    if (!tickDecision.ok) {
      tickReason = mapDenyReason(tickDecision.reason, access, targetChecked ? 'close' : 'tick');
    }
  }

  // 2c. Add reply (`response.create`)
  let reply = false;
  let replyReason: RegisterDenyCode | undefined;
  if (createDenied || !effectiveIssue) {
    replyReason = createDenied ? mapDenyReason(createDenied, access, 'reply') : 'cannot_reply';
  } else {
    const replyDecision = authorizeStreamOp(
      access,
      statuses,
      dummyOp(access.projectId, 'response.create', 'perm-resp', {
        parent: { kind: 'issue', id: effectiveIssue.id },
        kind: 'reply',
        body: '',
      }),
      issueState,
      issueRows,
      docOf,
    );
    reply = replyDecision.ok;
    if (!replyDecision.ok) {
      replyReason = mapDenyReason(replyDecision.reason, access, 'reply');
    }
  }

  // 3. Per-reply edit & delete permissions
  const replyPerms = new Map<string, RegisterReplyPermissions>();
  for (const r of replies) {
    const rRow = responseRows.get(r.id);
    if (!rRow || !effectiveIssue) {
      replyPerms.set(r.id, { canEdit: false, canDelete: false, editReason: access.role === 'viewer' ? 'viewer' : 'forbidden' });
      continue;
    }
    const rState: OpsState = {
      ...issueState,
      responses: { [r.id]: r },
    };
    const rRows: ItemRows = {
      ...issueRows,
      responses: new Map([[r.id, rRow]]),
    };
    const patchDec = authorizeStreamOp(
      access,
      statuses,
      dummyOp(access.projectId, 'response.patch', r.id, { body: '' }),
      rState,
      rRows,
      docOf,
    );
    const delDec = authorizeStreamOp(
      access,
      statuses,
      dummyOp(access.projectId, 'response.delete', r.id, {}),
      rState,
      rRows,
      docOf,
    );
    const editReason = patchDec.ok ? undefined : mapDenyReason(patchDec.reason, access, 'editReply');
    // Said apart from editing: a reply that was sent may still be reworded but never deleted.
    const sentAway = !delDec.ok && mapDenyReason(delDec.reason, access, 'deleteReply') === 'released_no_delete';
    replyPerms.set(r.id, {
      canEdit: patchDec.ok,
      canDelete: delDec.ok,
      ...(editReason ? { editReason } : {}),
      ...(sentAway ? { deleteReason: 'released_no_delete' as const } : {}),
    });
  }

  return {
    entry: {
      editMarkup,
      ...(editMarkupReason ? { editMarkupReason } : {}),
      changeStatus,
      ...(changeStatusReason ? { changeStatusReason } : {}),
      allowedStatuses,
      ...(closeReason ? { closeReason } : {}),
      tick,
      ...(tickReason ? { tickReason } : {}),
      reply,
      ...(replyReason ? { replyReason } : {}),
    },
    replies: replyPerms,
  };
}
