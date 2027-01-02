import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION, type ItemKind, type Operation } from '@nb/ops';
import {
  authorizeAction,
  findActiveMember,
  itemKey,
  metaOf,
  visibleVersionForMember,
  type CheckingState,
  type PolicyContext,
  type PolicyDenyReason,
} from '@nb/policy';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Broadcaster, StreamEvent } from './broadcaster.ts';
import {
  CHECK_DELETE_EVENT,
  CHECK_EDIT_EVENT,
  isCheckerEditableState,
  isReleasedAcrossWall,
  loadCheckerEvents,
  MAX_CHECKER_TEXT_LENGTH,
  type CheckerContent,
  type CheckerEditField,
  type CheckerEventType,
  type CheckerHistoryEntry,
} from './checkerEvents.ts';
import type { Database } from './db.ts';
import {
  loadActiveLaneRecipient,
  recordAndDispatchNotifications,
  type NotificationDispatchDeps,
} from './notificationStore.ts';
import { lockStreams, type StreamLock } from './pipeline.ts';
import {
  buildPolicyStateForItems,
  formatDeny,
  lockItemRow,
  MAX_RETURN_NOTE_LENGTH,
  resolveScopeContext,
  updateItemCheckingColumns,
  type LoadedItemData,
  type WorkflowError,
} from './releaseStore.ts';

/*
 * A checker's edit or delete of an item before it is released, and what the item's author is told
 * about it.
 *
 * - An edit never changes who raised the item and never rewrites the version the author made: the
 *   original stays in `item_versions` at its own revision, and the reworded item is a new revision.
 * - A delete is soft: the row stays, flagged deleted at a new revision, so the author can be told it
 *   was removed.
 * - Both are recorded as audit events on the item's stream with no `item_kind`/`version_rev`, which
 *   hides them from row-level security; they are read back only by `readCheckerHistory`, which
 *   refuses anyone outside the item's author and originating lane.
 * - Both also append an ordinary patch or delete operation for the new revision, so open clients of
 *   those who may see it get the change over sync. It holds the new state only: not what the item
 *   said before, not the note and not the checker.
 * - Nothing here reaches a lane the item is released to: only checkers of the originating lane may
 *   act, and only before release.
 */

export type CheckerItemKind = 'issue' | 'markup' | 'response';

export const CHECKER_ITEM_KINDS: readonly CheckerItemKind[] = ['issue', 'markup', 'response'];

export const isCheckerItemKind = (value: unknown): value is CheckerItemKind =>
  typeof value === 'string' && (CHECKER_ITEM_KINDS as readonly string[]).includes(value);

/** The field of each kind of item a checker may reword. */
export const EDIT_FIELD_OF_KIND: Readonly<Record<CheckerItemKind, CheckerEditField>> = {
  issue: 'title',
  markup: 'text',
  response: 'body',
};

/** Where on a markup its words live, in the order the register reads them. */
const MARKUP_TEXT_FIELDS = ['comment', 'text', 'subject', 'label'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type ParsedPatch = { ok: true; field: CheckerEditField; value: string } | { ok: false; detail: string };

/** The wording change a request asks for: only the field of the item's own kind, and nothing else. */
export function parseCheckerPatch(kind: CheckerItemKind, raw: unknown): ParsedPatch {
  if (!isRecord(raw)) return { ok: false, detail: 'patch must be an object' };
  const field = EDIT_FIELD_OF_KIND[kind];
  for (const key of Object.keys(raw)) {
    if (key !== field) return { ok: false, detail: `A ${kind} can only be changed through "${field}"` };
  }
  const value = raw[field];
  if (typeof value !== 'string') return { ok: false, detail: `patch.${field} must be a string` };
  if (value.length > MAX_CHECKER_TEXT_LENGTH) return { ok: false, detail: `patch.${field} is too long` };
  if (kind !== 'markup' && value.trim().length === 0) return { ok: false, detail: `patch.${field} must not be empty` };
  return { ok: true, field, value };
}

/** The note a checker may leave with a change: trimmed, empty when none, or a refusal when too long. */
export function parseCheckerNote(raw: unknown): { ok: true; note: string | null } | { ok: false; detail: string } {
  if (raw === undefined || raw === null) return { ok: true, note: null };
  if (typeof raw !== 'string') return { ok: false, detail: 'note must be a string' };
  const trimmed = raw.trim();
  if (trimmed.length > MAX_RETURN_NOTE_LENGTH) return { ok: false, detail: 'note is too long' };
  return { ok: true, note: trimmed.length > 0 ? trimmed : null };
}

function markupTextField(content: Record<string, unknown>): (typeof MARKUP_TEXT_FIELDS)[number] {
  for (const field of MARKUP_TEXT_FIELDS) {
    const value = content[field];
    if (typeof value === 'string' && value.trim()) return field;
  }
  return 'comment';
}

/** The words of an item as a checker sees them, keyed by the request's field name. */
export function wordingOf(kind: CheckerItemKind, record: Record<string, unknown>, rowTitle = ''): CheckerContent {
  if (kind === 'issue') return { title: typeof record.title === 'string' ? record.title : rowTitle };
  if (kind === 'response') return { body: typeof record.body === 'string' ? record.body : '' };
  const content = isRecord(record.content) ? record.content : {};
  const value = content[markupTextField(content)];
  return { text: typeof value === 'string' ? value : '' };
}

function bumpGroup(record: Record<string, unknown>, group: string, opId: string): Record<string, unknown> {
  const versions = isRecord(record.versions) ? { ...record.versions } : {};
  const current = isRecord(versions[group]) && typeof versions[group].v === 'number' ? versions[group].v : 0;
  return { ...versions, [group]: { v: current + 1, op: opId } };
}

/**
 * The record with its words changed to `value`, one revision on, with the field's version bumped so
 * an author's later change made against the old wording is told it conflicts rather than
 * overwriting the checker's. Owner, raiser and every other field are carried over untouched.
 */
export function applyWordingEdit(
  kind: CheckerItemKind,
  record: Record<string, unknown>,
  value: string,
  input: { newRev: number; opId: string; now: number },
): Record<string, unknown> {
  const stamp = { rev: input.newRev, modifiedAt: input.now };
  if (kind === 'issue') {
    return { ...record, title: value, ...stamp, versions: bumpGroup(record, 'title', input.opId) };
  }
  if (kind === 'response') {
    return { ...record, body: value, ...stamp, versions: bumpGroup(record, 'body', input.opId) };
  }
  const content = isRecord(record.content) ? { ...record.content } : {};
  const field = markupTextField(content);
  content[field] = value;
  return { ...record, content, ...stamp, versions: bumpGroup(record, field, input.opId) };
}

export function denyToError(reason: PolicyDenyReason): WorkflowError {
  const formatted = formatDeny(reason);
  const status = reason.code === 'not_found' || reason.code === 'not_member' ? 404 : reason.code === 'forbidden' ? 403 : 409;
  return {
    ok: false,
    status,
    code: formatted.error === 'not_member' ? 'not_found' : formatted.error,
    ...(status !== 404 && formatted.detail ? { detail: formatted.detail } : {}),
  };
}

type TrxOrDb = Kysely<Database> | Transaction<Database>;

async function nameOf(db: TrxOrDb, userId: string): Promise<string> {
  const row = await db.selectFrom('users').select('name').where('id', '=', userId).executeTakeFirst();
  return row?.name ?? '';
}

async function readRawRow(
  trx: Transaction<Database>,
  kind: CheckerItemKind,
  id: string,
): Promise<{ record: Record<string, unknown>; title: string } | null> {
  if (kind === 'issue') {
    const row = await trx.selectFrom('issues').select(['record_json', 'title']).where('id', '=', id).executeTakeFirst();
    return row ? { record: isRecord(row.record_json) ? { ...row.record_json } : {}, title: row.title } : null;
  }
  if (kind === 'markup') {
    const row = await trx.selectFrom('markups').select('record_json').where('id', '=', id).executeTakeFirst();
    return row ? { record: isRecord(row.record_json) ? { ...row.record_json } : {}, title: '' } : null;
  }
  const row = await trx.selectFrom('responses').select('record_json').where('id', '=', id).executeTakeFirst();
  return row ? { record: isRecord(row.record_json) ? { ...row.record_json } : {}, title: '' } : null;
}

async function writeRow(
  trx: Transaction<Database>,
  kind: CheckerItemKind,
  id: string,
  values: { rev: number; record: Record<string, unknown>; title?: string; deleted?: boolean },
  now: Date,
): Promise<void> {
  const common = {
    rev: values.rev,
    record_json: sql`${JSON.stringify(values.record)}::jsonb` as unknown as never,
    updated_at: now,
    ...(values.deleted !== undefined ? { deleted: values.deleted } : {}),
  };
  if (kind === 'issue') {
    await trx
      .updateTable('issues')
      .set({ ...common, ...(values.title !== undefined ? { title: values.title } : {}) })
      .where('id', '=', id)
      .execute();
  } else if (kind === 'markup') {
    await trx.updateTable('markups').set(common).where('id', '=', id).execute();
  } else {
    await trx.updateTable('responses').set(common).where('id', '=', id).execute();
  }
}

async function insertVersion(
  trx: Transaction<Database>,
  input: {
    kind: CheckerItemKind;
    loaded: LoadedItemData;
    projectId: string;
    scopeId: string;
    rev: number;
    record: Record<string, unknown>;
    opId: string | null;
    now: Date;
  },
): Promise<void> {
  await trx
    .insertInto('item_versions')
    .values({
      item_kind: input.kind,
      item_id: input.loaded.id,
      version_rev: input.rev,
      project_id: input.projectId,
      scope_id: input.scopeId,
      origin_lane_id: input.loaded.originLaneId,
      edited_in_lane_id: null,
      // Who raised it never changes: the reworded revision still names its first author.
      author_user_id: input.loaded.ownerUserId,
      author_party_id: input.loaded.ownerPartyId,
      record_json: sql`${JSON.stringify(input.record)}::jsonb` as unknown as never,
      op_id: input.opId,
      client_time: null,
      received_at: input.now,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/** Lets everyone who could see revision `from` of the item see revision `to`, and the author always. */
async function carryDraftAccess(
  trx: Transaction<Database>,
  kind: CheckerItemKind,
  loaded: LoadedItemData,
  from: number,
  to: number,
): Promise<void> {
  await sql`
    INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
    SELECT item_kind, item_id, ${to}::int, subject_kind, subject_id
    FROM item_draft_access
    WHERE item_kind = ${kind} AND item_id = ${loaded.id} AND version_rev = ${from}
    ON CONFLICT DO NOTHING`.execute(trx);
  await sql`
    INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id)
    SELECT item_kind, item_id, ${to}::int, lane_id, kind, owner_party_id
    FROM item_access
    WHERE item_kind = ${kind} AND item_id = ${loaded.id} AND version_rev = ${from} AND kind = 'internal'
    ON CONFLICT DO NOTHING`.execute(trx);
  await trx
    .insertInto('item_draft_access')
    .values({ item_kind: kind, item_id: loaded.id, version_rev: to, subject_kind: 'user', subject_id: loaded.ownerUserId })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/** Appends one event to the item's stream and returns the position it took. */
async function appendToItemStream(
  trx: Transaction<Database>,
  input: {
    loaded: LoadedItemData;
    kind: CheckerItemKind;
    projectId: string;
    actorUserId: string;
    type: string;
    opId: string;
    payload: unknown;
    /** The revision row-level security checks a reader against; null hides the event from all of them. */
    readableRev: number | null;
    now: Date;
  },
): Promise<number> {
  const streamId = input.loaded.streamId;
  await trx
    .insertInto('streams')
    .values({
      id: streamId,
      kind: input.kind === 'markup' ? 'document' : 'project',
      seq: '0',
      project_id: input.projectId,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const updated = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: input.now })
    .where('id', '=', streamId)
    .returning('seq')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('events')
    .values({
      stream_id: streamId,
      seq: updated.seq,
      op_id: input.opId,
      actor_id: input.actorUserId,
      op_type: input.type,
      entity_id: input.loaded.id,
      payload_json: sql`${JSON.stringify(input.payload)}::jsonb` as unknown as never,
      received_at: input.now,
      client_time: null,
      item_kind: input.readableRev === null ? null : input.kind,
      version_rev: input.readableRev,
      lane_id: input.loaded.originLaneId,
    })
    .execute();
  return Number(updated.seq);
}

/**
 * Appends the audit record of the change. It carries no `item_kind` or `version_rev`, so no
 * row-level-security reader (the sync feed, the history panel) can ever be handed it.
 */
async function appendCheckerEvent(
  trx: Transaction<Database>,
  input: {
    loaded: LoadedItemData;
    kind: CheckerItemKind;
    projectId: string;
    actorUserId: string;
    type: CheckerEventType;
    payload: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await appendToItemStream(trx, { ...input, opId: randomUUID(), readableRev: null });
}

/**
 * Appends the change as the operation a client would have sent to make it, readable by whoever may
 * see the new revision. It is recorded under the item's author, because the sync feed and the history
 * panel name an event's actor to every reader of that revision, which may later include a lane the
 * item is released to.
 */
async function appendReaderEvent(
  trx: Transaction<Database>,
  input: { loaded: LoadedItemData; kind: CheckerItemKind; projectId: string; op: Operation; newRev: number; now: Date },
): Promise<StreamEvent> {
  const { loaded, op, now } = input;
  const seq = await appendToItemStream(trx, {
    loaded,
    kind: input.kind,
    projectId: input.projectId,
    actorUserId: loaded.ownerUserId,
    type: op.type,
    opId: op.opId,
    payload: op,
    readableRev: input.newRev,
    now,
  });
  return {
    streamId: loaded.streamId,
    seq,
    opId: op.opId,
    actorId: loaded.ownerUserId,
    opType: op.type,
    entityId: loaded.id,
    op,
    receivedAt: now.toISOString(),
  };
}

/** The patch that rewords `record` to `value`, based on the version the wording is at now. */
export function checkerPatchOp(
  kind: CheckerItemKind,
  record: Record<string, unknown>,
  value: string,
  envelope: { opId: string; streamId: string; entityId: string },
): Operation {
  const content = isRecord(record.content) ? record.content : {};
  const field = kind === 'issue' ? 'title' : kind === 'response' ? 'body' : markupTextField(content);
  const versions = isRecord(record.versions) ? record.versions : {};
  const version = versions[field];
  const base = { ...envelope, schemaVersion: PROTOCOL_VERSION, basedOn: { [field]: isRecord(version) && typeof version.v === 'number' ? version.v : 0 } };
  if (kind === 'issue') return { ...base, type: 'issue.patch', payload: { title: value } };
  if (kind === 'response') return { ...base, type: 'response.patch', payload: { body: value } };
  return { ...base, type: 'markup.patch', payload: { set: { [field]: value } } };
}

interface CheckerTarget {
  kind: CheckerItemKind;
  id: string;
}

/**
 * Runs `act` for an item a checker may act on, under its row lock, or says why they may not: not
 * found for what they cannot see, forbidden for what they may see but not touch, and a conflict for
 * an item that is already deleted, already released across a wall or no longer in checking.
 */
async function withCheckableItem<T>(
  db: Kysely<Database>,
  input: { projectId: string; scopeId?: string; actorUserId: string; gateId?: string; action: 'check.edit' | 'check.delete'; item: CheckerTarget; expectedRev?: number },
  act: (trx: Transaction<Database>, found: { loaded: LoadedItemData; projectId: string; scopeId: string; actorName: string; now: Date }) => Promise<T>,
): Promise<{ ok: true; value: T } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;
  const { item } = input;

  // Which stream the item's writes go through is fixed for its life (a markup never moves document),
  // so it can be read before locking: the same order `pipeline.ts` takes, streams first, then the row.
  const streamLocks: StreamLock[] =
    item.kind === 'markup'
      ? await db
          .selectFrom('markups')
          .select('stream_id')
          .where('id', '=', item.id)
          .executeTakeFirst()
          .then((row): StreamLock[] => (row ? [{ id: row.stream_id, kind: 'document' }] : []))
      : [{ id: input.projectId, kind: 'project' }];

  const run = async (trx: Transaction<Database>): Promise<{ ok: true; value: T } | WorkflowError> => {
    const now = new Date();
    if (streamLocks.length > 0) await lockStreams(trx, streamLocks);
    await lockItemRow(trx, item.kind as ItemKind, item.id);

    const { state, loadedItems } = await buildPolicyStateForItems(trx, ctx, [item], { includeDeleted: true });
    const meta = metaOf(state, item.kind, item.id);
    const loaded = loadedItems.get(itemKey(item.kind, item.id));
    if (!meta || !loaded) return { ok: false, status: 404, code: 'not_found' };

    const policyCtx: PolicyContext = { actorUserId: input.actorUserId, project: ctx.project, process: ctx.process, state };
    const decision = authorizeAction(
      {
        type: input.action,
        itemKind: item.kind,
        itemId: item.id,
        // Passed on as given: policy refuses a gate for an internal check, so a made-up one is an error.
        ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
      },
      policyCtx,
    );
    if (!decision.ok) {
      const refused = decision.reason.code === 'forbidden' ? decision.reason.action : null;
      // A checker stopped by "Only the author" is told that, not that they are no checker.
      if (ctx.process.onlyAuthorMayEdit && (refused === 'comment.edit' || refused === 'comment.delete')) return { ok: false, status: 403, code: 'only_author' };
      return denyToError(decision.reason);
    }

    // The caller may see the item and is a checker for it; what follows is the state it is in.
    if (loaded.deleted) return { ok: false, status: 409, code: 'invalid_state', detail: 'The item is already deleted' };
    if (isReleasedAcrossWall(meta)) {
      return { ok: false, status: 409, code: 'invalid_state', detail: 'The item has been released; a checker can change it only before release' };
    }
    if (!isCheckerEditableState(meta.checkingState)) {
      return { ok: false, status: 409, code: 'invalid_state', detail: `The item is "${meta.checkingState}" and can no longer be changed by a checker` };
    }
    if (input.expectedRev !== undefined && input.expectedRev !== loaded.rev) {
      return { ok: false, status: 409, code: 'rev_mismatch', detail: `Expected revision ${input.expectedRev} but the item is at revision ${loaded.rev}` };
    }

    const actorName = await nameOf(trx, input.actorUserId);
    const value = await act(trx, { loaded, projectId: input.projectId, scopeId: ctx.loaded.scope.id, actorName, now });
    return { ok: true, value };
  };

  try {
    return await db.transaction().execute(run);
  } catch (err) {
    // Lost a lock race the ordering above cannot rule out: nothing was written, so ask to try again.
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === '40P01' || code === '40001') {
      return { ok: false, status: 409, code: 'retry', detail: 'The item changed at the same moment; try again' };
    }
    throw err;
  }
}

export interface CheckerEditResult {
  itemKind: CheckerItemKind;
  itemId: string;
  prevRev: number;
  newRev: number;
  checkingState: CheckingState;
}

export async function checkerEditItem(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    itemKind: CheckerItemKind;
    itemId: string;
    gateId?: string;
    patch: { field: CheckerEditField; value: string };
    note: string | null;
    expectedRev?: number;
    notifications?: NotificationDispatchDeps;
    broadcaster?: Broadcaster;
  },
): Promise<{ ok: true; result: CheckerEditResult } | WorkflowError> {
  const kind = input.itemKind;
  const appended: StreamEvent[] = [];
  let pendingNotify: {
    projectId: string;
    scopeId: string;
    originLaneId: string;
    ownerUserId: string;
    issueNumber: number | null;
  } | null = null;

  const outcome = await withCheckableItem(
    db,
    {
      projectId: input.projectId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      actorUserId: input.actorUserId,
      ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
      action: 'check.edit',
      item: { kind, id: input.itemId },
      ...(input.expectedRev !== undefined ? { expectedRev: input.expectedRev } : {}),
    },
    async (trx, { loaded, projectId, scopeId, actorName, now }): Promise<CheckerEditResult | WorkflowError> => {
      const raw = await readRawRow(trx, kind, loaded.id);
      if (!raw) return { ok: false, status: 404, code: 'not_found' };

      const prevRev = loaded.rev;
      const newRev = prevRev + 1;
      const opId = randomUUID();
      const before = wordingOf(kind, loaded.record, loaded.title);
      const previous = Object.values(before)[0] ?? '';
      if (previous === input.patch.value) {
        return { ok: false, status: 400, code: 'invalid_request', detail: 'The wording is unchanged' };
      }

      const edit = { newRev, opId, now: now.getTime() };
      const original = { ...loaded.record, rev: prevRev, ...(kind === 'issue' ? { title: before.title } : {}) };
      const reworded = applyWordingEdit(kind, loaded.record, input.patch.value, edit);
      const stored = applyWordingEdit(kind, raw.record, input.patch.value, edit);
      const after: CheckerContent = { [input.patch.field]: input.patch.value };

      // The author's own version is kept first, at its own revision, before the row moves on.
      await insertVersion(trx, { kind, loaded, projectId, scopeId, rev: prevRev, record: original, opId: null, now });
      await writeRow(
        trx,
        kind,
        loaded.id,
        { rev: newRev, record: stored, ...(kind === 'issue' ? { title: input.patch.value } : {}) },
        now,
      );
      await insertVersion(trx, { kind, loaded, projectId, scopeId, rev: newRev, record: reworded, opId, now });
      await carryDraftAccess(trx, kind, loaded, prevRev, newRev);

      // A new wording needs approving again.
      let checkingState: CheckingState = loaded.checkingState;
      if (loaded.checkingState === 'approved') {
        checkingState = 'submitted';
        await updateItemCheckingColumns(trx, kind, loaded.id, { checking_state: 'submitted', approved_rev: null }, now);
      }

      await appendCheckerEvent(trx, {
        loaded,
        kind,
        projectId,
        actorUserId: input.actorUserId,
        type: CHECK_EDIT_EVENT,
        payload: {
          type: CHECK_EDIT_EVENT,
          itemKind: kind,
          itemId: loaded.id,
          prevRev,
          newRev,
          before,
          after,
          editedBy: { id: input.actorUserId, name: actorName },
          note: input.note,
        },
        now,
      });
      const op = checkerPatchOp(kind, raw.record, input.patch.value, { opId, streamId: loaded.streamId, entityId: loaded.id });
      appended.push(await appendReaderEvent(trx, { loaded, kind, projectId, op, newRev, now }));

      pendingNotify = {
        projectId,
        scopeId,
        originLaneId: loaded.originLaneId,
        ownerUserId: loaded.ownerUserId,
        issueNumber: loaded.issueNumber,
      };

      return { itemKind: kind, itemId: loaded.id, prevRev, newRev, checkingState };
    },
  );
  if (!outcome.ok) return outcome;
  if ('ok' in outcome.value) return outcome.value;
  for (const event of appended) input.broadcaster?.publish(event);

  if (pendingNotify) {
    const info = pendingNotify as {
      projectId: string;
      scopeId: string;
      originLaneId: string;
      ownerUserId: string;
      issueNumber: number | null;
    };
    if (info.ownerUserId !== input.actorUserId) {
      try {
        const recipient = await loadActiveLaneRecipient(db, info.projectId, info.originLaneId, info.ownerUserId);
        if (recipient) {
          const label =
            kind === 'issue'
              ? info.issueNumber !== null
                ? `Issue #${info.issueNumber}`
                : 'Issue'
              : kind === 'markup'
                ? 'Markup'
                : 'Response';
          await recordAndDispatchNotifications(
            db,
            [recipient],
            {
              projectId: info.projectId,
              scopeId: info.scopeId,
              laneId: info.originLaneId,
              kind: 'checker_edited',
              itemKind: kind,
              itemId: outcome.value.itemId,
              title: `${label} edited by checker`,
              body: input.note
                ? `${label} wording was updated by a checker: ${input.note}`
                : `${label} wording was updated by a checker.`,
            },
            input.notifications,
          );
        }
      } catch (err) {
        input.notifications?.logger?.warn({ err, itemId: outcome.value.itemId }, 'Failed to dispatch checker edit notification');
      }
    }
  }

  return { ok: true, result: outcome.value };
}

export interface CheckerDeleteResult {
  itemKind: CheckerItemKind;
  itemId: string;
  deleted: true;
}

export async function checkerDeleteItem(
  db: Kysely<Database>,
  input: {
    projectId: string;
    scopeId?: string;
    actorUserId: string;
    itemKind: CheckerItemKind;
    itemId: string;
    gateId?: string;
    note: string | null;
    expectedRev?: number;
    notifications?: NotificationDispatchDeps;
    broadcaster?: Broadcaster;
  },
): Promise<{ ok: true; result: CheckerDeleteResult } | WorkflowError> {
  const kind = input.itemKind;
  const appended: StreamEvent[] = [];
  let pendingNotify: {
    projectId: string;
    scopeId: string;
    originLaneId: string;
    ownerUserId: string;
    issueNumber: number | null;
  } | null = null;

  const outcome = await withCheckableItem(
    db,
    {
      projectId: input.projectId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      actorUserId: input.actorUserId,
      ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
      action: 'check.delete',
      item: { kind, id: input.itemId },
      ...(input.expectedRev !== undefined ? { expectedRev: input.expectedRev } : {}),
    },
    async (trx, { loaded, projectId, scopeId, actorName, now }): Promise<CheckerDeleteResult | WorkflowError> => {
      const raw = await readRawRow(trx, kind, loaded.id);
      if (!raw) return { ok: false, status: 404, code: 'not_found' };

      const prevRev = loaded.rev;
      const newRev = prevRev + 1;
      const opId = randomUUID();
      const original = wordingOf(kind, loaded.record, loaded.title);
      const authored = { ...loaded.record, ...(kind === 'issue' ? { title: original.title } : {}) };
      // `versions.deleted` moves on so a delete or restore made against the old state conflicts.
      const removal = { rev: newRev, versions: bumpGroup(raw.record, 'deleted', opId), deleted: true, modifiedAt: now.getTime() };

      // The wording as the author left it is kept at its revision; the deletion is a new one.
      await insertVersion(trx, { kind, loaded, projectId, scopeId, rev: prevRev, record: { ...authored, rev: prevRev, deleted: false }, opId: null, now });
      await writeRow(
        trx,
        kind,
        loaded.id,
        {
          rev: newRev,
          // `checkerDeleted` is what `pipeline.ts` reads to refuse any restore of this item.
          record: { ...raw.record, ...removal, checkerDeleted: { by: input.actorUserId, at: now.toISOString() } },
          deleted: true,
        },
        now,
      );
      await insertVersion(trx, { kind, loaded, projectId, scopeId, rev: newRev, record: { ...authored, ...removal }, opId, now });
      await carryDraftAccess(trx, kind, loaded, prevRev, newRev);

      await appendCheckerEvent(trx, {
        loaded,
        kind,
        projectId,
        actorUserId: input.actorUserId,
        type: CHECK_DELETE_EVENT,
        payload: {
          type: CHECK_DELETE_EVENT,
          itemKind: kind,
          itemId: loaded.id,
          prevRev,
          original,
          deletedBy: { id: input.actorUserId, name: actorName },
          note: input.note,
        },
        now,
      });
      const op: Operation = { opId, schemaVersion: PROTOCOL_VERSION, streamId: loaded.streamId, type: `${kind}.delete`, entityId: loaded.id, payload: {} };
      appended.push(await appendReaderEvent(trx, { loaded, kind, projectId, op, newRev, now }));

      pendingNotify = {
        projectId,
        scopeId,
        originLaneId: loaded.originLaneId,
        ownerUserId: loaded.ownerUserId,
        issueNumber: loaded.issueNumber,
      };

      return { itemKind: kind, itemId: loaded.id, deleted: true };
    },
  );
  if (!outcome.ok) return outcome;
  if ('ok' in outcome.value) return outcome.value;
  for (const event of appended) input.broadcaster?.publish(event);

  if (pendingNotify) {
    const info = pendingNotify as {
      projectId: string;
      scopeId: string;
      originLaneId: string;
      ownerUserId: string;
      issueNumber: number | null;
    };
    if (info.ownerUserId !== input.actorUserId) {
      try {
        const recipient = await loadActiveLaneRecipient(db, info.projectId, info.originLaneId, info.ownerUserId);
        if (recipient) {
          const label =
            kind === 'issue'
              ? info.issueNumber !== null
                ? `Issue #${info.issueNumber}`
                : 'Issue'
              : kind === 'markup'
                ? 'Markup'
                : 'Response';
          await recordAndDispatchNotifications(
            db,
            [recipient],
            {
              projectId: info.projectId,
              scopeId: info.scopeId,
              laneId: info.originLaneId,
              kind: 'checker_deleted',
              itemKind: kind,
              itemId: outcome.value.itemId,
              title: `${label} removed by checker`,
              body: input.note
                ? `${label} was removed by a checker: ${input.note}`
                : `${label} was removed by a checker before release.`,
            },
            input.notifications,
          );
        }
      } catch (err) {
        input.notifications?.logger?.warn({ err, itemId: outcome.value.itemId }, 'Failed to dispatch checker delete notification');
      }
    }
  }

  return { ok: true, result: outcome.value };
}

export interface CheckerHistoryResult {
  itemKind: CheckerItemKind;
  itemId: string;
  entries: CheckerHistoryEntry[];
}

/**
 * What checkers did to an item before it was released, for the item's author and the people of its
 * originating lane who may see it. Everyone else, including every lane it was later released to, is
 * told the item does not exist, exactly as for one that does not.
 */
export async function readCheckerHistory(
  db: Kysely<Database>,
  input: { projectId: string; scopeId?: string; actorUserId: string; itemKind: CheckerItemKind; itemId: string },
): Promise<{ ok: true; history: CheckerHistoryResult } | WorkflowError> {
  const resolved = await resolveScopeContext(db, input.projectId, input.actorUserId, input.scopeId);
  if (!resolved.ok) return resolved;
  const { ctx } = resolved;
  const member = findActiveMember(ctx.project, input.actorUserId);
  if (!member) return { ok: false, status: 404, code: 'not_found' };

  const ref = { kind: input.itemKind, id: input.itemId };
  const { state, loadedItems } = await buildPolicyStateForItems(db, ctx, [ref], { includeDeleted: true });
  const meta = metaOf(state, ref.kind, ref.id);
  const loaded = loadedItems.get(itemKey(ref.kind, ref.id));
  if (!meta || !loaded) return { ok: false, status: 404, code: 'not_found' };

  const inOriginLane = ctx.actorLaneIds.includes(meta.originLaneId);
  const isAuthor = loaded.ownerUserId === input.actorUserId;
  if (!inOriginLane && !isAuthor) return { ok: false, status: 404, code: 'not_found' };
  if (!visibleVersionForMember(member, meta, ctx.project, ctx.process)) return { ok: false, status: 404, code: 'not_found' };

  const events = await loadCheckerEvents(db, { streamIds: [loaded.streamId], itemIds: [loaded.id] });
  return {
    ok: true,
    history: { itemKind: input.itemKind, itemId: input.itemId, entries: events.get(itemKey(ref.kind, ref.id)) ?? [] },
  };
}
