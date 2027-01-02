import type { Actor, Issue, StatusDef } from './entities.ts';
import type { OperationOf } from './operations.ts';
import { bumped, created, invalid, own, reject, shownAs, setDeleted, staleDeletion, staleGroups, withEntry, type ApplyContext, type ApplyResult, type Change, type OpsState } from './state.ts';

type IssueOp = OperationOf<'issue.create' | 'issue.patch' | 'issue.link' | 'issue.unlink' | 'issue.delete' | 'issue.restore' | 'issue.number'>;

/**
 * The short code of an issue's temporary label, `Draft-<code>`, shown until the issue first crosses
 * a wall and is given its project number. It is worked out from the issue's id alone, so every side
 * that can see the draft shows the same one, and it takes no number from the project's run.
 */
export function issueTempCode(id: string): string {
  const alnum = id.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return (alnum + '0000').slice(0, 4);
}

export const statusDef = (statuses: readonly StatusDef[] | undefined, id: string): StatusDef | undefined => statuses?.find((s) => s.id === id);

/**
 * Who raised an issue: the author of the first markup it is made for, whoever it is that first sets
 * a status or a tick and so makes the record. An issue made for no markup is raised by its maker.
 * It is who the issue is shown as raised by, and who has the rights to it as their own. The issue's
 * owner is its maker.
 */
export function raisedBy(state: Pick<OpsState, 'markups'>, markupIds: readonly string[], maker: Actor): Actor {
  for (const id of markupIds) {
    const markup = own(state.markups, id);
    if (markup) return markup.owner;
  }
  return maker;
}

/**
 * Applies an issue operation. `title` and `checked` are versioned apart. Links to markups are a
 * set: linking twice or unlinking what is not linked changes nothing, and links never conflict.
 * The number is the server's to give (`issue.number`), once.
 */
export function reduceIssue(state: OpsState, op: IssueOp, ctx: ApplyContext): ApplyResult {
  const current = own(state.issues, op.entityId);
  const done = (record: Issue, extra: Partial<OpsState> = {}, more: Change[] = []): ApplyResult => ({
    ok: true,
    state: record === current ? state : { ...state, ...extra, issues: withEntry(state.issues, record.id, record) },
    changes: record === current ? [] : [{ kind: 'issue', id: record.id }, ...more],
  });

  if (op.type === 'issue.create') {
    if (current) return reject({ code: 'exists', kind: 'issue', id: op.entityId });
    const { scopeId, title, status, markupIds = [], originatingReviewId = null } = op.payload;
    if (ctx.statuses && !statusDef(ctx.statuses, status)) return invalid(`"${status}" is not one of the project's statuses`);
    const issue: Issue = {
      ...created(op, ctx),
      scopeId,
      number: null,
      title,
      checked: false,
      originatingReviewId,
      markupIds: [...new Set(markupIds)],
      owner: ctx.actor,
      raisedBy: raisedBy(state, markupIds, ctx.actor),
    };
    const lanes = { [ctx.laneId]: { status, eventId: null } };
    return done(issue, { laneStatus: withEntry(state.laneStatus, issue.id, lanes) }, [{ kind: 'laneStatus', id: issue.id }]);
  }

  if (!current) return reject({ code: 'not_found', kind: 'issue', id: op.entityId });
  switch (op.type) {
    case 'issue.delete':
    case 'issue.restore':
      return staleDeletion(current, 'issue', op) ?? done(setDeleted(current, op.type === 'issue.delete', op, ctx.now));
    case 'issue.number':
      if (current.number !== null) return invalid('The issue already has a number');
      return done({ ...current, number: op.payload.number, ...bumped(current, ['number'], op, ctx.now) });
  }
  if (shownAs(current, ctx).deleted) return reject({ code: 'deleted', kind: 'issue', id: current.id });

  if (op.type === 'issue.link' || op.type === 'issue.unlink') {
    const { markupId } = op.payload;
    const linked = current.markupIds.includes(markupId);
    if (linked === (op.type === 'issue.link')) return done(current);
    const markupIds = linked ? current.markupIds.filter((id) => id !== markupId) : [...current.markupIds, markupId];
    return done({ ...current, markupIds, ...bumped(current, ['links'], op, ctx.now) });
  }

  const groups = (['title', 'checked'] as const).filter((k) => op.payload[k] !== undefined);
  if (!groups.length) return invalid('The patch changes nothing');
  const stale = staleGroups(current, groups, op.basedOn);
  if (stale.length) return reject({ code: 'conflict', conflicts: [{ kind: 'issue', id: current.id, groups: stale }] });
  return done({ ...current, title: op.payload.title ?? current.title, checked: op.payload.checked ?? current.checked, ...bumped(current, groups, op, ctx.now) });
}
