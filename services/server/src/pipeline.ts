import { createHash, randomUUID } from 'node:crypto';
import {
  applyBatch,
  applyOp,
  dependencies,
  emptyState,
  MAX_BATCH_BYTES,
  parseOperation,
  PROTOCOL_VERSION,
  type Actor,
  type AnyOperation,
  type ApplyContext,
  type Change,
  type Issue,
  type LaneStatus,
  type MarkupRecord,
  type Operation,
  type OpsState,
  type Placement,
  type RecordKind,
  type Rejection,
  type Response,
  type StatusDef,
  type StatusEvent,
  versionOf,
} from '@nb/ops';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Broadcaster, StreamEvent } from './broadcaster.ts';
import type { Database } from './db.ts';
import { statusEventFromRow } from './issueRows.ts';
import { withoutPlacementApproval } from './placementApproval.ts';
import { shownRecords, shownTicks } from './received.ts';
import {
  addsSecondPlacement,
  authorizeStreamOp,
  documentOfStream,
  emptyItemRows,
  policyConfig,
  findForeignPage,
  isProjectStream,
  issueLinkProblem,
  loadIssueRows,
  loadMarkupRows,
  loadReleasedTo,
  loadProjectStatuses,
  loadResponders,
  loadResponseRows,
  markupsNamed,
  namesForeignRevision,
  newItemRow,
  resolveProjectAccess,
  responseProblem,
  revisionsSeen,
  versionAfter,
  writeItemVersion,
  type DocumentOf,
  type ItemRows,
  type ItemVersion,
  type ProjectAccess,
} from './documentAccess.ts';
import { itemKey } from '@nb/policy';

export type PipelineRejection =
  | Rejection
  | { code: 'op_id_conflict'; message: string }
  | { code: 'payload_too_large'; message: string }
  | { code: 'unsupported_operation'; message: string }
  | { code: 'forbidden'; message?: string };

export interface SubmitOptions {
  /**
   * Refuse a stream that is neither a document's nor a project's. Everything a client sends is
   * submitted this way; those two are always checked against the rules, with or without it.
   */
  clientWrite?: boolean;
}

export type OpAck =
  | { ok: true; opId: string; streamId: string; seq: number; receivedAt: string; replayed?: boolean }
  | { ok: false; opId: string | null; rejection: PipelineRejection; replayed?: boolean };

export type BatchAck =
  | { ok: true; streamId: string; results: Extract<OpAck, { ok: true }>[] }
  | { ok: false; index: number; opId: string | null; rejection: PipelineRejection };

export interface OpPipelineHooks {
  /** Called inside the DB transaction right before COMMIT. Throwing rolls back the transaction. */
  onBeforeCommit?: (ctx: { opIds: string[]; streamId: string }) => Promise<void> | void;
  /** Called after COMMIT succeeds, before broadcasting or returning the acknowledgement. */
  onAfterCommitBeforeAck?: (ctx: { opIds: string[]; streamId: string; events: StreamEvent[] }) => Promise<void> | void;
}

export interface OpPipelineOptions {
  db: Kysely<Database>;
  broadcaster: Broadcaster;
  /** The most bytes of one operation. */
  maxOpBytes: number;
  /** The most bytes of one batch. At least `maxOpBytes`. */
  maxBatchBytes?: number;
  defaultLaneId?: string;
  now?: () => number;
  hooks?: OpPipelineHooks;
}

type StreamKind = 'document' | 'project';

/** The operations the server takes, each by the kind of stream it belongs to. */
const STREAM_OPS: ReadonlyMap<Operation['type'], StreamKind> = new Map([
  ['markup.create', 'document'],
  ['markup.patch', 'document'],
  ['markup.delete', 'document'],
  ['markup.restore', 'document'],
  ['placement.create', 'document'],
  ['placement.patch', 'document'],
  ['placement.delete', 'document'],
  ['placement.restore', 'document'],
  ['issue.create', 'project'],
  ['issue.patch', 'project'],
  ['issue.link', 'project'],
  ['issue.unlink', 'project'],
  ['status.transition', 'project'],
  ['response.create', 'project'],
  ['response.patch', 'project'],
  ['response.delete', 'project'],
  ['response.restore', 'project'],
]);

const unsupported = (type: string): PipelineRejection => ({
  code: 'unsupported_operation',
  message: `Operation "${type}" is not supported`,
});

/** An operation sent to the other kind of stream. A stream that is neither counts as a document's. */
const misplaced = (op: Operation): PipelineRejection => ({
  code: 'unsupported_operation',
  message: `Operation "${op.type}" belongs to a ${STREAM_OPS.get(op.type)} stream`,
});

/** Deterministic JSON representation with recursively sorted object keys. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(obj[key])}`).join(',')}}`;
}

export function hashOperationPayload(op: Operation): string {
  return createHash('sha256').update(canonicalizeJson(op), 'utf8').digest('hex');
}

function extractRawOpId(raw: unknown): string | null {
  if (raw && typeof raw === 'object' && 'opId' in raw && typeof (raw as { opId: unknown }).opId === 'string') {
    return (raw as { opId: string }).opId;
  }
  return null;
}

const OP_ID_CONFLICT_MESSAGE = 'Operation id was already used for a different operation';

type ForeignKind = 'markup' | 'placement' | 'issue' | 'statusEvent' | 'response';

/**
 * Record ids are global, but each row belongs to one stream. A write that would land on a row owned
 * by another stream is refused; this error is thrown when a concurrent transaction on another
 * stream claimed the id after our pre-check, so the write is retried.
 */
class ForeignEntityError extends Error {
  readonly kind: ForeignKind;
  readonly id: string;
  constructor(kind: ForeignKind, id: string) {
    super(`${kind} "${id}" belongs to another stream`);
    this.name = 'ForeignEntityError';
    this.kind = kind;
    this.id = id;
  }
}

/** Unique indexes on ids. Two streams racing on one op, issue or status event id fail on one of these. */
const RACED_UNIQUE_CONSTRAINTS = new Set([
  'op_results_pkey',
  'events_op_id_key',
  'issues_pkey',
  'status_events_pkey',
  'responses_pkey',
]);

function isRetryableTxError(err: unknown): boolean {
  if (err instanceof ForeignEntityError) return true;
  if (!err || typeof err !== 'object') return false;
  const { code, constraint } = err as { code?: unknown; constraint?: unknown };
  return code === '23505' && typeof constraint === 'string' && RACED_UNIQUE_CONSTRAINTS.has(constraint);
}

/**
 * Finds the first create op whose entity id is already used by a row on another stream.
 * Non-create ops need no check: state is loaded per stream, so a foreign id reads as not found.
 */
async function findForeignCreate(
  trx: Transaction<Database>,
  streamId: string,
  ops: readonly Operation[],
): Promise<{ index: number; kind: ForeignKind; id: string } | null> {
  const createdKind = (op: Operation): ForeignKind | null =>
    op.type === 'markup.create'
      ? 'markup'
      : op.type === 'placement.create'
        ? 'placement'
        : op.type === 'issue.create'
          ? 'issue'
          : op.type === 'status.transition'
            ? 'statusEvent'
            : op.type === 'response.create'
              ? 'response'
              : null;
  const markupIds = ops.filter((op) => op.type === 'markup.create').map((op) => op.entityId);
  const placementIds = ops.filter((op) => op.type === 'placement.create').map((op) => op.entityId);
  const foreign = new Set<string>();
  if (markupIds.length > 0) {
    const rows = await trx
      .selectFrom('markups')
      .select('id')
      .where('id', 'in', markupIds)
      .where('stream_id', '<>', streamId)
      .execute();
    for (const row of rows) foreign.add(`markup:${row.id}`);
  }
  if (placementIds.length > 0) {
    const rows = await trx
      .selectFrom('placements')
      .select('id')
      .where('id', 'in', placementIds)
      .where('stream_id', '<>', streamId)
      .execute();
    for (const row of rows) foreign.add(`placement:${row.id}`);
  }
  // A project's stream has the project's id.
  const issueIds = ops.filter((op) => op.type === 'issue.create').map((op) => op.entityId);
  if (issueIds.length > 0) {
    const rows = await trx
      .selectFrom('issues')
      .select('id')
      .where('id', 'in', issueIds)
      .where('project_id', '<>', streamId)
      .execute();
    for (const row of rows) foreign.add(`issue:${row.id}`);
  }
  const eventIds = ops.filter((op) => op.type === 'status.transition').map((op) => op.entityId);
  if (eventIds.length > 0) {
    const rows = await trx
      .selectFrom('status_events')
      .select('id')
      .where('id', 'in', eventIds)
      .where('project_id', '<>', streamId)
      .execute();
    for (const row of rows) foreign.add(`statusEvent:${row.id}`);
  }
  const responseIds = ops.filter((op) => op.type === 'response.create').map((op) => op.entityId);
  if (responseIds.length > 0) {
    const rows = await trx
      .selectFrom('responses')
      .select('id')
      .where('id', 'in', responseIds)
      .where('project_id', '<>', streamId)
      .execute();
    for (const row of rows) foreign.add(`response:${row.id}`);
  }
  if (foreign.size === 0) return null;
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!;
    const kind = createdKind(op);
    if (kind && foreign.has(`${kind}:${op.entityId}`)) return { index, kind, id: op.entityId };
  }
  return null;
}

/**
 * What a client hears when it creates a record under an id that cannot be used. It does not say
 * that the id is in use elsewhere, which would tell a former member that a record still exists.
 */
const UNUSABLE_CREATE: PipelineRejection = { code: 'invalid', message: 'The server could not accept this operation' };

/**
 * PostgreSQL's class 22, "data exception": a value in the write cannot be stored, however often it
 * is sent. It is answered, so the sender sets it aside instead of sending it again for ever.
 */
function isDataError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^22[0-9A-Z]{3}$/.test(code);
}

const UNSTORABLE_WRITE: PipelineRejection = { code: 'invalid', message: 'The server could not store this operation' };

function measureBytes(raw: unknown, provided?: number): number {
  if (provided !== undefined) return provided;
  try {
    return Buffer.byteLength(JSON.stringify(raw) ?? '', 'utf8');
  } catch {
    return Infinity;
  }
}

/**
 * What the rules need for one write to a document's or a project's stream: who is writing, the
 * project's statuses, the stored items' sharing state, and which document each markup is on.
 */
interface StreamWrite {
  kind: StreamKind;
  access: ProjectAccess;
  /** The document whose stream it is, or null on a project's stream. */
  documentId: string | null;
  statuses: readonly StatusDef[];
  rows: ItemRows;
  /** The markups and positions of this write that their own side has sent to another. */
  sent: ReadonlySet<string>;
  /** What the writer was sent from other sides (see `ApplyContext.shown`). */
  shown?: ApplyContext['shown'];
  /** On a project's stream, the document of each markup loaded for the write. */
  markupDocuments: ReadonlyMap<string, string>;
}

/** A document's stream holds only its own markups; a project's reaches markups of its documents. */
const documentsOf =
  (write: StreamWrite): DocumentOf =>
  (markupId) =>
    write.documentId ?? write.markupDocuments.get(markupId) ?? null;

type GuardResult = { ok: true; write: StreamWrite | null } | { ok: false; rejection: PipelineRejection };

/** Checked after the stream is locked, so the answer reflects the membership in force when applying. */
async function guardStream(
  trx: Transaction<Database>,
  streamId: string,
  actor: Actor,
  options: SubmitOptions,
): Promise<GuardResult> {
  const document = await documentOfStream(trx, streamId);
  if (!document && !(await isProjectStream(trx, streamId))) {
    return options.clientWrite ? { ok: false, rejection: { code: 'forbidden' } } : { ok: true, write: null };
  }
  const access = await resolveProjectAccess(trx, actor.userId, document?.projectId ?? streamId);
  if (!access) return { ok: false, rejection: { code: 'forbidden' } };
  const statuses = await loadProjectStatuses(trx, access.projectId);
  return {
    ok: true,
    write: {
      kind: document ? 'document' : 'project',
      access,
      documentId: document?.documentId ?? null,
      statuses,
      rows: emptyItemRows(),
      sent: new Set(),
      markupDocuments: new Map(),
    },
  };
}

/**
 * The items among a write's restores that a checker deleted before release, as `<op type>:<id>`.
 * A checker's delete carries a `checkerDeleted` marker on the stored record (see `checkerActions`);
 * restoring such an item is refused whether or not the restore names `basedOn`, so its author cannot
 * undo a checker's decision. Only rows of the stream being written to are read.
 */
async function checkerDeletedTargets(
  trx: Transaction<Database>,
  projectId: string,
  ops: readonly Operation[],
): Promise<Set<string>> {
  const found = new Set<string>();
  const ids = (type: Operation['type']) => [...new Set(ops.filter((op) => op.type === type).map((op) => op.entityId))];
  const marker = sql<unknown>`record_json -> 'checkerDeleted'`.as('marker');

  const issueIds = ids('issue.restore');
  if (issueIds.length > 0) {
    const rows = await trx.selectFrom('issues').select(['id', marker]).where('project_id', '=', projectId).where('id', 'in', issueIds).execute();
    for (const row of rows) if (row.marker != null) found.add(`issue.restore:${row.id}`);
  }
  const responseIds = ids('response.restore');
  if (responseIds.length > 0) {
    const rows = await trx
      .selectFrom('responses')
      .select(['id', marker])
      .where('project_id', '=', projectId)
      .where('id', 'in', responseIds)
      .execute();
    for (const row of rows) if (row.marker != null) found.add(`response.restore:${row.id}`);
  }
  const markupIds = ids('markup.restore');
  if (markupIds.length > 0) {
    const rows = await trx
      .selectFrom('markups')
      .select(['id', marker])
      .where('stream_id', 'in', [...new Set(ops.map((op) => op.streamId))])
      .where('id', 'in', markupIds)
      .execute();
    for (const row of rows) if (row.marker != null) found.add(`markup.restore:${row.id}`);
  }
  return found;
}

/**
 * The releases an operation is checked against. A carried position may be taken off although it
 * has been sent: that takes the comment off one revision only. The position a comment was raised
 * with is where the comment is, so taking that off is an amendment. Only the act of taking off is
 * let through: whatever else the same write does to the position is checked in full.
 */
function takingOff(op: Operation, state: OpsState, rows: ItemRows, amend: boolean): ItemRows {
  if (op.type !== 'placement.delete' || !Object.hasOwn(state.placements, op.entityId)) return rows;
  if (!amend && state.placements[op.entityId]!.method === 'original') return rows;
  const released = new Map(rows.released);
  released.delete(itemKey('placement', op.entityId));
  return { ...rows, released };
}

/**
 * Whether `op` would put a comment that has been sent somewhere else, which without amendments it
 * may not. Carrying it to a revision where it was never raised or sent is not that, and neither is
 * bringing back the very position that was sent.
 */
function movesSentMarkup(op: Operation, state: OpsState, sent: ReadonlySet<string>): boolean {
  let position: { id: string; markupId: string; revisionId: string; method: string };
  if (op.type === 'placement.create') position = { id: op.entityId, ...op.payload };
  else if (op.type === 'placement.restore' && Object.hasOwn(state.placements, op.entityId)) position = state.placements[op.entityId]!;
  else return false;
  if (!sent.has(position.markupId) || sent.has(position.id)) return false;
  return (
    position.method === 'original' ||
    Object.values(state.placements).some(
      (other) =>
        other.id !== position.id &&
        other.markupId === position.markupId &&
        other.revisionId === position.revisionId &&
        (other.method === 'original' || sent.has(other.id)),
    )
  );
}

/** Which of the markups and positions in `state` have been sent by the side they belong to. */
async function sentByOwnSide(trx: Transaction<Database>, projectId: string, state: OpsState): Promise<Set<string>> {
  const ids = [...Object.keys(state.markups), ...Object.keys(state.placements)];
  if (!ids.length) return new Set();
  const rows = await trx
    .selectFrom('releases')
    .select('item_id')
    .distinct()
    .where('project_id', '=', projectId)
    .where('item_kind', 'in', ['markup', 'placement'])
    .where(sql<boolean>`item_id = ANY(${ids}::text[])`)
    .whereRef('to_lane_id', '!=', 'from_lane_id')
    .where('withdrawn_at', 'is', null)
    .execute();
  return new Set(rows.map((row) => row.item_id));
}

type Evaluation =
  | { ok: true; versions: (ItemVersion | null)[] }
  | { ok: false; index: number; rejection: PipelineRejection };

/**
 * Walks a write one operation at a time, as the reducers will apply it: each operation
 * must be allowed against the state the earlier ones left. Returns the item version each one made.
 * Permission is asked before the reducer, so a hidden record is only ever "not found".
 */
async function evaluateWrite(
  trx: Transaction<Database>,
  write: StreamWrite,
  state: OpsState,
  ops: readonly Operation[],
  ctx: ApplyContext,
): Promise<Evaluation> {
  const { access, rows } = write;
  const documentOf = documentsOf(write);
  const foreignPage = write.documentId ? await findForeignPage(trx, write.documentId, ops) : null;
  const revisions = await revisionsSeen(trx, ops);
  const checkerDeleted = await checkerDeletedTargets(trx, access.projectId, ops);
  const versions: (ItemVersion | null)[] = [];
  const amend = policyConfig(access, write.statuses).process.allowAmendmentWhileOpen;
  let next = state;
  for (const [index, op] of ops.entries()) {
    const unanswerable = responseProblem(op);
    if (unanswerable) return { ok: false, index, rejection: unanswerable };
    const decision = authorizeStreamOp(access, write.statuses, op, next, takingOff(op, next, rows, amend), documentOf);
    if (!decision.ok) {
      const { reason } = decision;
      let rejection: PipelineRejection = { code: 'forbidden', message: reason.code };
      if (reason.code === 'not_found') {
        rejection =
          reason.kind === 'scope'
            ? { code: 'invalid', message: 'Unknown review scope' }
            : { code: 'not_found', kind: reason.kind as RecordKind, id: reason.id };
      } else if (reason.code === 'invalid_state') {
        rejection = { code: 'invalid', message: reason.detail };
      }
      return { ok: false, index, rejection };
    }
    // Asked after permission, so only someone who may see the item hears why it stays deleted.
    if (checkerDeleted.has(`${op.type}:${op.entityId}`)) {
      return { ok: false, index, rejection: { code: 'forbidden', message: 'checker_deleted' } };
    }
    if (!amend && movesSentMarkup(op, next, write.sent)) {
      return { ok: false, index, rejection: { code: 'forbidden', message: 'forbidden' } };
    }
    const linkProblem = issueLinkProblem(op, next, documentOf);
    if (linkProblem) return { ok: false, index, rejection: linkProblem };
    if (index === foreignPage || namesForeignRevision(op, next, revisions, documentOf)) {
      return { ok: false, index, rejection: { code: 'invalid', message: 'Unknown revision or page' } };
    }
    if (addsSecondPlacement(op, next)) {
      return { ok: false, index, rejection: { code: 'invalid', message: 'The markup is already placed on this revision' } };
    }
    const applied = applyOp(next, op, ctx);
    if (!applied.ok) return { ok: false, index, rejection: applied.rejection };
    next = applied.state;
    if (op.type === 'markup.create') rows.markups.set(op.entityId, newItemRow(access));
    if (op.type === 'issue.create') rows.issues.set(op.entityId, newItemRow(access));
    if (op.type === 'response.create') rows.responses.set(op.entityId, newItemRow(access));
    versions.push(versionAfter(access, op, next, rows, documentOf));
  }
  return { ok: true, versions };
}

/**
 * The operations as they apply to the stored records. A side an issue was sent to bases its tick on
 * the version it was shown (see `received.ts`), which may count differently from the record. A write
 * based on anything else is left as it is, and is out of date.
 */
async function onRecord(trx: Transaction<Database>, write: StreamWrite, state: OpsState, ops: readonly Operation[]): Promise<Operation[]> {
  const received = (op: Operation) =>
    op.type === 'issue.patch' &&
    op.payload.checked !== undefined &&
    !!write.rows.issues.get(op.entityId)?.releasedToActorLane &&
    write.rows.issues.get(op.entityId)!.originLaneId !== write.access.laneId;
  const ids = [...new Set(ops.filter(received).map((op) => op.entityId))];
  if (!ids.length) return [...ops];
  const sent = await trx
    .selectFrom('releases')
    .select(['item_id', sql<number>`max(version_rev)`.as('rev')])
    .where('item_kind', '=', 'issue')
    .where('item_id', 'in', ids)
    .where('to_lane_id', '=', write.access.laneId)
    .where('withdrawn_at', 'is', null)
    .groupBy('item_id')
    .execute();
  const shown = await shownTicks(trx, sent.map((row) => ({ id: row.item_id, rev: row.rev })));
  const taken = new Set<string>();
  return ops.map((op) => {
    if (!received(op) || op.type !== 'issue.patch') return op;
    const seen = shown.get(op.entityId)?.checkedVersion;
    const record = state.issues[op.entityId];
    // Only the first of a write is based on what was shown; a later one is based on the first.
    if (!seen || !record || taken.has(op.entityId) || (op.basedOn?.checked !== seen.v && op.basedOn?.checked !== seen.op)) return op;
    taken.add(op.entityId);
    return { ...op, basedOn: { ...op.basedOn, checked: versionOf(record, 'checked').v } };
  });
}

async function loadWriteRows(trx: Transaction<Database>, write: StreamWrite, state: OpsState): Promise<void> {
  write.rows = {
    markups: await loadMarkupRows(trx, Object.keys(state.markups)),
    issues: await loadIssueRows(trx, write.access, Object.keys(state.issues)),
    responses: await loadResponseRows(trx, write.access, Object.keys(state.responses)),
    responders: await loadResponders(trx, write.access.projectId, Object.keys(state.issues)),
    released: await loadReleasedTo(trx, write.access.projectId, write.access.laneId, [
      ...Object.keys(state.markups),
      ...Object.keys(state.placements),
      ...Object.keys(state.issues),
      ...Object.keys(state.responses),
    ]),
  };
  write.sent = await sentByOwnSide(trx, write.access.projectId, state);
  write.shown = await shownRecords(trx, write.access.projectId, write.access.laneId, [
    ...Object.keys(state.markups),
    ...Object.keys(state.issues),
    ...Object.keys(state.responses),
  ]);
}

/** An accepted operation with the item version it made: a client's, or one the server added. */
interface AcceptedOp {
  op: AnyOperation;
  version: ItemVersion | null;
}

/**
 * Gives each issue the operations raised its number, where the scope numbers issues as they are
 * made. Numbers run across the whole project and are never given twice: every issue is raised on
 * the project's stream, which this transaction has locked, and issues are only ever marked deleted.
 * The numbers of one write are a batch of their own, so a client takes them in as one change: one
 * event each would make it work out its view, and whatever it has waiting to be sent, once a number.
 */
async function numberNewIssues(
  trx: Transaction<Database>,
  streamId: string,
  write: StreamWrite,
  state: OpsState,
  ops: readonly Operation[],
  ctx: ApplyContext,
): Promise<{ state: OpsState; changes: Change[]; numbered: AcceptedOp[] }> {
  const raised = ops.filter((op) => op.type === 'issue.create').map((op) => op.entityId);
  if (!raised.length || write.access.numberingMode !== 'on_create') return { state, changes: [], numbered: [] };
  const row = await trx
    .selectFrom('issues')
    .select(sql<number | null>`max(number)`.as('last'))
    .where('project_id', '=', write.access.projectId)
    .executeTakeFirst();
  let number = Number(row?.last ?? 0);
  // A write holds at most a batch's worth of operations, so never more issues than a batch takes.
  const batch = raised.length > 1 ? { batchId: randomUUID(), batchSize: raised.length } : {};
  let next = state;
  const changes: Change[] = [];
  const numbered: AcceptedOp[] = [];
  for (const entityId of raised) {
    number += 1;
    const op: AnyOperation = {
      opId: randomUUID(),
      schemaVersion: PROTOCOL_VERSION,
      streamId,
      type: 'issue.number',
      entityId,
      payload: { number },
      ...batch,
    };
    const applied = applyOp(next, op, ctx);
    if (!applied.ok) throw new Error(`Could not number issue "${entityId}": ${applied.rejection.code}`);
    next = applied.state;
    changes.push(...applied.changes);
    numbered.push({ op, version: versionAfter(write.access, op, next, write.rows, documentsOf(write)) });
  }
  return { state: next, changes, numbered };
}

/** The columns an event row has for the sync feed: which item version it produced, in which lane. */
function eventAudience(version: ItemVersion | null | undefined) {
  return {
    item_kind: version?.kind ?? null,
    version_rev: version?.record.rev ?? null,
    lane_id: version?.row.originLaneId ?? null,
  };
}

/**
 * Appends one event per accepted operation, stores each item version it made, and moves the stream
 * on. An operation the server added is not part of the client's batch, so it reaches the sender as
 * an event, separate from the answer to what the sender sent.
 */
async function appendEvents(
  trx: Transaction<Database>,
  streamId: string,
  lastSeq: number,
  actor: Actor,
  accepted: readonly AcceptedOp[],
  write: StreamWrite | null,
  receivedAt: Date,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  let seq = lastSeq;
  for (const { op, version } of accepted) {
    seq += 1;
    if (write && version) await writeItemVersion(trx, write.access, op, version, receivedAt);
    await trx
      .insertInto('events')
      .values({
        stream_id: streamId,
        seq: String(seq),
        op_id: op.opId,
        actor_id: actor.userId,
        op_type: op.type,
        entity_id: op.entityId,
        payload_json: sql`${JSON.stringify(op)}::jsonb`,
        received_at: receivedAt,
        client_time: op.clientTime === undefined ? null : new Date(op.clientTime),
        ...eventAudience(version),
      })
      .execute();
    events.push({
      streamId,
      seq,
      opId: op.opId,
      actorId: actor.userId,
      opType: op.type,
      entityId: op.entityId,
      op,
      receivedAt: receivedAt.toISOString(),
    });
  }
  await trx
    .updateTable('streams')
    .set({
      seq: String(seq),
      updated_at: receivedAt,
      ...(write ? { project_id: write.access.projectId } : {}),
    })
    .where('id', '=', streamId)
    .execute();
  return events;
}

/** One stream a write locks. */
export interface StreamLock {
  id: string;
  kind: StreamKind;
}

/**
 * The streams a write locks: the one it writes to, and, for a project's stream, the stream of each
 * of the project's documents holding a markup it links an issue to or takes off one, so the markup
 * cannot change meanwhile. A markup never moves to another stream, so which to lock can be
 * read first.
 */
async function streamsToLock(trx: Transaction<Database>, streamId: string, ops: readonly Operation[]): Promise<StreamLock[]> {
  if (!(await isProjectStream(trx, streamId))) return [{ id: streamId, kind: 'document' }];
  const named = [...new Set(ops.flatMap(markupsNamed))];
  const documents = named.length
    ? await trx
        .selectFrom('markups')
        .innerJoin('documents', 'documents.id', 'markups.stream_id')
        .select('markups.stream_id')
        .distinct()
        .where('markups.id', 'in', named)
        .where('documents.project_id', '=', streamId)
        .execute()
    : [];
  return [{ id: streamId, kind: 'project' }, ...documents.map((d): StreamLock => ({ id: d.stream_id, kind: 'document' }))];
}

/**
 * Locks every stream of one write, always in id order, so two writes that share streams wait for
 * each other instead of deadlocking.
 */
export async function lockStreams(trx: Transaction<Database>, streams: readonly StreamLock[]): Promise<Map<string, number>> {
  const uniqueSorted = [...new Map(streams.map((s) => [s.id, s])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const { id, kind } of uniqueSorted) {
    await trx
      .insertInto('streams')
      .values({ id, kind, seq: '0' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }
  const locked = await trx
    .selectFrom('streams')
    .select(['id', 'seq'])
    .where(
      'id',
      'in',
      uniqueSorted.map((s) => s.id),
    )
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  const seqByStream = new Map<string, number>();
  for (const row of locked) {
    seqByStream.set(row.id, Number(row.seq));
  }
  return seqByStream;
}

async function loadDocumentState(
  trx: Transaction<Database>,
  streamId: string,
  ops: readonly Operation[],
): Promise<OpsState> {
  const markupIds = new Set<string>();
  const placementIds = new Set<string>();

  for (const op of ops) {
    for (const dep of dependencies(op)) {
      if (dep.kind === 'markup') markupIds.add(dep.id);
      if (dep.kind === 'placement') placementIds.add(dep.id);
    }
  }

  const placements: Record<string, Placement> = {};
  if (placementIds.size > 0) {
    const rows = await trx
      .selectFrom('placements')
      .select(['id', 'markup_id', 'record_json'])
      .where('stream_id', '=', streamId)
      .where('id', 'in', [...placementIds])
      .execute();
    for (const row of rows) {
      placements[row.id] = withoutPlacementApproval(row.record_json as Placement);
      markupIds.add(row.markup_id);
    }
  }

  // A markup has one live placement per revision, so making one needs to see its others.
  const placedMarkups = new Set<string>();
  for (const op of ops) {
    if (op.type === 'placement.create') placedMarkups.add(op.payload.markupId);
    if (op.type === 'placement.restore' && Object.hasOwn(placements, op.entityId)) {
      placedMarkups.add(placements[op.entityId]!.markupId);
    }
  }
  if (placedMarkups.size > 0) {
    const rows = await trx
      .selectFrom('placements')
      .select(['id', 'record_json'])
      .where('stream_id', '=', streamId)
      .where('markup_id', 'in', [...placedMarkups])
      .execute();
    for (const row of rows) {
      placements[row.id] = withoutPlacementApproval(row.record_json as Placement);
    }
  }

  const markups: Record<string, MarkupRecord> = {};
  if (markupIds.size > 0) {
    const rows = await trx
      .selectFrom('markups')
      .select(['id', 'record_json'])
      .where('stream_id', '=', streamId)
      .where('id', 'in', [...markupIds])
      .execute();
    for (const row of rows) {
      markups[row.id] = row.record_json as MarkupRecord;
    }
  }

  return {
    ...emptyState(),
    markups,
    placements,
  };
}

interface LoadedState {
  state: OpsState;
  /** The document of each markup loaded for a project's stream. */
  markupDocuments: Map<string, string>;
}

/**
 * What an operation on a project's stream reads: its issues and status changes, the markups it
 * names, and the markups already linked to those issues. Only this project's records are read, and
 * a markup not yet linked is read only from a document stream this write has locked.
 */
async function loadProjectState(
  trx: Transaction<Database>,
  projectId: string,
  locked: ReadonlySet<string>,
  ops: readonly Operation[],
): Promise<LoadedState> {
  const issueIds = new Set<string>();
  const eventIds = new Set<string>();
  const responseIds = new Set<string>();
  const linking = new Set(ops.flatMap(markupsNamed));

  for (const op of ops) {
    for (const dep of dependencies(op)) {
      if (dep.kind === 'issue' || dep.kind === 'laneStatus') issueIds.add(dep.id);
      if (dep.kind === 'statusEvent') eventIds.add(dep.id);
      if (dep.kind === 'response') responseIds.add(dep.id);
    }
  }

  // The responses an operation reads, and the issues they answer: whether it may be done depends on them.
  const responses: Record<string, Response> = {};
  if (responseIds.size > 0) {
    const rows = await trx
      .selectFrom('responses')
      .select(['id', 'record_json'])
      .where('project_id', '=', projectId)
      .where('id', 'in', [...responseIds])
      .execute();
    for (const row of rows) {
      const record = row.record_json as Response;
      responses[row.id] = record;
      if (record.parent.kind === 'issue') issueIds.add(record.parent.id);
    }
  }

  // A markup has one live issue, so what is already raised for one being linked has to be seen.
  if (linking.size > 0) {
    const rows = await trx
      .selectFrom('issue_links')
      .select('issue_id')
      .where('markup_id', 'in', [...linking])
      .execute();
    for (const row of rows) issueIds.add(row.issue_id);
  }

  const issues: Record<string, Issue> = {};
  const laneStatus: Record<string, Record<string, LaneStatus>> = {};
  if (issueIds.size > 0) {
    const rows = await trx
      .selectFrom('issues')
      .select(['id', 'record_json'])
      .where('project_id', '=', projectId)
      .where('id', 'in', [...issueIds])
      .execute();
    for (const row of rows) issues[row.id] = row.record_json as Issue;
    if (rows.length > 0) {
      const lanes = await trx
        .selectFrom('issue_lane_state')
        .select(['issue_id', 'lane_id', 'status', 'status_event_id'])
        .where('issue_id', 'in', rows.map((r) => r.id))
        .execute();
      for (const row of lanes) {
        (laneStatus[row.issue_id] ??= {})[row.lane_id] = { status: row.status, eventId: row.status_event_id };
      }
    }
  }

  const statusEvents: Record<string, StatusEvent> = {};
  if (eventIds.size > 0) {
    const rows = await trx
      .selectFrom('status_events')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('id', 'in', [...eventIds])
      .execute();
    for (const row of rows) statusEvents[row.id] = statusEventFromRow(row);
  }

  const linked = new Set(Object.values(issues).flatMap((issue) => issue.markupIds));
  const markups: Record<string, MarkupRecord> = {};
  const markupDocuments = new Map<string, string>();
  const markupIds = new Set([...linking, ...linked]);
  if (markupIds.size > 0) {
    const rows = await trx
      .selectFrom('markups')
      .innerJoin('documents', 'documents.id', 'markups.stream_id')
      .select(['markups.id', 'markups.stream_id', 'markups.record_json'])
      .where('documents.project_id', '=', projectId)
      .where('markups.id', 'in', [...markupIds])
      .execute();
    for (const row of rows) {
      if (!linked.has(row.id) && !locked.has(row.stream_id)) continue;
      markups[row.id] = row.record_json as MarkupRecord;
      markupDocuments.set(row.id, row.stream_id);
    }
  }

  return { state: { ...emptyState(), markups, issues, responses, laneStatus, statusEvents }, markupDocuments };
}

/** The records an operation reads, from the stream it is for. */
async function loadStateForOps(
  trx: Transaction<Database>,
  streamId: string,
  streams: readonly StreamLock[],
  ops: readonly Operation[],
): Promise<LoadedState> {
  if (streams.some((s) => s.id === streamId && s.kind === 'project')) {
    return loadProjectState(trx, streamId, new Set(streams.map((s) => s.id)), ops);
  }
  return { state: await loadDocumentState(trx, streamId, ops), markupDocuments: new Map() };
}

/** The order records are written in, so each one's foreign keys already exist. */
const WRITE_ORDER: Readonly<Record<Change['kind'], number>> = {
  markup: 0,
  placement: 1,
  issue: 2,
  statusEvent: 3,
  laneStatus: 4,
  response: 5,
  release: 6,
};

async function persistIssue(
  trx: Transaction<Database>,
  write: StreamWrite,
  record: Issue,
  before: Issue | undefined,
  nowDate: Date,
): Promise<void> {
  const current = {
    number: record.number,
    title: record.title,
    rev: record.rev,
    deleted: record.deleted,
    ticked: record.checked,
    record_json: sql`${JSON.stringify(record)}::jsonb`,
    updated_at: nowDate,
  };
  if (!before) {
    await trx
      .insertInto('issues')
      .values({
        ...current,
        id: record.id,
        project_id: write.access.projectId,
        scope_id: record.scopeId,
        origin_lane_id: write.rows.issues.get(record.id)?.originLaneId ?? write.access.laneId,
        owner_user_id: record.owner.userId,
        owner_party_id: record.owner.partyId,
        owner_group_id: record.owner.groupId,
        client_time: record.clientTime === null ? null : new Date(record.clientTime),
      })
      .execute();
  } else {
    await trx
      .updateTable('issues')
      .set(current)
      .where('id', '=', record.id)
      .where('project_id', '=', write.access.projectId)
      .execute();
  }
  const unlinked = before?.markupIds.filter((id) => !record.markupIds.includes(id)) ?? [];
  if (unlinked.length) {
    await trx.deleteFrom('issue_links').where('issue_id', '=', record.id).where('markup_id', 'in', unlinked).execute();
  }
  for (const markupId of record.markupIds) {
    await trx
      .insertInto('issue_links')
      .values({ issue_id: record.id, markup_id: markupId })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
}

/** Writes a response. A new one is stored with the scope of the issue it answers; a changed one keeps its row's. */
async function persistResponse(
  trx: Transaction<Database>,
  write: StreamWrite,
  state: OpsState,
  record: Response,
  existed: boolean,
  nowDate: Date,
): Promise<void> {
  const current = {
    rev: record.rev,
    deleted: record.deleted,
    record_json: sql`${JSON.stringify(record)}::jsonb`,
    updated_at: nowDate,
  };
  if (existed) {
    await trx
      .updateTable('responses')
      .set(current)
      .where('id', '=', record.id)
      .where('project_id', '=', write.access.projectId)
      .execute();
    return;
  }
  const issue = Object.hasOwn(state.issues, record.parent.id) ? state.issues[record.parent.id] : undefined;
  if (!issue) throw new Error(`Response "${record.id}" answers an issue that was not loaded`);
  const result = await trx
    .insertInto('responses')
    .values({
      ...current,
      id: record.id,
      project_id: write.access.projectId,
      scope_id: issue.scopeId,
      origin_lane_id: write.rows.responses.get(record.id)?.originLaneId ?? write.access.laneId,
      issue_id: issue.id,
      markup_id: null,
      parent_response_id: record.inReplyTo,
      kind: record.kind,
      owner_user_id: record.owner.userId,
      owner_party_id: record.owner.partyId,
      owner_group_id: record.owner.groupId,
      client_time: record.clientTime === null ? null : new Date(record.clientTime),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .executeTakeFirst();
  if (!result.numInsertedOrUpdatedRows) throw new ForeignEntityError('response', record.id);
}

/** Writes what a change left in `state`. `before` is what was loaded, to tell new records from changed ones. */
async function persistChanges(
  trx: Transaction<Database>,
  streamId: string,
  before: OpsState,
  state: OpsState,
  changes: readonly Change[],
  write: StreamWrite | null,
): Promise<void> {
  const nowDate = new Date();
  const asDate = (ms: number | null) => (ms === null ? null : new Date(ms));
  const unique = new Map(changes.map((c) => [`${c.kind}:${c.id}`, c]));
  const ordered = [...unique.values()].sort((a, b) => WRITE_ORDER[a.kind] - WRITE_ORDER[b.kind]);
  for (const change of ordered) {
    if (change.kind === 'issue') {
      const record = state.issues[change.id];
      const was = Object.hasOwn(before.issues, change.id) ? before.issues[change.id] : undefined;
      if (record && write) await persistIssue(trx, write, record, was, nowDate);
    } else if (change.kind === 'statusEvent') {
      const event = state.statusEvents[change.id];
      const issue = event && state.issues[event.issueId];
      if (!event || !issue || !write) continue;
      await trx
        .insertInto('status_events')
        .values({
          id: event.id,
          project_id: write.access.projectId,
          scope_id: issue.scopeId,
          origin_lane_id: event.laneId,
          issue_id: event.issueId,
          from_status: event.from,
          to_status: event.to,
          actor_user_id: event.actor.userId,
          actor_party_id: event.actor.partyId,
          note: event.note,
          revision_seen_id: event.revisionSeenId,
          rev: event.rev,
          client_time: asDate(event.clientTime),
          received_at: new Date(event.at),
        })
        .execute();
    } else if (change.kind === 'response') {
      const record = Object.hasOwn(state.responses, change.id) ? state.responses[change.id] : undefined;
      if (record && write) await persistResponse(trx, write, state, record, Object.hasOwn(before.responses, change.id), nowDate);
    } else if (change.kind === 'laneStatus') {
      if (!write) continue;
      for (const [laneId, lane] of Object.entries(state.laneStatus[change.id] ?? {})) {
        const was = before.laneStatus[change.id]?.[laneId];
        if (was && was.status === lane.status && was.eventId === lane.eventId) continue;
        await trx
          .insertInto('issue_lane_state')
          .values({ issue_id: change.id, lane_id: laneId, status: lane.status, status_event_id: lane.eventId, updated_at: nowDate })
          .onConflict((oc) =>
            oc.columns(['issue_id', 'lane_id']).doUpdateSet({
              status: lane.status,
              status_event_id: lane.eventId,
              version: sql<number>`issue_lane_state.version + 1`,
              updated_at: nowDate,
            }),
          )
          .execute();
      }
    } else if (change.kind === 'markup') {
      const record = state.markups[change.id];
      if (!record) continue;
      const result = await trx
        .insertInto('markups')
        .values({
          id: record.id,
          stream_id: streamId,
          scope_id: record.scopeId,
          type: record.type,
          rev: record.rev,
          deleted: record.deleted,
          owner_user_id: record.owner.userId,
          owner_party_id: record.owner.partyId,
          owner_group_id: record.owner.groupId,
          record_json: sql`${JSON.stringify(record)}::jsonb`,
          project_id: write?.access.projectId ?? null,
          origin_lane_id: write?.rows.markups.get(record.id)?.originLaneId ?? null,
          ...(write?.rows.markups.has(record.id)
            ? {
                draft_visibility: write.rows.markups.get(record.id)!.draftVisibility,
                checking_state: write.rows.markups.get(record.id)!.released ? ('released' as const) : ('draft' as const),
              }
            : {}),
          client_time: asDate(record.clientTime),
          updated_at: nowDate,
        })
        .onConflict((oc) =>
          oc
            .column('id')
            .doUpdateSet({
              rev: record.rev,
              deleted: record.deleted,
              record_json: sql`${JSON.stringify(record)}::jsonb`,
              updated_at: nowDate,
            })
            .where('markups.stream_id', '=', streamId),
        )
        .executeTakeFirst();
      if (!result.numInsertedOrUpdatedRows) throw new ForeignEntityError('markup', record.id);
    } else if (change.kind === 'placement') {
      const record = state.placements[change.id];
      if (!record) continue;
      // The column has no 'ai' value; the record keeps the exact method.
      const method = record.method === 'ai' ? 'suggested' : record.method;
      const result = await trx
        .insertInto('placements')
        .values({
          id: record.id,
          stream_id: streamId,
          markup_id: record.markupId,
          revision_id: record.revisionId,
          page_id: record.pageId,
          rev: record.rev,
          deleted: record.deleted,
          record_json: sql`${JSON.stringify(record)}::jsonb`,
          scope_id: write ? (state.markups[record.markupId]?.scopeId ?? null) : null,
          origin_lane_id: write?.rows.markups.get(record.markupId)?.originLaneId ?? null,
          owner_party_id: state.markups[record.markupId]?.owner.partyId ?? null,
          method,
          client_time: asDate(record.clientTime),
          updated_at: nowDate,
        })
        .onConflict((oc) =>
          oc
            .column('id')
            .doUpdateSet({
              rev: record.rev,
              deleted: record.deleted,
              record_json: sql`${JSON.stringify(record)}::jsonb`,
              method,
              updated_at: nowDate,
            })
            .where('placements.stream_id', '=', streamId),
        )
        .executeTakeFirst();
      if (!result.numInsertedOrUpdatedRows) throw new ForeignEntityError('placement', record.id);
    }
  }
}

export class OpPipeline {
  private readonly db: Kysely<Database>;
  private readonly broadcaster: Broadcaster;
  private readonly maxOpBytes: number;
  private readonly maxBatchBytes: number;
  private readonly defaultLaneId: string;
  private readonly now: () => number;
  private readonly hooks: OpPipelineHooks;

  constructor(options: OpPipelineOptions) {
    this.db = options.db;
    this.broadcaster = options.broadcaster;
    this.maxOpBytes = options.maxOpBytes;
    this.maxBatchBytes = Math.max(options.maxBatchBytes ?? MAX_BATCH_BYTES, options.maxOpBytes);
    this.defaultLaneId = options.defaultLaneId ?? 'default';
    this.now = options.now ?? (() => Date.now());
    this.hooks = options.hooks ?? {};
  }

  /**
   * Runs a write transaction, retrying once when it lost a race that the stream lock cannot
   * prevent: the same opId submitted on two streams at once, or two streams creating the same
   * entity id. The retry sees the winner's committed rows and answers from them.
   */
  private async runTransaction<T>(fn: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    try {
      return await this.db.transaction().execute(fn);
    } catch (err) {
      if (!isRetryableTxError(err)) throw err;
      return this.db.transaction().execute(fn);
    }
  }

  async submitOperation(
    rawInput: unknown,
    actor: Actor,
    rawByteLength?: number,
    options: SubmitOptions = {},
  ): Promise<OpAck> {
    const rawOpId = extractRawOpId(rawInput);
    const bytes = measureBytes(rawInput, rawByteLength);
    if (bytes > this.maxOpBytes) {
      return {
        ok: false,
        opId: rawOpId,
        rejection: { code: 'payload_too_large', message: `Operation exceeds maximum size of ${this.maxOpBytes} bytes` },
      };
    }

    const parsed = parseOperation(rawInput);
    if (!parsed.ok) {
      return { ok: false, opId: rawOpId, rejection: parsed.rejection };
    }
    const op = parsed.op;

    if (!STREAM_OPS.has(op.type)) {
      return { ok: false, opId: op.opId, rejection: unsupported(op.type) };
    }

    const payloadHash = hashOperationPayload(op);

    const write = async (trx: Transaction<Database>) => {
      const streams = await streamsToLock(trx, op.streamId, [op]);
      const seqByStream = await lockStreams(trx, streams);

      const existing = await trx
        .selectFrom('op_results')
        .select(['payload_hash', 'actor_id', 'result_json'])
        .where('op_id', '=', op.opId)
        .executeTakeFirst();

      if (existing) {
        // A stored result is only replayed to the actor who submitted it, for the same content.
        if (existing.payload_hash !== payloadHash || existing.actor_id !== actor.userId) {
          const conflictAck: OpAck = {
            ok: false,
            opId: op.opId,
            rejection: { code: 'op_id_conflict', message: OP_ID_CONFLICT_MESSAGE },
          };
          return { ack: conflictAck, events: [] as StreamEvent[] };
        }
        const stored = existing.result_json as OpAck;
        return { ack: { ...stored, replayed: true }, events: [] as StreamEvent[] };
      }

      const nowMs = this.now();
      const guard = await guardStream(trx, op.streamId, actor, options);
      if (!guard.ok) {
        // Not stored: the answer depends on who may write now, not on the operation.
        const refused: OpAck = { ok: false, opId: op.opId, rejection: guard.rejection };
        return { ack: refused, events: [] as StreamEvent[] };
      }
      const { write: checked } = guard;

      const wrongStream = STREAM_OPS.get(op.type) !== (checked?.kind ?? 'document');
      const foreign = wrongStream ? null : await findForeignCreate(trx, op.streamId, [op]);
      let applied: { ok: true; state: OpsState; changes: Change[] } | { ok: false; rejection: PipelineRejection };
      let version: ItemVersion | null = null;
      let before = emptyState();
      const ctx: ApplyContext = {
        actor,
        laneId: checked?.access.laneId ?? this.defaultLaneId,
        now: nowMs,
        ...(checked ? { statuses: checked.statuses } : {}),
      };
      let taken: Operation | undefined;
      if (wrongStream) {
        applied = { ok: false, rejection: misplaced(op) };
      } else if (foreign && !checked) {
        applied = { ok: false, rejection: { code: 'exists', kind: foreign.kind, id: foreign.id } };
      } else {
        const loaded = await loadStateForOps(trx, op.streamId, streams, [op]);
        before = loaded.state;
        let refused: PipelineRejection | null = null;
        if (checked) {
          checked.markupDocuments = loaded.markupDocuments;
          await loadWriteRows(trx, checked, before);
          ctx.shown = checked.shown;
          [taken] = await onRecord(trx, checked, before, [op]);
          const evaluation = await evaluateWrite(trx, checked, before, [taken!], ctx);
          if (evaluation.ok) version = evaluation.versions[0] ?? null;
          else refused = evaluation.rejection;
          // Asked after permission, so someone who may not create hears the same for any id.
          if (foreign) refused ??= UNUSABLE_CREATE;
        }
        applied = refused ? { ok: false, rejection: refused } : applyOp(before, taken ?? op, ctx);
      }

      if (!applied.ok) {
        const rejectionAck: OpAck = { ok: false, opId: op.opId, rejection: applied.rejection };
        await trx
          .insertInto('op_results')
          .values({
            op_id: op.opId,
            stream_id: op.streamId,
            actor_id: actor.userId,
            payload_hash: payloadHash,
            accepted: false,
            result_json: sql`${JSON.stringify(rejectionAck)}::jsonb`,
          })
          .execute();
        if (this.hooks.onBeforeCommit) {
          await this.hooks.onBeforeCommit({ opIds: [op.opId], streamId: op.streamId });
        }
        return { ack: rejectionAck, events: [] as StreamEvent[] };
      }

      const receivedAtDate = new Date(nowMs);
      const receivedAt = receivedAtDate.toISOString();
      const { state, changes, numbered } = checked
        ? await numberNewIssues(trx, op.streamId, checked, applied.state, [op], ctx)
        : { state: applied.state, changes: [], numbered: [] };
      const accepted: AcceptedOp[] = [{ op, version }, ...numbered];

      await persistChanges(trx, op.streamId, before, state, [...applied.changes, ...changes], checked);
      const events = await appendEvents(trx, op.streamId, seqByStream.get(op.streamId) ?? 0, actor, accepted, checked, receivedAtDate);
      const nextSeq = events[0]!.seq;

      const acceptedAck: Extract<OpAck, { ok: true }> = {
        ok: true,
        opId: op.opId,
        streamId: op.streamId,
        seq: nextSeq,
        receivedAt,
      };

      await trx
        .insertInto('op_results')
        .values({
          op_id: op.opId,
          stream_id: op.streamId,
          actor_id: actor.userId,
          payload_hash: payloadHash,
          accepted: true,
          result_json: sql`${JSON.stringify(acceptedAck)}::jsonb`,
        })
        .execute();

      if (this.hooks.onBeforeCommit) {
        await this.hooks.onBeforeCommit({ opIds: [op.opId], streamId: op.streamId });
      }

      return { ack: acceptedAck, events };
    };
    const txOutcome = await this.runTransaction<{ ack: OpAck; events: StreamEvent[] }>(write).catch((err: unknown) => {
      if (!isDataError(err)) throw err;
      return { ack: { ok: false as const, opId: op.opId, rejection: UNSTORABLE_WRITE }, events: [] };
    });

    if (txOutcome.events.length > 0) {
      if (this.hooks.onAfterCommitBeforeAck) {
        await this.hooks.onAfterCommitBeforeAck({
          opIds: [op.opId],
          streamId: op.streamId,
          events: txOutcome.events,
        });
      }
      for (const event of txOutcome.events) {
        this.broadcaster.publish(event);
      }
    }

    return txOutcome.ack;
  }

  async submitBatch(
    rawInputs: unknown[],
    actor: Actor,
    rawByteLength?: number,
    options: SubmitOptions = {},
  ): Promise<BatchAck> {
    if (!Array.isArray(rawInputs) || rawInputs.length === 0) {
      return { ok: false, index: 0, opId: null, rejection: { code: 'invalid', message: 'The batch is empty' } };
    }
    const bytes = measureBytes(rawInputs, rawByteLength);
    if (bytes > this.maxBatchBytes) {
      return {
        ok: false,
        index: 0,
        opId: extractRawOpId(rawInputs[0]),
        rejection: { code: 'payload_too_large', message: `Batch exceeds maximum size of ${this.maxBatchBytes} bytes` },
      };
    }
    const oversized = rawInputs.findIndex((raw) => measureBytes(raw) > this.maxOpBytes);
    if (oversized >= 0) {
      return {
        ok: false,
        index: oversized,
        opId: extractRawOpId(rawInputs[oversized]),
        rejection: { code: 'payload_too_large', message: `Operation exceeds maximum size of ${this.maxOpBytes} bytes` },
      };
    }

    const ops: Operation[] = [];
    const hashes: string[] = [];
    const seenOpIds = new Set<string>();
    for (let i = 0; i < rawInputs.length; i++) {
      const parsed = parseOperation(rawInputs[i]);
      if (!parsed.ok) {
        return { ok: false, index: i, opId: extractRawOpId(rawInputs[i]), rejection: parsed.rejection };
      }
      if (!STREAM_OPS.has(parsed.op.type)) {
        return { ok: false, index: i, opId: parsed.op.opId, rejection: unsupported(parsed.op.type) };
      }
      if (seenOpIds.has(parsed.op.opId)) {
        return {
          ok: false,
          index: i,
          opId: parsed.op.opId,
          rejection: { code: 'invalid', message: 'Duplicate opId within batch' },
        };
      }
      seenOpIds.add(parsed.op.opId);
      ops.push(parsed.op);
      hashes.push(hashOperationPayload(parsed.op));
    }

    const streamId = ops[0]!.streamId;
    for (let i = 1; i < ops.length; i++) {
      if (ops[i]!.streamId !== streamId) {
        return {
          ok: false,
          index: i,
          opId: ops[i]!.opId,
          rejection: { code: 'invalid', message: 'A batch must target a single stream' },
        };
      }
    }

    const write = async (trx: Transaction<Database>): Promise<{ ack: BatchAck; events: StreamEvent[] }> => {
      const streams = await streamsToLock(trx, streamId, ops);
      const seqByStream = await lockStreams(trx, streams);

      const existingRows = await trx
        .selectFrom('op_results')
        .select(['op_id', 'payload_hash', 'actor_id', 'result_json'])
        .where('op_id', 'in', ops.map((o) => o.opId))
        .execute();

      const existingById = new Map(existingRows.map((r) => [r.op_id, r]));
      if (existingById.size > 0) {
        for (let i = 0; i < ops.length; i++) {
          const op = ops[i]!;
          const existing = existingById.get(op.opId);
          if (existing && (existing.payload_hash !== hashes[i] || existing.actor_id !== actor.userId)) {
            const ack: BatchAck = {
              ok: false,
              index: i,
              opId: op.opId,
              rejection: { code: 'op_id_conflict', message: OP_ID_CONFLICT_MESSAGE },
            };
            return { ack, events: [] as StreamEvent[] };
          }
        }
        if (existingById.size === ops.length) {
          const replayedResults: Extract<OpAck, { ok: true }>[] = [];
          for (let i = 0; i < ops.length; i++) {
            const stored = existingById.get(ops[i]!.opId)!.result_json as OpAck;
            if (!stored.ok) {
              const ack: BatchAck = { ok: false, index: i, opId: ops[i]!.opId, rejection: stored.rejection };
              return { ack, events: [] as StreamEvent[] };
            }
            replayedResults.push({ ...stored, replayed: true });
          }
          const ack: BatchAck = { ok: true, streamId, results: replayedResults };
          return { ack, events: [] as StreamEvent[] };
        }
        const conflictIndex = ops.findIndex((o) => existingById.has(o.opId));
        const ack: BatchAck = {
          ok: false,
          index: conflictIndex,
          opId: ops[conflictIndex]!.opId,
          rejection: { code: 'op_id_conflict', message: 'Batch partially overlaps already processed operation ids' },
        };
        return { ack, events: [] as StreamEvent[] };
      }

      const guard = await guardStream(trx, streamId, actor, options);
      if (!guard.ok) {
        const ack: BatchAck = { ok: false, index: 0, opId: ops[0]!.opId, rejection: guard.rejection };
        return { ack, events: [] as StreamEvent[] };
      }
      const { write: checked } = guard;

      const wrongAt = ops.findIndex((o) => STREAM_OPS.get(o.type) !== (checked?.kind ?? 'document'));
      if (wrongAt >= 0) {
        const ack: BatchAck = { ok: false, index: wrongAt, opId: ops[wrongAt]!.opId, rejection: misplaced(ops[wrongAt]!) };
        return { ack, events: [] as StreamEvent[] };
      }

      const foreign = await findForeignCreate(trx, streamId, ops);
      if (foreign && !checked) {
        const ack: BatchAck = {
          ok: false,
          index: foreign.index,
          opId: ops[foreign.index]!.opId,
          rejection: { code: 'exists', kind: foreign.kind, id: foreign.id },
        };
        return { ack, events: [] as StreamEvent[] };
      }

      const { state, markupDocuments } = await loadStateForOps(trx, streamId, streams, ops);
      const nowMs = this.now();
      const ctx: ApplyContext = {
        actor,
        laneId: checked?.access.laneId ?? this.defaultLaneId,
        now: nowMs,
        ...(checked ? { statuses: checked.statuses } : {}),
      };
      let versions: (ItemVersion | null)[] = [];
      let taken = ops;
      if (checked) {
        checked.markupDocuments = markupDocuments;
        await loadWriteRows(trx, checked, state);
        ctx.shown = checked.shown;
        taken = await onRecord(trx, checked, state, ops);
        const evaluation = await evaluateWrite(trx, checked, state, taken, ctx);
        if (!evaluation.ok) {
          const ack: BatchAck = {
            ok: false,
            index: evaluation.index,
            opId: ops[evaluation.index]!.opId,
            rejection: evaluation.rejection,
          };
          return { ack, events: [] as StreamEvent[] };
        }
        versions = evaluation.versions;
      }
      if (foreign) {
        const ack: BatchAck = { ok: false, index: foreign.index, opId: ops[foreign.index]!.opId, rejection: UNUSABLE_CREATE };
        return { ack, events: [] as StreamEvent[] };
      }
      const applied = applyBatch(state, taken, ctx);

      if (!applied.ok) {
        const failedOp = ops[applied.index]!;
        const ack: BatchAck = {
          ok: false,
          index: applied.index,
          opId: failedOp.opId,
          rejection: applied.rejection,
        };
        return { ack, events: [] as StreamEvent[] };
      }

      const receivedAtDate = new Date(nowMs);
      const receivedAt = receivedAtDate.toISOString();
      const numbering = checked
        ? await numberNewIssues(trx, streamId, checked, applied.state, ops, ctx)
        : { state: applied.state, changes: [], numbered: [] };

      await persistChanges(trx, streamId, state, numbering.state, [...applied.changes, ...numbering.changes], checked);
      const accepted: AcceptedOp[] = [...ops.map((op, i) => ({ op, version: versions[i] ?? null })), ...numbering.numbered];
      const events = await appendEvents(trx, streamId, seqByStream.get(streamId) ?? 0, actor, accepted, checked, receivedAtDate);

      // Results are kept for what the client sent: a retry is answered from them.
      const results: Extract<OpAck, { ok: true }>[] = [];
      for (const [i, op] of ops.entries()) {
        const opAck: Extract<OpAck, { ok: true }> = {
          ok: true,
          opId: op.opId,
          streamId,
          seq: events[i]!.seq,
          receivedAt,
        };
        results.push(opAck);

        await trx
          .insertInto('op_results')
          .values({
            op_id: op.opId,
            stream_id: streamId,
            actor_id: actor.userId,
            payload_hash: hashes[i]!,
            accepted: true,
            result_json: sql`${JSON.stringify(opAck)}::jsonb`,
          })
          .execute();
      }

      if (this.hooks.onBeforeCommit) {
        await this.hooks.onBeforeCommit({ opIds: ops.map((o) => o.opId), streamId });
      }

      const ack: BatchAck = { ok: true, streamId, results };
      return { ack, events };
    };
    const txOutcome = await this.runTransaction(write).catch((err: unknown): { ack: BatchAck; events: StreamEvent[] } => {
      if (!isDataError(err)) throw err;
      return { ack: { ok: false, index: 0, opId: ops[0]!.opId, rejection: UNSTORABLE_WRITE }, events: [] };
    });

    if (txOutcome.events.length > 0) {
      if (this.hooks.onAfterCommitBeforeAck) {
        await this.hooks.onAfterCommitBeforeAck({
          opIds: ops.map((o) => o.opId),
          streamId,
          events: txOutcome.events,
        });
      }
      for (const event of txOutcome.events) {
        this.broadcaster.publish(event);
      }
    }

    return txOutcome.ack;
  }
}
