import type { UndoGroupCheck, UndoOpSpec, UndoStep } from './types.ts';

/** The kind of record an operation type changes. */
export function opKind(type: string): 'markup' | 'placement' {
  return type.startsWith('markup.') ? 'markup' : 'placement';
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
  const recordKey = (kind: string, entityId: string) => `${kind}:${entityId}`;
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
