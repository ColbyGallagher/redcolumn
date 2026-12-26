import {
  applyBatch,
  applyOp,
  columnGroupKey,
  contentGroupKey,
  MAX_BATCH_BYTES,
  MAX_BATCH_SIZE,
  own,
  versionOf,
  type ApplyContext,
  type ContentKey,
  type Operation,
  type OpsState,
  type VersionedRecord,
} from '@nb/ops';
import type { InboxEntry } from './types.ts';
import { opKind, recordIn } from './undo.ts';

/**
 * Splits a pending queue into atomic submission units: consecutive operations sharing a `batchId`
 * stay together as one unit, while standalone operations become single-element units.
 */
export function groupPendingUnits(pending: readonly Operation[]): Operation[][] {
  const units: Operation[][] = [];
  let i = 0;
  while (i < pending.length) {
    const op = pending[i]!;
    if (op.batchId === undefined) {
      units.push([op]);
      i += 1;
      continue;
    }
    const batch: Operation[] = [op];
    let j = i + 1;
    while (j < pending.length && pending[j]!.batchId === op.batchId) {
      batch.push(pending[j]!);
      j += 1;
    }
    units.push(batch);
    i = j;
  }
  return units;
}

/** Room for what stamping a batch adds to each operation: its id, size and a comma. */
const BATCH_FIELD_BYTES = 128;
const encoder = new TextEncoder();

/**
 * Cuts one edit's operations into the batches to send: each within what a batch may hold, by count
 * and by bytes. Consecutive operations on one markup (`markupOf`) stay in one batch, so a markup is
 * never saved without its placement. Each batch is then applied all or nothing on its own.
 */
export function splitIntoBatches(ops: readonly Operation[], markupOf: (op: Operation) => string): Operation[][] {
  const batches: Operation[][] = [];
  let batch: Operation[] = [];
  let size = 0;
  const close = () => {
    if (batch.length) batches.push(batch);
    batch = [];
    size = 0;
  };
  for (let start = 0, end = 0; start < ops.length; start = end) {
    const markup = markupOf(ops[start]!);
    end = start + 1;
    while (end < ops.length && markupOf(ops[end]!) === markup) end += 1;
    const together = ops.slice(start, end);
    const bytes = together.reduce((sum, op) => sum + encoder.encode(JSON.stringify(op)).byteLength + BATCH_FIELD_BYTES, 0);
    if (batch.length + together.length > MAX_BATCH_SIZE || size + bytes > MAX_BATCH_BYTES) close();
    for (const op of together) {
      // Only a run longer than a whole batch is ever cut.
      if (batch.length === MAX_BATCH_SIZE) close();
      batch.push(op);
    }
    size += bytes;
  }
  close();
  return batches;
}

/**
 * Returns the `basedOn` value for `group`: the id of the operation that last changed it, as this
 * device sees it (confirmed, or one of its own still waiting). Never the version's number: a server
 * put back to a backup gives the same numbers out again for other changes.
 */
export function baseForGroup(viewRecord: VersionedRecord, group: string): string {
  return versionOf(viewRecord, group).op;
}

/**
 * The same operations, with each version they name by number named by its operation instead, where
 * `confirmed` still holds that number. For a queue saved before `baseForGroup` stopped using numbers.
 */
export function nameVersions(pending: readonly Operation[], confirmed: OpsState): Operation[] {
  return pending.map((op) => {
    const record = op.basedOn && recordIn(confirmed, opKind(op.type), op.entityId);
    if (!record) return op;
    const basedOn = Object.entries(op.basedOn!).map(([group, base]) => {
      const version = versionOf(record, group);
      return [group, base === version.v ? version.op : base];
    });
    return { ...op, basedOn: Object.fromEntries(basedOn) };
  });
}

/** The markups and issues that rejected operations would have made. */
export interface RejectedCreates {
  markups: Set<string>;
  issues: Set<string>;
}

/** Notes what a rejected operation would have made, so whatever was built on it is rejected too. */
function noteCreate(creates: RejectedCreates, op: Operation): void {
  if (op.type === 'markup.create') creates.markups.add(op.entityId);
  if (op.type === 'issue.create') creates.issues.add(op.entityId);
}

/**
 * Checks whether any operation in `unit` depends on an operation that was rejected earlier in this
 * queue (via `basedOn` referencing a rejected `opId`, or naming a markup or issue whose creation
 * was rejected).
 */
export function findRejectedDependency(
  unit: readonly Operation[],
  rejectedOpIds: ReadonlySet<string>,
  creates: RejectedCreates,
  state: OpsState,
): string | null {
  if (!rejectedOpIds.size && !creates.markups.size && !creates.issues.size) return null;
  for (const op of unit) {
    if (op.basedOn) {
      for (const base of Object.values(op.basedOn)) {
        if (typeof base === 'string' && rejectedOpIds.has(base)) return base;
      }
    }
    const linked =
      op.type === 'placement.create' || op.type === 'issue.link'
        ? [op.payload.markupId]
        : op.type === 'issue.create'
          ? (op.payload.markupIds ?? [])
          : [];
    const missing = linked.find((id) => creates.markups.has(id) && !own(state.markups, id));
    if (missing !== undefined) return missing;
    const issueId =
      op.type === 'status.transition'
        ? op.payload.issueId
        : op.type === 'issue.patch' || op.type === 'issue.link'
          ? op.entityId
          : op.type === 'response.create' && op.payload.parent.kind === 'issue'
            ? op.payload.parent.id
            : undefined;
    if (issueId !== undefined && creates.issues.has(issueId) && !own(state.issues, issueId)) return issueId;
  }
  return null;
}

export interface RebaseInput {
  confirmed: OpsState;
  pending: readonly Operation[];
  ctx: ApplyContext;
  now: number;
  labelOf: (ops: readonly Operation[]) => string;
  /** OpIds already known to have been rejected before this rebase pass (cascades dependents). */
  previouslyRejected?: ReadonlySet<string>;
  /**
   * OpIds the server may still commit. A unit made of these that no longer applies is left out of
   * the view but not rejected: it stays in the queue until the server answers it.
   */
  held?: ReadonlySet<string>;
  /** The operations those ids were, where known, so what was built on them is rejected with them. */
  refusedOps?: readonly Operation[];
  /**
   * OpIds sent on the current connection and not yet answered. A unit holding one is never
   * rejected locally for failing to apply: it stays in `kept` (left out of the view) until the
   * server's answer arrives, and so does a later unit that fails only because it is based on such
   * a held unit. A unit depending on a rejected operation is still rejected.
   */
  awaitingServer?: ReadonlySet<string>;
}

export interface RebaseOutput {
  viewState: OpsState;
  kept: Operation[];
  rejected: InboxEntry[];
  rejectedOpIds: Set<string>;
}

/**
 * Re-applies the pending queue on top of `confirmed` using `@nb/ops` reducers.
 *
 * Conflict policy:
 * - Edits to different field groups of the same record both succeed cleanly.
 * - A pending operation (or atomic batch) whose base group version is now stale, or whose target
 *   was deleted/removed, is moved to the rejected inbox rather than silently overwritten.
 * - Any subsequent pending operation that depends on a rejected operation (via `basedOn` opId)
 *   is moved to the inbox alongside it with `dependency_rejected`.
 * - An operation awaiting the server's answer (see `awaitingServer` / `held`) is kept, not rejected.
 */
export function rebasePending(input: RebaseInput): RebaseOutput {
  const { confirmed, pending, ctx, now, labelOf } = input;
  let state = confirmed;
  const kept: Operation[] = [];
  const rejected: InboxEntry[] = [];
  const rejectedOpIds = new Set<string>(input.previouslyRejected);
  const creates: RejectedCreates = { markups: new Set(), issues: new Set() };
  for (const op of input.refusedOps ?? []) noteCreate(creates, op);
  // Kept although they do not apply here, waiting on the server (see `awaitingServer` / `held`).
  const heldOpIds = new Set<string>();
  const heldCreates: RejectedCreates = { markups: new Set(), issues: new Set() };

  for (const unit of groupPendingUnits(pending)) {
    const held = unit.every((op) => input.held?.has(op.opId));
    const dep = findRejectedDependency(unit, rejectedOpIds, creates, state);
    if (dep !== null && held) {
      for (const op of unit) {
        heldOpIds.add(op.opId);
        noteCreate(heldCreates, op);
      }
      kept.push(...unit);
      continue;
    }
    if (dep !== null) {
      for (const op of unit) {
        rejectedOpIds.add(op.opId);
        noteCreate(creates, op);
      }
      rejected.push({
        id: unit[0]!.batchId ?? unit[0]!.opId,
        ops: unit,
        reason: { code: 'dependency_rejected', dependsOnOpId: dep },
        rejectedAt: now,
        label: labelOf(unit),
      });
      continue;
    }

    const res = unit.length === 1 && unit[0]!.batchId === undefined ? applyOp(state, unit[0]!, ctx) : applyBatch(state, unit, ctx);
    if (res.ok) {
      state = res.state;
      kept.push(...unit);
      continue;
    }
    const awaiting = input.awaitingServer;
    if (
      held ||
      (awaiting && unit.some((op) => awaiting.has(op.opId))) ||
      findRejectedDependency(unit, heldOpIds, heldCreates, state) !== null
    ) {
      // Already sent: only the server can say whether it applies. It no longer applies here (say a
      // peer deleted its target), but by the time it reaches the server that may have changed
      // again (the target restored). Keep it queued, out of the view, until the server answers;
      // likewise the edits based on it, which stand or fall with it.
      for (const op of unit) {
        heldOpIds.add(op.opId);
        noteCreate(heldCreates, op);
      }
      kept.push(...unit);
      continue;
    }
    for (const op of unit) {
      rejectedOpIds.add(op.opId);
      noteCreate(creates, op);
    }
    rejected.push({
      id: unit[0]!.batchId ?? unit[0]!.opId,
      ops: unit,
      reason: res.rejection,
      rejectedAt: now,
      label: labelOf(unit),
    });
  }

  return { viewState: state, kept, rejected, rejectedOpIds };
}

/**
 * Rebuilds rejected operation(s) from the inbox as fresh operation(s) with new `opId`(s) and
 * updated `basedOn` versions from the current optimistic state so the user can retry their work.
 * Returns `null` if any target record is missing or deleted and cannot accept the patch.
 */
export function buildRetryOps(
  ops: readonly Operation[],
  viewState: OpsState,
  newId: () => string,
  now: number,
): Operation[] | null {
  if (!ops.length) return null;
  const batchId = ops.length > 1 ? newId() : undefined;
  const fresh: Operation[] = [];
  const opIdMap = new Map<string, string>();

  for (const op of ops) {
    const opId = newId();
    opIdMap.set(op.opId, opId);
    const cloned = structuredClone(op);
    cloned.opId = opId;
    cloned.clientTime = now;
    if (batchId !== undefined) {
      cloned.batchId = batchId;
      cloned.batchSize = ops.length;
    } else {
      delete cloned.batchId;
      delete cloned.batchSize;
    }

    // A retried delete or restore is an ordinary one made now, whatever versions it once named.
    if (cloned.type.endsWith('.delete') || cloned.type.endsWith('.restore')) {
      delete cloned.basedOn;
    } else if (cloned.type === 'markup.patch') {
      const viewRec = own(viewState.markups, cloned.entityId);
      if (!viewRec || viewRec.deleted) return null;
      const basedOn: Record<string, number | string> = {};
      for (const k of Object.keys(cloned.payload.set ?? {})) {
        const g = contentGroupKey(k as Exclude<ContentKey, 'fields'>);
        basedOn[g] = baseForGroup(viewRec, g);
      }
      for (const col of Object.keys(cloned.payload.fields ?? {})) {
        const g = columnGroupKey(col);
        basedOn[g] = baseForGroup(viewRec, g);
      }
      cloned.basedOn = basedOn;
    } else if (cloned.type === 'placement.patch') {
      const viewRec = own(viewState.placements, cloned.entityId);
      if (!viewRec || viewRec.deleted) return null;
      const basedOn: Record<string, number | string> = {};
      if (cloned.payload.geometry && Object.keys(cloned.payload.geometry).length) {
        basedOn.geometry = baseForGroup(viewRec, 'geometry');
      }
      if (cloned.payload.placed && Object.values(cloned.payload.placed).some((v) => v !== undefined)) {
        basedOn.state = baseForGroup(viewRec, 'state');
      }
      cloned.basedOn = basedOn;
    } else if (cloned.type === 'response.patch') {
      const viewRec = own(viewState.responses, cloned.entityId);
      if (!viewRec || viewRec.deleted) return null;
      cloned.basedOn = { body: baseForGroup(viewRec, 'body') };
    } else if (cloned.type === 'issue.patch') {
      const viewRec = own(viewState.issues, cloned.entityId);
      if (!viewRec || viewRec.deleted) return null;
      const basedOn: Record<string, number | string> = {};
      if (cloned.payload.title !== undefined) basedOn.title = baseForGroup(viewRec, 'title');
      if (cloned.payload.checked !== undefined) basedOn.checked = baseForGroup(viewRec, 'checked');
      cloned.basedOn = basedOn;
    } else if (cloned.basedOn) {
      const remapped: Record<string, number | string> = {};
      for (const [k, v] of Object.entries(cloned.basedOn)) {
        remapped[k] = typeof v === 'string' && opIdMap.has(v) ? opIdMap.get(v)! : v;
      }
      cloned.basedOn = remapped;
    }

    fresh.push(cloned);
  }

  return fresh;
}
