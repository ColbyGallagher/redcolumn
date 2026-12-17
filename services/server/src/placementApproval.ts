/*
 * `placements` has no approval columns, so approving a markup notes on each of its placements, in
 * `record_json`, the revision the checker approved. A placement moved since is at a later revision,
 * and a gate that requires a check refuses it until the markup is approved again.
 *
 * The note is the server's own: every read of a placement's record that goes on to a client or into
 * a new version leaves it out. A later write of the placement may drop it, which is harmless because
 * that write also moves the revision on.
 */

export const PLACEMENT_APPROVAL_KEY = 'checkApprovedRev';

/** The revision of the placement a checker last approved, or null when none has. */
export function approvedPlacementRev(recordJson: unknown): number | null {
  if (typeof recordJson !== 'object' || recordJson === null) return null;
  const rev = (recordJson as Record<string, unknown>)[PLACEMENT_APPROVAL_KEY];
  return typeof rev === 'number' ? rev : null;
}

/** A placement's stored record without the approval note. */
export function withoutPlacementApproval<T>(recordJson: T): T {
  if (typeof recordJson !== 'object' || recordJson === null || !(PLACEMENT_APPROVAL_KEY in recordJson)) return recordJson;
  const { [PLACEMENT_APPROVAL_KEY]: _approval, ...record } = recordJson as Record<string, unknown>;
  return record as T;
}
