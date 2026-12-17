import type { StatusEvent } from '@nb/ops';

/**
 * A minimal active release row needed to determine what status has crossed a wall for an issue.
 * Only non-withdrawn releases visible to the caller should be passed in.
 */
export interface IssueStatusReleaseRow {
  id: string;
  itemKind: 'issue' | 'statusEvent';
  itemId: string;
  fromLaneId: string;
  toLaneId: string;
  releasedAt: number;
}

export interface IssueSharedStateInput {
  issueId: string;
  /** The lane(s) the caller belongs to in this scope. */
  callerLaneIds: readonly string[];
  /** True when the scope has at most one lane (S1): no walls exist, so status never diverges. */
  isSingleLaneScope: boolean;
  /** The caller's current local status for this issue (from `issue_lane_state`), or null. */
  localStatus: string | null;
  /** Visible status events for this issue (caller's own lane + any released to caller's lane). */
  statusEvents: readonly StatusEvent[];
  /** Active releases for this issue and its visible status events that touch the caller's lane(s). */
  releases: readonly IssueStatusReleaseRow[];
  /** Fallback open status id if an issue crossed a wall before any lane status row was recorded. */
  defaultOpenStatus?: string | null;
}

export interface IssueSharedState {
  /**
   * The status most recently released across a wall for this issue (sent or received by the
   * caller's lane), or null if the issue has never crossed a wall (e.g. S1 or unreleased draft).
   */
  sharedStatus: string | null;
  /** True when the caller's lane status differs from the shared status across the wall. */
  statusDivergesFromShared: boolean;
  /**
   * The id of the caller's own lane's latest unreleased `statusEvent` for this issue when
   * `statusDivergesFromShared` is true, or null otherwise. Never references another lane's event.
   */
  pendingStatusEventId: string | null;
}

const NO_SHARED_STATE: IssueSharedState = {
  sharedStatus: null,
  statusDivergesFromShared: false,
  pendingStatusEventId: null,
};

function compareByTimeThenId(aAt: number, aId: string, bAt: number, bId: string): number {
  return aAt - bAt || aId.localeCompare(bId);
}

/**
 * Pure projection of an issue's shared status across a wall, computed strictly from rows visible
 * to the caller's lane(s).
 *
 * Wall invariant: callers only pass status events and releases visible to `callerLaneIds`, so
 * another lane's unreleased internal status changes never enter this calculation.
 */
export function computeIssueSharedState(input: IssueSharedStateInput): IssueSharedState {
  if (input.isSingleLaneScope || input.callerLaneIds.length === 0) {
    return NO_SHARED_STATE;
  }

  const callerLanes = new Set(input.callerLaneIds);
  const issueEvents = input.statusEvents.filter((ev) => ev.issueId === input.issueId);
  const eventById = new Map<string, StatusEvent>(issueEvents.map((ev) => [ev.id, ev]));

  // Only cross-wall releases that the caller's lane either sent or received.
  const crossWallIssueReleases: IssueStatusReleaseRow[] = [];
  const crossWallStatusReleases: { release: IssueStatusReleaseRow; event: StatusEvent }[] = [];

  for (const rel of input.releases) {
    if (rel.fromLaneId === rel.toLaneId) continue;
    if (!callerLanes.has(rel.fromLaneId) && !callerLanes.has(rel.toLaneId)) continue;
    if (rel.itemKind === 'issue' && rel.itemId === input.issueId) {
      crossWallIssueReleases.push(rel);
    } else if (rel.itemKind === 'statusEvent') {
      const ev = eventById.get(rel.itemId);
      if (ev) crossWallStatusReleases.push({ release: rel, event: ev });
    }
  }

  if (crossWallIssueReleases.length === 0 && crossWallStatusReleases.length === 0) {
    return NO_SHARED_STATE;
  }

  crossWallIssueReleases.sort((a, b) => compareByTimeThenId(a.releasedAt, a.id, b.releasedAt, b.id));
  crossWallStatusReleases.sort((a, b) =>
    compareByTimeThenId(a.release.releasedAt, a.release.id, b.release.releasedAt, b.release.id),
  );

  const releasedStatusEventIds = new Set(crossWallStatusReleases.map((r) => r.event.id));

  // Only events authored in the caller's own lane can be pending (unreleased) for the caller.
  const ownEvents = issueEvents
    .filter((ev) => callerLanes.has(ev.laneId))
    .sort((a, b) => compareByTimeThenId(a.at, a.id, b.at, b.id));

  const latestStatusRelease = crossWallStatusReleases.at(-1) ?? null;

  if (latestStatusRelease) {
    const sharedStatus = latestStatusRelease.event.to;
    const localStatus = input.localStatus;
    // Unreleased own events created at or after the latest released status event.
    const pendingOwnEvents = ownEvents.filter(
      (ev) => !releasedStatusEventIds.has(ev.id) && ev.at >= latestStatusRelease.event.at,
    );
    const latestPending = pendingOwnEvents.at(-1) ?? null;
    const diverges = localStatus !== null && localStatus !== sharedStatus;
    return {
      sharedStatus,
      statusDivergesFromShared: diverges,
      pendingStatusEventId: diverges ? (latestPending?.id ?? null) : null,
    };
  }

  // No statusEvent has been released yet, but the issue itself crossed a wall.
  const firstIssueRelease = crossWallIssueReleases[0]!;
  // Own status events made after the issue crossed the wall (for a receiving lane, any own event
  // at or after the issue release; for the sending lane, any own event strictly after the release).
  const postReleaseOwnEvents = ownEvents.filter((ev) => {
    if (releasedStatusEventIds.has(ev.id)) return false;
    if (ev.laneId === firstIssueRelease.fromLaneId) {
      return ev.at > firstIssueRelease.releasedAt;
    }
    return ev.at >= firstIssueRelease.releasedAt;
  });

  if (postReleaseOwnEvents.length > 0) {
    const firstPost = postReleaseOwnEvents[0]!;
    const lastPost = postReleaseOwnEvents.at(-1)!;
    const sharedStatus = firstPost.from ?? input.defaultOpenStatus ?? null;
    const localStatus = input.localStatus;
    const diverges = sharedStatus !== null && localStatus !== null && localStatus !== sharedStatus;
    return {
      sharedStatus,
      statusDivergesFromShared: diverges,
      pendingStatusEventId: diverges ? lastPost.id : null,
    };
  }

  // The issue crossed a wall and this lane has not changed status since.
  const sharedStatus = input.localStatus ?? input.defaultOpenStatus ?? null;
  return {
    sharedStatus,
    statusDivergesFromShared: false,
    pendingStatusEventId: null,
  };
}
