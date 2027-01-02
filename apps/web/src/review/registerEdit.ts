import { releaseHoldMessage } from './releaseHold.ts';
import { msg } from '@nb/i18n';
import { PROTOCOL_VERSION, type Operation, type StatusDef } from '@nb/ops';
import { FALLBACK_ISSUE_STATUS, planEnsureIssue, type StatusRules } from '@nb/sync';
import { ServerClientError } from '../connect/client.ts';
import type { FetchLike } from './documentsApi.ts';
import { registerIssueLabel } from './issueNumbering.ts';
import { filterRegisterEntries, registerStatusName, type RegisterFilter } from './projectRegister.ts';
import {
  submitStreamOps,
  type ProjectRegisterData,
  type ProjectRegisterEntry,
  type ProjectRegisterReply,
  type RegisterDenyCode,
  type StreamOpsResult,
} from './registerApi.ts';
import type { ReviewDocument } from './ReviewDocument.ts';
import { closeDisabledReason } from './statusUi.ts';

/*
 * Inline editing for the project comment register.
 *
 * Every mutation goes through the exact same `@nb/ops` operations and `@nb/policy` checks as an
 * open drawing:
 *  - When the entry's document is already open in a connected tab (`ReviewDocument`), the edit is
 *    checked against what the user saw when editing began and then applied through that open
 *    document, tracking only this edit's own operation ids so it never fights unsent edits.
 *  - Otherwise, the operation (or atomic batch when raising/linking an issue on the first status,
 *    tick, or reply, using `@nb/sync`'s shared `planEnsureIssue`) is submitted to
 *    `POST /api/projects/:projectId/streams/:streamId/ops`, which runs the same server pipeline
 *    and broadcasts live to anyone with the document open.
 */

const OPEN_DOC_SETTLE_MS = 15_000;

export type RegisterEditField = 'status' | 'tick' | 'subject' | 'comment' | 'replies';

export type RegisterEditAction =
  | { kind: 'subject'; value: string }
  | { kind: 'comment'; value: string }
  | { kind: 'status'; statusId: string }
  | { kind: 'tick'; checked: boolean }
  | { kind: 'replyAdd'; replyId: string; text: string; parentId?: string | null }
  | { kind: 'replyEdit'; reply: ProjectRegisterReply; text: string }
  | { kind: 'replyDelete'; replyId: string };

/** Built operations kept on a lost-answer network failure so retrying reuses the exact same opIds. */
export interface RetryableOps {
  streamId: string;
  ops: Operation[];
  createdIssueId?: string;
}

export type RegisterEditOutcome =
  | { ok: true; createdIssueId?: string; createdReplyId?: string }
  | {
      ok: false;
      kind: 'conflict' | 'forbidden' | 'auth' | 'offline' | 'error';
      message: string;
      /** Present when a conflict was detected directly against an open document. */
      theirValue?: string;
      /** Present when a lost-answer network error occurred over HTTP so retry reuses the same opIds. */
      retryOps?: RetryableOps;
    };

export interface RegisterEditContext {
  projectId: string;
  scopeId: string;
  statuses: readonly StatusDef[];
  actorId?: string;
  actorName?: string;
  /** What the register's reader may do, for saying why they may not. */
  rules?: StatusRules;
}

export interface OpBuildOptions {
  newId?: () => string;
  now?: () => number;
}

export interface BulkEditItemFailure {
  markupId: string;
  label: string;
  reason: string;
}

export interface BulkEditSummary {
  changed: number;
  unchanged: number;
  failed: BulkEditItemFailure[];
}

function defaultNewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `reg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Whether a register payload came from an older server that does not supply editing metadata. */
export function isOlderRegisterServer(register: ProjectRegisterData | null): boolean {
  if (!register) return false;
  if (!register.scopeId) return true;
  return register.entries.length > 0 && register.entries.every((e) => !e.permissions);
}

/** Human-readable, translated reason why a register cell cannot be edited. */
export function denyCodeMessage(
  code: RegisterDenyCode | undefined,
  offline: boolean,
  olderServer = false,
  rules?: StatusRules,
): string {
  if (offline) return msg('Offline — editing is unavailable until you reconnect.');
  if (olderServer) return msg('This server version does not support editing from the register yet.');
  switch (code) {
    case 'viewer':
      return msg('Viewers cannot edit items in the register.');
    case 'session_locked':
      return msg('This review session is locked.');
    case 'session_closed':
      return msg('This review session is closed.');
    case 'stage_closed':
      return msg('This review stage is closed.');
    case 'stage_upcoming':
      return msg('This review stage has not started yet.');
    case 'record_locked':
      return msg('This item is locked.');
    case 'not_author':
      return msg('Only the author or a project admin can edit this.');
    case 'only_author':
      return msg('Only the author can edit this.');
    case 'other_lane':
      return msg('Items from another side cannot be edited here.');
    case 'released':
      return msg('This item has already been released and cannot be edited.');
    case 'released_no_delete':
      return releaseHoldMessage('delete');
    case 'cannot_close':
      return closeDisabledReason(rules);
    case 'cannot_change_status':
      return msg('You cannot change the status of this item.');
    case 'cannot_tick':
      return msg('You cannot tick this item.');
    case 'cannot_reply':
      return msg('You cannot reply to this item.');
    default:
      return msg('You do not have permission to edit this.');
  }
}

/**
 * Which content field the Comment column edits for an entry: `text` for text-only markups (e.g.
 * callout/text box with no separate comment), otherwise `comment`.
 */
export function commentFieldForEntry(entry: Pick<ProjectRegisterEntry, 'comment' | 'text'>): 'comment' | 'text' {
  return !entry.comment && !!entry.text ? 'text' : 'comment';
}

function firstOpenStatusId(statuses: readonly StatusDef[]): string {
  return statuses.find((s) => s.category === 'open')?.id ?? statuses[0]?.id ?? FALLBACK_ISSUE_STATUS;
}

function stampBatch(ops: Operation[], newId: () => string): Operation[] {
  if (ops.length <= 1) return ops;
  const batchId = newId();
  const batchSize = ops.length;
  return ops.map((op) => ({ ...op, batchId, batchSize }));
}

function planRegisterIssueOps(
  ctx: RegisterEditContext,
  entry: ProjectRegisterEntry,
  allEntries: readonly ProjectRegisterEntry[] | undefined,
  newId: () => string,
  now: number,
): {
  issueId: string;
  ops: Operation[];
  createdIssueId?: string;
  fromStatus: string | null;
  checkedVersion: number;
} {
  const siblings =
    entry.groupId && allEntries
      ? allEntries.filter(
          (e) => e.documentId === entry.documentId && e.groupId === entry.groupId && e.markupId !== entry.markupId,
        )
      : [];
  const groupSiblingWithIssue = siblings.find((e) => e.issueId !== null) ?? null;

  const plan = planEnsureIssue({
    target: {
      id: entry.markupId,
      groupId: entry.groupId ?? null,
      authorId: entry.authorId,
      comment: entry.comment,
      text: entry.text,
      subject: entry.subject,
      mayEdit: !!entry.permissions?.editMarkup,
    },
    existingIssue: entry.issueId ? { id: entry.issueId, raisedByUserId: entry.authorId } : null,
    groupIssue: groupSiblingWithIssue?.issueId
      ? { id: groupSiblingWithIssue.issueId, raisedByUserId: groupSiblingWithIssue.authorId }
      : null,
    siblings: siblings.map((s) => ({
      id: s.markupId,
      groupId: s.groupId ?? null,
      authorId: s.authorId,
      mayEdit: !!s.permissions?.editMarkup,
    })),
    canChangeGroupIssue: !!groupSiblingWithIssue?.permissions?.editMarkup,
    statuses: ctx.statuses,
  });

  if (plan.kind === 'existing') {
    const source = entry.issueId ? entry : groupSiblingWithIssue ?? entry;
    return {
      issueId: plan.issueId,
      ops: [],
      fromStatus: source.statusId === 'none' ? null : source.statusId,
      checkedVersion: source.versions?.checked ?? 0,
    };
  }

  if (plan.kind === 'link') {
    const source = groupSiblingWithIssue ?? entry;
    return {
      issueId: plan.issueId,
      ops: [
        {
          opId: newId(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: ctx.projectId,
          type: 'issue.link',
          entityId: plan.issueId,
          payload: { markupId: plan.markupId },
          clientTime: now,
        },
      ],
      fromStatus: source.statusId === 'none' ? null : source.statusId,
      checkedVersion: source.versions?.checked ?? 0,
    };
  }

  const issueId = newId();
  return {
    issueId,
    createdIssueId: issueId,
    ops: [
      {
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: ctx.projectId,
        type: 'issue.create',
        entityId: issueId,
        payload: {
          scopeId: ctx.scopeId,
          title: plan.title,
          status: plan.status,
          markupIds: plan.markupIds,
        },
        clientTime: now,
      },
    ],
    fromStatus: plan.status,
    checkedVersion: 0,
  };
}

/** Builds a `markup.patch` operation for editing `subject` or `comment`/`text`, with `basedOn` version check. */
export function buildMarkupFieldOp(
  entry: ProjectRegisterEntry,
  field: 'subject' | 'comment' | 'text',
  value: string,
  opts: OpBuildOptions = {},
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  const version = entry.versions?.[field] ?? 0;
  const normalized = field === 'subject' ? value.trim() : value;
  const op: Operation = {
    opId: newId(),
    schemaVersion: PROTOCOL_VERSION,
    streamId: entry.documentId,
    type: 'markup.patch',
    entityId: entry.markupId,
    basedOn: { [field]: version },
    payload: {
      set: { [field]: normalized === '' ? null : normalized },
    },
    clientTime: now,
  };
  return { streamId: entry.documentId, ops: [op] };
}

/**
 * Builds operations to change an entry's status. If the markup has no issue yet, raises or links
 * the group's issue using `@nb/sync`'s shared `planEnsureIssue` and transitions atomically.
 */
export function buildStatusOps(
  ctx: RegisterEditContext,
  entry: ProjectRegisterEntry,
  toStatusId: string,
  opts: OpBuildOptions = {},
  allEntries?: readonly ProjectRegisterEntry[],
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  const ensured = planRegisterIssueOps(ctx, entry, allEntries, newId, now);
  const ops = [...ensured.ops];

  if (ensured.fromStatus !== toStatusId) {
    ops.push({
      opId: newId(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: ctx.projectId,
      type: 'status.transition',
      entityId: newId(),
      payload: {
        issueId: ensured.issueId,
        from: ensured.fromStatus,
        to: toStatusId,
        revisionSeenId: entry.revisionId,
      },
      clientTime: now,
    });
  }

  return {
    streamId: ctx.projectId,
    ops: stampBatch(ops, newId),
    ...(ensured.createdIssueId ? { createdIssueId: ensured.createdIssueId } : {}),
  };
}

/** The status a tick moves a comment in `from` to, where ticking closes; null when it is closed already. */
function closedByTick(statuses: readonly StatusDef[], from: string | null): string | null {
  if (statuses.some((s) => s.id === from && s.category === 'closed')) return null;
  return statuses.find((s) => s.category === 'closed')?.id ?? null;
}

/**
 * Builds operations to set an entry's tick (`checked`). If the markup has no issue yet, raises or
 * links the group's issue and sets `checked` atomically in one batch.
 */
export function buildTickOps(
  ctx: RegisterEditContext,
  entry: ProjectRegisterEntry,
  checked: boolean,
  opts: OpBuildOptions = {},
  allEntries?: readonly ProjectRegisterEntry[],
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  const ensured = planRegisterIssueOps(ctx, entry, allEntries, newId, now);
  const ops = [...ensured.ops];

  ops.push({
    opId: newId(),
    schemaVersion: PROTOCOL_VERSION,
    streamId: ctx.projectId,
    type: 'issue.patch',
    entityId: ensured.issueId,
    basedOn: { checked: ensured.checkedVersion },
    payload: { checked },
    clientTime: now,
  });

  // Where a tick closes, the same batch closes an open comment.
  const closed = checked && ctx.rules?.tickCloses ? closedByTick(ctx.statuses, ensured.fromStatus) : null;
  if (closed) {
    ops.push({
      opId: newId(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: ctx.projectId,
      type: 'status.transition',
      entityId: newId(),
      payload: { issueId: ensured.issueId, from: ensured.fromStatus, to: closed, revisionSeenId: entry.revisionId },
      clientTime: now,
    });
  }

  return {
    streamId: ctx.projectId,
    ops: stampBatch(ops, newId),
    ...(ensured.createdIssueId ? { createdIssueId: ensured.createdIssueId } : {}),
  };
}

/**
 * Builds operations to add a reply to an entry. Raises or links the group's issue atomically if it
 * does not have one yet.
 */
export function buildAddReplyOps(
  ctx: RegisterEditContext,
  entry: ProjectRegisterEntry,
  replyId: string,
  text: string,
  parentId: string | null = null,
  opts: OpBuildOptions = {},
  allEntries?: readonly ProjectRegisterEntry[],
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  const ensured = planRegisterIssueOps(ctx, entry, allEntries, newId, now);
  const ops = [...ensured.ops];

  ops.push({
    opId: newId(),
    schemaVersion: PROTOCOL_VERSION,
    streamId: ctx.projectId,
    type: 'response.create',
    entityId: replyId,
    payload: {
      parent: { kind: 'issue', id: ensured.issueId },
      inReplyTo: parentId,
      kind: 'reply',
      body: text,
    },
    clientTime: now,
  });

  return {
    streamId: ctx.projectId,
    ops: stampBatch(ops, newId),
    ...(ensured.createdIssueId ? { createdIssueId: ensured.createdIssueId } : {}),
  };
}

/** Builds a `response.patch` operation with `basedOn: { body }` for editing an existing reply. */
export function buildEditReplyOp(
  projectId: string,
  reply: ProjectRegisterReply,
  text: string,
  opts: OpBuildOptions = {},
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  return {
    streamId: projectId,
    ops: [
      {
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: projectId,
        type: 'response.patch',
        entityId: reply.id,
        basedOn: { body: reply.bodyVersion ?? 0 },
        payload: { body: text },
        clientTime: now,
      },
    ],
  };
}

/** Builds a `response.delete` operation for deleting a reply. */
export function buildDeleteReplyOp(
  projectId: string,
  replyId: string,
  opts: OpBuildOptions = {},
): RetryableOps {
  const newId = opts.newId ?? defaultNewId;
  const now = (opts.now ?? Date.now)();
  return {
    streamId: projectId,
    ops: [
      {
        opId: newId(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: projectId,
        type: 'response.delete',
        entityId: replyId,
        payload: {},
        clientTime: now,
      },
    ],
  };
}

/** Maps a failed HTTP `submitStreamOps` result to a structured register outcome. */
export function classifyStreamOpsFailure(res: Extract<StreamOpsResult, { ok: false }>): RegisterEditOutcome {
  if (res.status === 401 || res.code === 'unauthenticated' || res.code === 'user_changed') {
    return {
      ok: false,
      kind: 'auth',
      message: msg('Your session has expired. Please sign in again.'),
    };
  }
  if (res.status === 409 && (res.code === 'conflict' || res.rejection?.code === 'conflict')) {
    return {
      ok: false,
      kind: 'conflict',
      message: msg('Someone else changed this meanwhile.'),
    };
  }
  if (res.status === 404 || res.code === 'stream_not_found' || res.code === 'not_found') {
    return {
      ok: false,
      kind: 'forbidden',
      message: msg('This item is no longer available or you no longer have access.'),
    };
  }
  if (res.status === 403 || res.code === 'forbidden') {
    const rawMsg =
      res.rejection && 'message' in res.rejection && typeof res.rejection.message === 'string'
        ? res.rejection.message
        : '';
    if (rawMsg === 'locked') {
      return { ok: false, kind: 'forbidden', message: msg('This item or review session is locked.') };
    }
    return {
      ok: false,
      kind: 'forbidden',
      message: msg('You do not have permission to make this change.'),
    };
  }
  if (res.code === 'deleted' || res.rejection?.code === 'deleted') {
    return {
      ok: false,
      kind: 'error',
      message: msg('This item was deleted.'),
    };
  }
  return {
    ok: false,
    kind: 'error',
    message: msg('Could not save change ({code}).', { code: res.code }),
  };
}

/** Checks whether the open document already holds a different value from what the user started editing. */
function detectOpenDocConflict(
  doc: ReviewDocument,
  baseEntry: ProjectRegisterEntry,
  action: RegisterEditAction,
  statuses: readonly StatusDef[],
): string | null {
  const current = doc.get(baseEntry.markupId);
  if (!current) return null;
  switch (action.kind) {
    case 'subject': {
      const live = (current.subject ?? '').trim();
      if (live !== baseEntry.subject.trim()) return live;
      return null;
    }
    case 'comment': {
      const field = commentFieldForEntry(baseEntry);
      const live = (field === 'text' ? current.text : current.comment) ?? '';
      const base = field === 'text' ? baseEntry.text : baseEntry.comment;
      if (live !== base) return live;
      return null;
    }
    case 'status': {
      const live = current.status || 'none';
      if (live !== baseEntry.statusId) return registerStatusName(live, statuses);
      return null;
    }
    case 'tick': {
      const live = typeof doc.isTicked === 'function' ? doc.isTicked(baseEntry.markupId) : !!current.checked;
      if (live !== baseEntry.checked) return live ? msg('Ticked') : msg('Not ticked');
      return null;
    }
    case 'replyEdit': {
      const liveReply = (current.replies ?? []).find((r) => r.id === action.reply.id);
      if (!liveReply) return msg('(deleted)');
      if (liveReply.text !== action.reply.text) return liveReply.text;
      return null;
    }
    default:
      return null;
  }
}

/**
 * Applies a register edit through an open, connected `ReviewDocument`:
 *  1. Compares against `baseEntry` (what the user saw when editing began) to avoid overwriting
 *     newer edits already in the open tab.
 *  2. Captures the exact `opId`s added by this edit via `doc.pendingOpIds()` so unrelated pending
 *     operations or inbox entries in that tab never decide this edit's outcome.
 *  3. If the ops are still queued after `settleTimeoutMs`, calls `onWaiting` and keeps watching
 *     until they confirm or are rejected (never falsely reporting failure while still queued).
 */
export async function applyViaOpenReviewDocument(
  doc: ReviewDocument,
  baseEntry: ProjectRegisterEntry,
  action: RegisterEditAction,
  actorName: string,
  statuses: readonly StatusDef[] = [],
  options: { onWaiting?: () => void; onQueued?: () => void; settleTimeoutMs?: number } = {},
): Promise<RegisterEditOutcome> {
  if (doc.readOnly || doc.sessionEnded) {
    return { ok: false, kind: 'forbidden', message: msg('You do not have permission to make this change.') };
  }

  const openConflict = detectOpenDocConflict(doc, baseEntry, action, statuses);
  if (openConflict !== null) {
    return {
      ok: false,
      kind: 'conflict',
      theirValue: openConflict,
      message: msg('Someone else changed this meanwhile.'),
    };
  }

  const hasOpTracking = typeof doc.pendingOpIds === 'function';
  const beforePending = new Set(hasOpTracking ? doc.pendingOpIds() : []);
  const prevInboxIds = new Set(doc.sync.inbox.map((i) => i.id));
  const prevProblem = doc.problem;
  const prevEditCount = doc.editCount;

  switch (action.kind) {
    case 'subject': {
      const next = action.value.trim();
      doc.update(baseEntry.markupId, { subject: next || undefined });
      break;
    }
    case 'comment': {
      const field = commentFieldForEntry(baseEntry);
      if (field === 'text') doc.update(baseEntry.markupId, { text: action.value });
      else doc.update(baseEntry.markupId, { comment: action.value });
      break;
    }
    case 'status': {
      doc.update(baseEntry.markupId, { status: action.statusId });
      break;
    }
    case 'tick': {
      doc.update(baseEntry.markupId, { checked: action.checked || undefined });
      break;
    }
    case 'replyAdd': {
      doc.addReply(baseEntry.markupId, {
        id: action.replyId,
        author: actorName,
        text: action.text,
        createdAt: Date.now(),
        ...(action.parentId ? { parentId: action.parentId } : {}),
      });
      break;
    }
    case 'replyEdit': {
      doc.editReply(baseEntry.markupId, action.reply.id, action.text);
      break;
    }
    case 'replyDelete': {
      doc.deleteReply(baseEntry.markupId, action.replyId);
      break;
    }
  }

  const myOpIds = new Set(
    hasOpTracking ? doc.pendingOpIds().filter((id) => !beforePending.has(id)) : [],
  );

  // If the open document refused the edit synchronously (e.g. role hint), report it.
  if (doc.editCount === prevEditCount) {
    const newProblem = doc.problem && doc.problem !== prevProblem ? doc.problem : null;
    if (newProblem) {
      return { ok: false, kind: 'forbidden', message: newProblem };
    }
    const added = doc.sync.inbox.find((i) => !prevInboxIds.has(i.id));
    if (added) {
      if (added.reason.code === 'conflict') {
        return { ok: false, kind: 'conflict', message: msg('Someone else changed this meanwhile.') };
      }
      return { ok: false, kind: 'forbidden', message: msg('You do not have permission to make this change.') };
    }
    return { ok: true };
  }

  // From here the document holds the change and sends it itself, however long that takes.
  options.onQueued?.();

  // Wait for THIS edit's own operations to settle.
  const settleMs = options.settleTimeoutMs ?? OPEN_DOC_SETTLE_MS;
  return await new Promise<RegisterEditOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: RegisterEditOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(outcome);
    };
    const check = () => {
      // Match only inbox entries belonging to THIS edit's ops (or any new entry if tracking unavailable).
      const added = doc.sync.inbox.find(
        (i) =>
          !prevInboxIds.has(i.id) &&
          (myOpIds.size === 0 || (Array.isArray(i.ops) && i.ops.some((op) => myOpIds.has(op.opId)))),
      );
      if (added) {
        if (added.reason.code === 'conflict') {
          finish({ ok: false, kind: 'conflict', message: msg('Someone else changed this meanwhile.') });
        } else if (added.reason.code === 'forbidden') {
          finish({ ok: false, kind: 'forbidden', message: msg('You do not have permission to make this change.') });
        } else {
          finish({ ok: false, kind: 'error', message: msg('Could not save change ({code}).', { code: added.reason.code }) });
        }
        return;
      }
      if (doc.sync.connection === 'revoked') {
        finish({ ok: false, kind: 'forbidden', message: msg('Project not found or you no longer have access.') });
        return;
      }
      if (myOpIds.size > 0 && hasOpTracking) {
        const currentPending = new Set(doc.pendingOpIds());
        const stillWaiting = [...myOpIds].some((id) => currentPending.has(id));
        if (!stillWaiting) {
          finish({ ok: true });
        }
      } else if (doc.sync.pendingCount === 0) {
        finish({ ok: true });
      }
    };
    const unsub = doc.sync.subscribe(check);
    // If still queued after settleMs, inform the UI it is waiting and KEEP watching (never falsely fail).
    const timer = setTimeout(() => {
      if (!settled) options.onWaiting?.();
    }, settleMs);
    check();
  });
}

export interface ExecuteRegisterEditParams {
  ctx: RegisterEditContext;
  entry: ProjectRegisterEntry;
  /** Snapshot of the entry at the time editing began (used for `basedOn` and open-doc conflict check). */
  baseEntry?: ProjectRegisterEntry;
  /** All register entries, used to plan grouped-markup issues identically to `SyncDocument`. */
  allEntries?: readonly ProjectRegisterEntry[];
  action: RegisterEditAction;
  offline: boolean;
  fetchImpl: FetchLike;
  openDocument?: ReviewDocument | null;
  /** Previously built ops from a lost-answer network failure, reused verbatim so retries never duplicate. */
  retryOps?: RetryableOps;
  onWaiting?: () => void;
  /** Called when the change is queued on an open document, which will send it. */
  onQueued?: () => void;
  settleTimeoutMs?: number;
  opts?: OpBuildOptions;
}

/**
 * Executes a single register edit. Uses an open connected `ReviewDocument` when available so it
 * shares the tab's pending queue; otherwise submits standard `@nb/ops` over HTTP.
 */
export async function executeRegisterEdit(params: ExecuteRegisterEditParams): Promise<RegisterEditOutcome> {
  const {
    ctx,
    entry,
    baseEntry,
    allEntries,
    action,
    offline,
    fetchImpl,
    openDocument,
    retryOps,
    onWaiting,
    onQueued,
    settleTimeoutMs,
    opts,
  } = params;
  const snapshot = baseEntry ?? entry;

  if (offline) {
    return { ok: false, kind: 'offline', message: msg('Offline — editing is unavailable until you reconnect.') };
  }
  if (!ctx.scopeId) {
    return {
      ok: false,
      kind: 'error',
      message: msg('This server version does not support editing from the register yet.'),
    };
  }

  // Prefer the open document when it holds this markup and is connected (unless retrying an HTTP op).
  if (
    !retryOps &&
    openDocument &&
    !openDocument.closing &&
    !openDocument.sessionEnded &&
    openDocument.sync.connection === 'connected' &&
    openDocument.get(snapshot.markupId) !== undefined
  ) {
    return applyViaOpenReviewDocument(openDocument, snapshot, action, ctx.actorName ?? '', ctx.statuses, {
      onWaiting,
      onQueued,
      settleTimeoutMs,
    });
  }

  let built: RetryableOps;
  if (retryOps) {
    built = retryOps;
  } else {
    switch (action.kind) {
      case 'subject':
        built = buildMarkupFieldOp(snapshot, 'subject', action.value, opts);
        break;
      case 'comment':
        built = buildMarkupFieldOp(snapshot, commentFieldForEntry(snapshot), action.value, opts);
        break;
      case 'status':
        built = buildStatusOps(ctx, snapshot, action.statusId, opts, allEntries);
        break;
      case 'tick':
        built = buildTickOps(ctx, snapshot, action.checked, opts, allEntries);
        break;
      case 'replyAdd':
        built = buildAddReplyOps(ctx, snapshot, action.replyId, action.text, action.parentId ?? null, opts, allEntries);
        break;
      case 'replyEdit':
        built = buildEditReplyOp(ctx.projectId, action.reply, action.text, opts);
        break;
      case 'replyDelete':
        built = buildDeleteReplyOp(ctx.projectId, action.replyId, opts);
        break;
    }
  }

  if (built.ops.length === 0) {
    return { ok: true };
  }

  try {
    const res = await submitStreamOps(ctx.projectId, built.streamId, built.ops, fetchImpl);
    if (!res.ok) return classifyStreamOpsFailure(res);
    return {
      ok: true,
      ...(built.createdIssueId ? { createdIssueId: built.createdIssueId } : {}),
      ...(action.kind === 'replyAdd' ? { createdReplyId: action.replyId } : {}),
    };
  } catch (err) {
    if (err instanceof ServerClientError) {
      if (err.status === 401) {
        return { ok: false, kind: 'auth', message: msg('Your session has expired. Please sign in again.') };
      }
      if (err.status === 403 || err.status === 404) {
        return { ok: false, kind: 'forbidden', message: msg('Project not found or you no longer have access.') };
      }
      return { ok: false, kind: 'error', message: msg('Could not save change ({code}).', { code: err.code }) };
    }
    // Network / lost-answer failure: keep the exact ops so retrying reuses the same opIds.
    return {
      ok: false,
      kind: 'offline',
      message: msg('Could not reach the server. Check your connection and try again.'),
      retryOps: built,
    };
  }
}

/**
 * Applies a confirmed edit to the in-memory `ProjectRegisterData` right away so the UI and any
 * immediate Excel/PDF export reflect the new value before the background refresh arrives.
 */
export function applyConfirmedEditToRegister(
  register: ProjectRegisterData,
  markupId: string,
  action: RegisterEditAction,
  meta: { createdIssueId?: string; actorId?: string; actorName?: string; now?: number } = {},
): ProjectRegisterData {
  const now = meta.now ?? Date.now();
  const entries = register.entries.map((entry) => {
    if (entry.markupId !== markupId) return entry;
    const versions = entry.versions ?? { comment: 0, text: 0, subject: 0, checked: 0 };
    switch (action.kind) {
      case 'subject':
        return {
          ...entry,
          subject: action.value.trim(),
          modifiedAt: now,
          versions: { ...versions, subject: versions.subject + 1 },
        };
      case 'comment': {
        const field = commentFieldForEntry(entry);
        return {
          ...entry,
          [field]: action.value,
          modifiedAt: now,
          versions: { ...versions, [field]: versions[field] + 1 },
        };
      }
      case 'status': {
        const closedDef = register.statuses.find((s) => s.id === action.statusId)?.category === 'closed';
        return {
          ...entry,
          issueId: entry.issueId ?? meta.createdIssueId ?? entry.issueId,
          statusId: action.statusId,
          modifiedAt: now,
          ...(closedDef
            ? {
                closedById: meta.actorId ?? entry.closedById,
                closedByName: meta.actorName ?? entry.closedByName,
                closedAt: now,
                revisionCheckedId: entry.revisionId,
                revisionCheckedLabel: entry.revisionLabel,
              }
            : {
                closedById: null,
                closedByName: null,
                closedAt: null,
                revisionCheckedId: null,
                revisionCheckedLabel: null,
              }),
        };
      }
      case 'tick': {
        const closed = action.checked && register.rules?.tickCloses ? closedByTick(register.statuses, entry.statusId) : null;
        return {
          ...entry,
          issueId: entry.issueId ?? meta.createdIssueId ?? entry.issueId,
          statusId: closed ?? (entry.statusId === 'none' ? firstOpenStatusId(register.statuses) : entry.statusId),
          checked: action.checked,
          modifiedAt: now,
          versions: { ...versions, checked: versions.checked + 1 },
          ...(closed
            ? {
                closedById: meta.actorId ?? entry.closedById,
                closedByName: meta.actorName ?? entry.closedByName,
                closedAt: now,
                revisionCheckedId: entry.revisionId,
                revisionCheckedLabel: entry.revisionLabel,
              }
            : {}),
        };
      }
      case 'replyAdd': {
        const nextReply: ProjectRegisterReply = {
          id: action.replyId,
          authorId: meta.actorId ?? register.actorId ?? '',
          authorName: meta.actorName ?? '',
          text: action.text,
          createdAt: now,
          parentId: action.parentId ?? null,
          kind: 'reply',
          bodyVersion: 1,
          canEdit: true,
          canDelete: true,
        };
        return {
          ...entry,
          issueId: entry.issueId ?? meta.createdIssueId ?? entry.issueId,
          statusId: entry.statusId === 'none' ? firstOpenStatusId(register.statuses) : entry.statusId,
          replies: [...entry.replies, nextReply],
        };
      }
      case 'replyEdit':
        return {
          ...entry,
          replies: entry.replies.map((r) =>
            r.id === action.reply.id
              ? { ...r, text: action.text, bodyVersion: (r.bodyVersion ?? 0) + 1 }
              : r,
          ),
        };
      case 'replyDelete':
        return {
          ...entry,
          replies: entry.replies.filter((r) => r.id !== action.replyId),
        };
    }
  });
  return { ...register, entries };
}

/**
 * Filters register entries while keeping rows in `pinnedMarkupIds` (rows currently being edited or
 * showing a conflict) in view and in their stable position, even if a live refresh or the edit
 * itself makes them no longer match the active filter.
 */
export function filterRegisterEntriesWithPinned(
  entries: readonly ProjectRegisterEntry[],
  filter: RegisterFilter,
  statuses: readonly StatusDef[],
  pinnedMarkupIds: ReadonlySet<string>,
  pinnedOrder?: readonly string[],
): ProjectRegisterEntry[] {
  const matched = filterRegisterEntries(entries, filter, statuses);
  if (pinnedMarkupIds.size === 0) return matched;
  const matchedIds = new Set(matched.map((e) => e.markupId));
  const entryById = new Map(entries.map((e) => [e.markupId, e]));

  if (pinnedOrder && pinnedOrder.length > 0) {
    const out: ProjectRegisterEntry[] = [];
    const placed = new Set<string>();
    const pinnedAtIndex = new Map<number, ProjectRegisterEntry>();
    pinnedOrder.forEach((id, idx) => {
      if (pinnedMarkupIds.has(id) && !matchedIds.has(id)) {
        const entry = entryById.get(id);
        if (entry) pinnedAtIndex.set(idx, entry);
      }
    });
    let mIdx = 0;
    const total = matched.length + pinnedAtIndex.size;
    for (let slot = 0; slot < total; slot++) {
      const pinned = pinnedAtIndex.get(slot);
      if (pinned && !placed.has(pinned.markupId)) {
        out.push(pinned);
        placed.add(pinned.markupId);
        continue;
      }
      while (mIdx < matched.length && placed.has(matched[mIdx]!.markupId)) mIdx++;
      if (mIdx < matched.length) {
        const item = matched[mIdx++]!;
        out.push(item);
        placed.add(item.markupId);
      }
    }
    for (const entry of pinnedAtIndex.values()) {
      if (!placed.has(entry.markupId)) {
        out.push(entry);
        placed.add(entry.markupId);
      }
    }
    for (const id of pinnedMarkupIds) {
      if (!placed.has(id)) {
        const entry = entryById.get(id);
        if (entry) out.push(entry);
      }
    }
    return out;
  }

  const extra = entries.filter((e) => pinnedMarkupIds.has(e.markupId) && !matchedIds.has(e.markupId));
  return extra.length ? [...matched, ...extra] : matched;
}

export interface RunBulkActionParams {
  ctx: RegisterEditContext;
  entries: readonly ProjectRegisterEntry[];
  allEntries?: readonly ProjectRegisterEntry[];
  action: { kind: 'status'; statusId: string } | { kind: 'tick'; checked: boolean };
  offline: boolean;
  fetchImpl: FetchLike;
  getOpenReviewDocument?: (documentId: string) => ReviewDocument | null;
  opts?: OpBuildOptions;
}

/**
 * Applies a single status or tick value across multiple selected register rows, reporting how many
 * changed, how many already matched, and which rows could not be updated with the reason for each.
 * Multiple selected markups belonging to the same group share one issue and never raise duplicates.
 */
export async function runBulkRegisterAction(params: RunBulkActionParams): Promise<BulkEditSummary> {
  const { ctx, entries, allEntries, action, offline, fetchImpl, getOpenReviewDocument, opts } = params;
  const fullList = allEntries ?? entries;
  let changed = 0;
  let unchanged = 0;
  const failed: BulkEditItemFailure[] = [];
  // Track groups and issues already handled in this bulk run so grouped markups never raise a second issue.
  const handledIssues = new Set<string>();
  const handledGroups = new Set<string>();

  for (const entry of entries) {
    const label = entry.issueId !== null ? registerIssueLabel(entry) : entry.subject || entry.documentNumber || entry.markupId.slice(0, 8);
    const groupKey = entry.groupId ? `${entry.documentId}:${entry.groupId}` : null;
    if ((entry.issueId && handledIssues.has(entry.issueId)) || (groupKey && handledGroups.has(groupKey))) {
      unchanged += 1;
      continue;
    }
    if (action.kind === 'status' && entry.statusId === action.statusId) {
      unchanged += 1;
      continue;
    }
    if (action.kind === 'tick' && entry.checked === action.checked) {
      unchanged += 1;
      continue;
    }
    if (offline) {
      failed.push({ markupId: entry.markupId, label, reason: denyCodeMessage(undefined, true) });
      continue;
    }
    if (!ctx.scopeId) {
      failed.push({ markupId: entry.markupId, label, reason: denyCodeMessage(undefined, false, true) });
      continue;
    }
    // Fast pre-check against server-evaluated permissions for a specific reason.
    if (action.kind === 'status' && entry.permissions) {
      if (!entry.permissions.allowedStatuses.includes(action.statusId)) {
        const targetDef = ctx.statuses.find((s) => s.id === action.statusId);
        const code = targetDef?.category === 'closed' ? entry.permissions.closeReason : entry.permissions.changeStatusReason;
        failed.push({ markupId: entry.markupId, label, reason: denyCodeMessage(code, false, false, ctx.rules) });
        continue;
      }
    }
    if (action.kind === 'tick' && entry.permissions && !entry.permissions.tick) {
      failed.push({ markupId: entry.markupId, label, reason: denyCodeMessage(entry.permissions.tickReason, false, false, ctx.rules) });
      continue;
    }

    const res = await executeRegisterEdit({
      ctx,
      entry,
      allEntries: fullList,
      action,
      offline,
      fetchImpl,
      openDocument: getOpenReviewDocument?.(entry.documentId) ?? null,
      opts,
    });
    if (res.ok) {
      changed += 1;
      if (entry.issueId) handledIssues.add(entry.issueId);
      if (res.createdIssueId) handledIssues.add(res.createdIssueId);
      if (groupKey) handledGroups.add(groupKey);
    } else {
      failed.push({ markupId: entry.markupId, label, reason: res.message });
    }
  }

  return { changed, unchanged, failed };
}
