import { own, versionOf, type ApplyResult, type Operation, type OpsState, type VersionedRecord } from '@nb/ops';
import type { RecordVersions, UndoGroupCheck, UndoKind, UndoOpSpec, UndoStep } from './types.ts';

/** The kind of record an operation type changes. */
export function opKind(type: string): UndoKind {
  return type.slice(0, type.indexOf('.')) as UndoKind;
}

/** One record, whatever its kind. */
export const recordKey = (kind: string, entityId: string): string => `${kind}:${entityId}`;

/** The record an undo step's check or operation names. */
export function recordIn(state: OpsState, kind: UndoKind, entityId: string): VersionedRecord | undefined {
  const records: Readonly<Record<string, VersionedRecord>> =
    kind === 'markup' ? state.markups : kind === 'placement' ? state.placements : kind === 'response' ? state.responses : state.issues;
  return own(records, entityId);
}

/** Whether `spec` changes the field group, of the record, that `target` names. */
function changes(spec: UndoOpSpec, target: { kind: string; entityId: string; group: string }): boolean {
  return opKind(spec.type) === target.kind && spec.entityId === target.entityId && spec.groups.includes(target.group);
}

/** The checks for what `inverse` still undoes, each expecting the last of those operations that stands. */
function remainingChecks(
  checks: readonly UndoGroupCheck[],
  inverse: readonly UndoOpSpec[],
  sourceOpIds: readonly string[],
  refused: ReadonlySet<string>,
): UndoGroupCheck[] {
  return checks.flatMap((check) => {
    // A check on a new record goes only with the operation that made it.
    if (check.group === '*') return refused.has(check.expectedOpId) ? [] : [check];
    const standing = new Set(inverse.filter((spec) => changes(spec, check)).map((spec) => spec.sourceOpId));
    if (!standing.size) return [];
    if (!refused.has(check.expectedOpId)) return [check];
    const last = sourceOpIds.filter((id) => standing.has(id)).pop();
    return last === undefined ? [] : [{ ...check, expectedOpId: last }];
  });
}

/**
 * What is left of an undo step once some operations are refused: the step as it was, the part of it
 * that was not refused, or null when nothing is left to undo. One edit can be sent as several
 * batches, each accepted or refused on its own, so what was saved can still be undone. Dropping the
 * whole step instead would make the next undo reverse an earlier edit.
 */
export function remainingStep(step: UndoStep, refused: ReadonlySet<string>): UndoStep | null {
  if (!step.sourceOpIds.some((id) => refused.has(id))) return step;
  const sourceOpIds = step.sourceOpIds.filter((id) => !refused.has(id));
  // It has nothing to undo: it stays while any of the change it stands for was saved.
  if (step.permanent) return sourceOpIds.length ? { ...step, sourceOpIds } : null;
  const inverse = step.inverse.filter((spec) => !refused.has(spec.sourceOpId));
  if (!inverse.length) return null;
  const forward = step.forward.filter((spec) => !refused.has(spec.sourceOpId));
  return {
    ...step,
    sourceOpIds,
    inverse,
    forward,
    checks: remainingChecks(step.checks, inverse, sourceOpIds, refused),
    forwardChecks: step.forwardChecks.filter((check) => forward.some((spec) => changes(spec, check))),
  };
}

/** An operation and the spec it was made from. */
export interface AppliedSpec {
  spec: UndoOpSpec;
  opId: string;
}

/** What `planRollback` needs to know about a half-saved undo or redo. */
export interface RollbackInput {
  /** The operations that would put back what was saved, in the order to apply them. */
  specs: readonly UndoOpSpec[];
  /** The state they would be applied to. */
  state: OpsState;
  /** The versions of the records the request changes, as they were when it was asked for. */
  before: Readonly<Record<string, RecordVersions>>;
  /** What was saved of the request, in order. */
  saved: readonly AppliedSpec[];
  /** The checks for what was saved of the edit the request reverses. */
  checks: readonly UndoGroupCheck[];
  /** Operations of that edit refused since the request was made, so no longer part of any version. */
  refused: ReadonlySet<string>;
  /** The markup a record belongs to. Its operations are applied all together or not at all. */
  ownerOf: (spec: UndoOpSpec) => string;
  build: (spec: UndoOpSpec, basedOn: Record<string, string>) => Operation;
  apply: (state: OpsState, op: Operation) => ApplyResult;
}

export interface RollbackPlan {
  /** The operations to send, each with the spec it was made from. */
  ops: (AppliedSpec & { op: Operation })[];
  /** The owners left as they are, because something on them has been changed since. */
  skipped: Set<string>;
}

/**
 * Works out how to take back the saved part of an undo or redo without overwriting anything changed
 * since. Each group an operation writes must still be at the version the saved part left: that of
 * the saved operation that wrote it, or else the one it had when the request was made. A delete
 * must find this of every group of its record, since it takes the whole record out of sight. Each
 * operation names those versions in `basedOn`, so the server refuses it if one moves before it
 * arrives. A markup with any group that fails is left alone whole.
 */
export function planRollback(input: RollbackInput): RollbackPlan {
  const written = new Map<string, string>();
  for (const { spec, opId } of input.saved) {
    for (const group of spec.groups) written.set(`${recordKey(opKind(spec.type), spec.entityId)}:${group}`, opId);
  }
  const versionLeft = (kind: string, entityId: string, group: string): string | undefined => {
    const record = recordKey(kind, entityId);
    const saved = written.get(`${record}:${group}`);
    if (saved !== undefined) return saved;
    const before = own(input.before, record);
    const op = before && versionOf(before as VersionedRecord, group).op;
    if (op === undefined || !input.refused.has(op)) return op;
    return input.checks.find((c) => c.kind === kind && c.entityId === entityId && c.group === group)?.expectedOpId;
  };

  const units = new Map<string, UndoOpSpec[]>();
  for (const spec of input.specs) {
    const owner = input.ownerOf(spec);
    const unit = units.get(owner);
    if (unit) unit.push(spec);
    else units.set(owner, [spec]);
  }

  const plan: RollbackPlan = { ops: [], skipped: new Set() };
  let state = input.state;
  const planUnit = (specs: readonly UndoOpSpec[]): boolean => {
    let next = state;
    const planned: RollbackPlan['ops'] = [];
    /** Groups written by this unit's earlier operations. */
    const chained = new Map<string, string>();
    for (const spec of specs) {
      const kind = opKind(spec.type);
      const record = recordIn(next, kind, spec.entityId);
      if (!record) return false;
      const key = recordKey(kind, spec.entityId);
      const groups = spec.type.endsWith('.patch') ? spec.groups : new Set([...Object.keys(record.versions), ...spec.groups]);
      const basedOn: Record<string, string> = {};
      for (const group of groups) {
        const expected = chained.get(`${key}:${group}`) ?? versionLeft(kind, spec.entityId, group);
        if (expected === undefined || versionOf(record, group).op !== expected) return false;
        basedOn[group] = expected;
      }
      const op = input.build(spec, basedOn);
      const result = input.apply(next, op);
      if (!result.ok) return false;
      next = result.state;
      for (const group of spec.groups) chained.set(`${key}:${group}`, op.opId);
      planned.push({ spec, opId: op.opId, op });
    }
    state = next;
    plan.ops.push(...planned);
    return true;
  };
  for (const [owner, specs] of units) {
    if (!planUnit(specs)) plan.skipped.add(owner);
  }
  return plan;
}

/**
 * Points version checks at the operations that put things back after part of an undo or redo was
 * saved and the rest refused. `compensation` restores the state `checks` expect (the checks for what
 * was saved of the step) under new operation ids, so each check in `steps` that names an old id must
 * accept the new one. A check on a new record also allows the `reverted` operations, which
 * `compensation` takes back.
 */
export function repointChecks(
  steps: readonly UndoStep[],
  checks: readonly UndoGroupCheck[],
  compensation: readonly AppliedSpec[],
  reverted: readonly AppliedSpec[],
): void {
  const restoredBy = new Map<string, string>();
  for (const { spec, opId } of compensation) {
    for (const group of spec.groups) restoredBy.set(`${recordKey(opKind(spec.type), spec.entityId)}:${group}`, opId);
  }
  // Read every old id before changing any: these checks may be the very objects held in `steps`.
  const moves: { record: string; group: string; from: string; to: string }[] = [];
  const created: { record: string; createdBy: string; allow: string[] }[] = [];
  for (const check of checks) {
    const record = recordKey(check.kind, check.entityId);
    if (check.group !== '*') {
      const to = restoredBy.get(`${record}:${check.group}`);
      if (to !== undefined) moves.push({ record, group: check.group, from: check.expectedOpId, to });
      continue;
    }
    const allow = [...reverted, ...compensation]
      .filter((e) => recordKey(opKind(e.spec.type), e.spec.entityId) === record)
      .map((e) => e.opId);
    if (allow.length) created.push({ record, createdBy: check.expectedOpId, allow });
  }

  for (const check of steps.flatMap((step) => step.checks)) {
    const record = recordKey(check.kind, check.entityId);
    if (check.group !== '*') {
      const move = moves.find((m) => m.record === record && m.group === check.group && m.from === check.expectedOpId);
      if (move) check.expectedOpId = move.to;
      continue;
    }
    const allowed = new Set([check.expectedOpId, ...(check.revertedOpIds ?? [])]);
    const more = [
      ...moves.filter((m) => m.record === record && allowed.has(m.from)).map((m) => m.to),
      ...created.filter((c) => c.record === record && c.createdBy === check.expectedOpId).flatMap((c) => c.allow),
    ];
    if (more.length) check.revertedOpIds = [...(check.revertedOpIds ?? []), ...more];
  }
}
