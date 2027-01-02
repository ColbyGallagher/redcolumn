import { createHash, randomUUID } from 'node:crypto';
import {
  compilePartyVisibility,
  memberLaneIds,
  partiesInLane,
  partyCanSeeInLane,
  type LaneConfig,
  type ProcessConfig,
  type ProjectConfig,
} from '@nb/policy';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import type { Database, ProjectRole } from './db.ts';
import type { NotificationSink } from './notifications.ts';
import { recordAndDispatchNotifications } from './notificationStore.ts';
import type { EmailTransport } from './smtpMailer.ts';
import {
  checkersOf,
  processConfigFor,
  projectConfigFor,
  settingsVersion,
  type ProcessDirectory,
  type ProcessSettings,
  type ScopeIdentity,
} from './processSettings.ts';
import {
  callerOf,
  canManageProcess,
  candidateSettings,
  loadProcess,
  type CandidateInput,
  type Caller,
  type LoadedProcess,
  type ProcessError,
} from './processStore.ts';

/*
 * Previews for access changes and lane-scoped join notices.
 *
 * Wall invariants:
 * - Preview endpoints count existing `internal` items via `item_access` only; they never read
 *   issue titles, markup payloads, or draft content from any lane.
 * - Lane join notices (`lane.member_joined`) are stored with `lane_id` and returned strictly to
 *   callers who are currently members of that lane — never to members of other lanes, and never
 *   to an admin who is not a member of that lane.
 */

export type AccessGainReason = 'added_to_lane' | 'party_visibility_widened' | 'role_upgraded';
export type AccessLossReason = 'removed_from_lane' | 'party_visibility_narrowed' | 'role_downgraded';

export interface AccessGain {
  userId?: string;
  partyId?: string;
  groupId?: string;
  displayName: string;
  laneId: string;
  laneName: string;
  reason: AccessGainReason;
  existingSharedItemCount: number;
}

export interface AccessLoss {
  userId?: string;
  partyId?: string;
  groupId?: string;
  displayName: string;
  laneId: string;
  laneName: string;
  reason: AccessLossReason;
}

export interface CheckerStep {
  scopeId: string;
  scopeName: string;
  gateId: string;
  name: string;
}

export interface AccessChangePreview {
  hasAccessChanges: boolean;
  gains: AccessGain[];
  losses: AccessLoss[];
  /** Sides whose effective default draft visibility widens from private to side-shared. */
  draftVisibilityWidenedLanes: { laneId: string; laneName: string }[];
  /** For a removal: the approval steps that name the person as a checker. */
  checkerSteps?: CheckerStep[];
  /** For a removal: the approval steps that would have nobody to check them. */
  stepsLeftUnchecked?: CheckerStep[];
  /** Deterministic fingerprint of this diff for explicit confirmation. */
  confirmationToken: string;
}

export interface LaneJoinNotice {
  id: string;
  scopeId: string;
  laneId: string;
  laneName: string;
  userId: string;
  displayName: string;
  createdAt: string;
  singleSide?: boolean;
}

export interface InternalItemCountRow {
  laneId: string;
  ownerPartyId: string | null;
  count: number;
}

export type MemberChangeAction =
  | { action: 'update_role'; role: ProjectRole }
  | { action: 'remove' };

type Db = Kysely<Database> | Transaction<Database>;

const ROLE_RANK: Record<ProjectRole, number> = {
  viewer: 1,
  reviewer: 2,
  project_admin: 3,
};

function roleCapabilityLabel(role: ProjectRole): string {
  switch (role) {
    case 'project_admin':
      return 'Admin capabilities';
    case 'reviewer':
      return 'Reviewer capabilities';
    case 'viewer':
      return 'Viewer access';
  }
}

export function computeConfirmationToken(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

/**
 * Counts distinct existing `internal` items visible to `viewerPartyId` on `lane` under `afterProject`.
 * Only uses aggregated `(laneId, ownerPartyId, count)` buckets — never item content.
 */
function countVisibleInternalItems(
  lane: LaneConfig,
  afterProject: ProjectConfig,
  viewerPartyId: string | null,
  counts: readonly InternalItemCountRow[],
): number {
  let total = 0;
  for (const row of counts) {
    if (row.laneId !== lane.id) continue;
    if (partyCanSeeInLane(lane, afterProject, viewerPartyId, row.ownerPartyId)) {
      total += row.count;
    }
  }
  return total;
}

/**
 * Pure computation of who gains and loses access when changing a scope's process settings.
 */
export function computeProcessAccessPreview(input: {
  projectId: string;
  directory: ProcessDirectory;
  identity: ScopeIdentity;
  before: ProcessSettings;
  after: ProcessSettings;
  internalItemCounts: readonly InternalItemCountRow[];
}): AccessChangePreview {
  const { projectId, directory, identity, before, after, internalItemCounts } = input;
  const beforeProject = projectConfigFor(projectId, directory, before);
  const afterProject = projectConfigFor(projectId, directory, after);
  const beforeProcess = processConfigFor(identity, before);
  const afterProcess = processConfigFor(identity, after);

  const beforeLanesById = new Map(before.lanes.map((l) => [l.id, l]));
  const afterLanesById = new Map(after.lanes.map((l) => [l.id, l]));
  const partiesById = new Map(directory.parties.map((p) => [p.id, p]));
  const groupsById = new Map(directory.groups.map((g) => [g.id, g]));

  const gains: AccessGain[] = [];
  const losses: AccessLoss[] = [];
  const draftVisibilityWidenedLanes: { laneId: string; laneName: string }[] = [];

  // Track which direct party/group lane additions/removals are already explained by user entries.
  const userCoveredPartyGains = new Set<string>();
  const userCoveredGroupGains = new Set<string>();
  const userCoveredPartyLosses = new Set<string>();
  const userCoveredGroupLosses = new Set<string>();

  // 1. User-level lane membership gains and losses (includes direct user, party, and group inheritance).
  for (const person of directory.people) {
    const beforeMember = beforeProject.members.find((m) => m.userId === person.userId);
    const afterMember = afterProject.members.find((m) => m.userId === person.userId);
    if (!beforeMember || !afterMember) continue;

    const prevLanes = new Set(memberLaneIds(beforeMember, beforeProcess));
    const nextLanes = new Set(memberLaneIds(afterMember, afterProcess));

    for (const laneId of nextLanes) {
      if (prevLanes.has(laneId)) continue;
      const lane = afterLanesById.get(laneId);
      if (!lane) continue;
      const count = beforeLanesById.has(laneId)
        ? countVisibleInternalItems(lane, afterProject, person.partyId, internalItemCounts)
        : 0;
      gains.push({
        userId: person.userId,
        displayName: person.name,
        laneId: lane.id,
        laneName: lane.name,
        reason: 'added_to_lane',
        existingSharedItemCount: count,
      });
      if (person.partyId) userCoveredPartyGains.add(`${lane.id}\0${person.partyId}`);
      for (const gid of person.groupIds) userCoveredGroupGains.add(`${lane.id}\0${gid}`);
    }

    for (const laneId of prevLanes) {
      if (nextLanes.has(laneId)) continue;
      const lane = afterLanesById.get(laneId) ?? beforeLanesById.get(laneId);
      if (!lane) continue;
      losses.push({
        userId: person.userId,
        displayName: person.name,
        laneId: lane.id,
        laneName: lane.name,
        reason: 'removed_from_lane',
      });
      if (person.partyId) userCoveredPartyLosses.add(`${lane.id}\0${person.partyId}`);
      for (const gid of person.groupIds) userCoveredGroupLosses.add(`${lane.id}\0${gid}`);
    }
  }

  // 2. Direct party/group refs added or removed on a lane when no user entry already represents them.
  const refKey = (kind: string, id: string) => `${kind}\0${id}`;
  for (const afterLane of after.lanes) {
    const beforeLane = beforeLanesById.get(afterLane.id);
    const prevRefs = new Set((beforeLane?.members ?? []).map((m) => refKey(m.kind, m.id)));
    for (const ref of afterLane.members) {
      if (prevRefs.has(refKey(ref.kind, ref.id))) continue;
      if (ref.kind === 'party' && !userCoveredPartyGains.has(`${afterLane.id}\0${ref.id}`)) {
        const party = partiesById.get(ref.id);
        gains.push({
          partyId: ref.id,
          displayName: party?.name ?? ref.id,
          laneId: afterLane.id,
          laneName: afterLane.name,
          reason: 'added_to_lane',
          existingSharedItemCount: beforeLane
            ? countVisibleInternalItems(afterLane, afterProject, ref.id, internalItemCounts)
            : 0,
        });
      } else if (ref.kind === 'group' && !userCoveredGroupGains.has(`${afterLane.id}\0${ref.id}`)) {
        const group = groupsById.get(ref.id);
        gains.push({
          groupId: ref.id,
          displayName: group?.name ?? ref.id,
          laneId: afterLane.id,
          laneName: afterLane.name,
          reason: 'added_to_lane',
          existingSharedItemCount: beforeLane
            ? countVisibleInternalItems(afterLane, afterProject, group?.partyId ?? null, internalItemCounts)
            : 0,
        });
      }
    }
  }
  for (const beforeLane of before.lanes) {
    const afterLane = afterLanesById.get(beforeLane.id);
    const nextRefs = new Set((afterLane?.members ?? []).map((m) => refKey(m.kind, m.id)));
    for (const ref of beforeLane.members) {
      if (nextRefs.has(refKey(ref.kind, ref.id))) continue;
      if (ref.kind === 'party' && !userCoveredPartyLosses.has(`${beforeLane.id}\0${ref.id}`)) {
        const party = partiesById.get(ref.id);
        losses.push({
          partyId: ref.id,
          displayName: party?.name ?? ref.id,
          laneId: beforeLane.id,
          laneName: afterLane?.name ?? beforeLane.name,
          reason: 'removed_from_lane',
        });
      } else if (ref.kind === 'group' && !userCoveredGroupLosses.has(`${beforeLane.id}\0${ref.id}`)) {
        const group = groupsById.get(ref.id);
        losses.push({
          groupId: ref.id,
          displayName: group?.name ?? ref.id,
          laneId: beforeLane.id,
          laneName: afterLane?.name ?? beforeLane.name,
          reason: 'removed_from_lane',
        });
      }
    }
  }

  // 3. Party visibility widening / narrowing within existing lanes.
  const beforeMatrix = compilePartyVisibility(beforeProcess, beforeProject);
  const afterMatrix = compilePartyVisibility(afterProcess, afterProject);
  const pairSet = (rows: readonly { laneId: string; viewerPartyId: string; ownerPartyId: string }[]) => {
    const map = new Map<string, Set<string>>();
    for (const r of rows) {
      if (r.viewerPartyId === r.ownerPartyId) continue;
      let set = map.get(r.laneId);
      if (!set) {
        set = new Set();
        map.set(r.laneId, set);
      }
      set.add(`${r.viewerPartyId}\0${r.ownerPartyId}`);
    }
    return map;
  };
  const beforePairs = pairSet(beforeMatrix);
  const afterPairs = pairSet(afterMatrix);

  const countForOwnerParty = (laneId: string, ownerPartyId: string): number => {
    let total = 0;
    for (const row of internalItemCounts) {
      if (row.laneId === laneId && row.ownerPartyId === ownerPartyId) total += row.count;
    }
    return total;
  };

  for (const afterLane of after.lanes) {
    const beforeLane = beforeLanesById.get(afterLane.id);
    if (!beforeLane) continue;

    const beforeLaneParties = new Set(partiesInLane(beforeLane, beforeProject));
    const afterLaneParties = new Set(partiesInLane(afterLane, afterProject));

    const prevSet = beforePairs.get(afterLane.id) ?? new Set<string>();
    const nextSet = afterPairs.get(afterLane.id) ?? new Set<string>();

    // Group newly visible owner parties per viewer party so each viewer firm appears once per lane.
    // Only consider pairs where both parties were already present in beforeLane and remain in afterLane,
    // so newly added/removed parties covered by steps 1 & 2 never emit spurious widening/narrowing.
    const gainedByViewer = new Map<string, number>();
    for (const pair of nextSet) {
      if (prevSet.has(pair)) continue;
      const [viewerPartyId, ownerPartyId] = pair.split('\0') as [string, string];
      if (!beforeLaneParties.has(viewerPartyId) || !beforeLaneParties.has(ownerPartyId)) continue;
      if (!afterLaneParties.has(viewerPartyId) || !afterLaneParties.has(ownerPartyId)) continue;
      gainedByViewer.set(
        viewerPartyId,
        (gainedByViewer.get(viewerPartyId) ?? 0) + countForOwnerParty(afterLane.id, ownerPartyId),
      );
    }
    for (const [viewerPartyId, itemCount] of gainedByViewer.entries()) {
      const viewerParty = partiesById.get(viewerPartyId);
      gains.push({
        partyId: viewerPartyId,
        displayName: viewerParty?.name ?? viewerPartyId,
        laneId: afterLane.id,
        laneName: afterLane.name,
        reason: 'party_visibility_widened',
        existingSharedItemCount: itemCount,
      });
    }

    const lostViewers = new Set<string>();
    for (const pair of prevSet) {
      if (nextSet.has(pair)) continue;
      const [viewerPartyId, ownerPartyId] = pair.split('\0') as [string, string];
      if (!beforeLaneParties.has(viewerPartyId) || !beforeLaneParties.has(ownerPartyId)) continue;
      if (!afterLaneParties.has(viewerPartyId) || !afterLaneParties.has(ownerPartyId)) continue;
      lostViewers.add(viewerPartyId);
    }
    for (const viewerPartyId of lostViewers) {
      const viewerParty = partiesById.get(viewerPartyId);
      losses.push({
        partyId: viewerPartyId,
        displayName: viewerParty?.name ?? viewerPartyId,
        laneId: afterLane.id,
        laneName: afterLane.name,
        reason: 'party_visibility_narrowed',
      });
    }

    // 4. Default draft visibility widening on an existing lane (private -> lane).
    const beforeDraftVis = beforeLane.defaultDraftVisibility ?? before.defaultDraftVisibility;
    const afterDraftVis = afterLane.defaultDraftVisibility ?? after.defaultDraftVisibility;
    if (beforeDraftVis === 'private' && afterDraftVis === 'lane') {
      draftVisibilityWidenedLanes.push({ laneId: afterLane.id, laneName: afterLane.name });
    }
  }

  const hasAccessChanges = gains.length > 0 || losses.length > 0 || draftVisibilityWidenedLanes.length > 0;
  const confirmationToken = computeConfirmationToken({
    beforeVersion: settingsVersion(before),
    afterVersion: settingsVersion(after),
    gains,
    losses,
    draftVisibilityWidenedLanes,
  });

  return {
    hasAccessChanges,
    gains,
    losses,
    draftVisibilityWidenedLanes,
    confirmationToken,
  };
}

/**
 * Pure computation of who gains/loses access when changing a project member's role or removing them.
 */
export function computeMemberAccessPreview(input: {
  userId: string;
  displayName: string;
  currentRole: ProjectRole;
  memberLanes: readonly { laneId: string; laneName: string }[];
  action: MemberChangeAction;
}): AccessChangePreview {
  const { userId, displayName, currentRole, memberLanes, action } = input;
  const gains: AccessGain[] = [];
  const losses: AccessLoss[] = [];

  if (action.action === 'remove') {
    if (memberLanes.length > 0) {
      for (const lane of memberLanes) {
        losses.push({
          userId,
          displayName,
          laneId: lane.laneId,
          laneName: lane.laneName,
          reason: 'removed_from_lane',
        });
      }
    } else {
      losses.push({
        userId,
        displayName,
        laneId: 'project',
        laneName: roleCapabilityLabel(currentRole),
        reason: 'removed_from_lane',
      });
    }
  } else {
    const prevRank = ROLE_RANK[currentRole];
    const nextRank = ROLE_RANK[action.role];
    if (nextRank > prevRank) {
      gains.push({
        userId,
        displayName,
        laneId: `role:${action.role}`,
        laneName: roleCapabilityLabel(action.role),
        reason: 'role_upgraded',
        existingSharedItemCount: 0,
      });
    } else if (nextRank < prevRank) {
      losses.push({
        userId,
        displayName,
        laneId: `role:${currentRole}`,
        laneName: roleCapabilityLabel(currentRole),
        reason: 'role_downgraded',
      });
    }
  }

  const hasAccessChanges = gains.length > 0 || losses.length > 0;
  const confirmationToken = computeConfirmationToken({
    userId,
    currentRole,
    action,
    gains,
    losses,
  });

  return {
    hasAccessChanges,
    gains,
    losses,
    draftVisibilityWidenedLanes: [],
    confirmationToken,
  };
}

/** Queries aggregated `internal` item counts per `(lane_id, owner_party_id)` without reading item content. */
export async function loadInternalItemCounts(db: Db, laneIds: readonly string[]): Promise<InternalItemCountRow[]> {
  if (laneIds.length === 0) return [];
  const result = await sql<{ lane_id: string; owner_party_id: string | null; count: number }>`
    SELECT lane_id, owner_party_id, COUNT(DISTINCT (item_kind, item_id))::int AS count
    FROM item_access
    WHERE lane_id = ANY(${[...laneIds]}::text[])
      AND kind = 'internal'
    GROUP BY lane_id, owner_party_id
  `.execute(db);
  return result.rows.map((r) => ({
    laneId: r.lane_id,
    ownerPartyId: r.owner_party_id,
    count: Number(r.count),
  }));
}

/** Computes a process access-change preview from the database for an admin caller. */
export async function previewProcessAccess(
  db: Kysely<Database>,
  projectId: string,
  caller: Caller,
  scopeId: string | undefined,
  input: CandidateInput,
): Promise<{ ok: true; preview: AccessChangePreview } | ProcessError> {
  const loaded = await loadProcess(db, projectId, scopeId);
  if (!loaded) return { ok: false, status: 404, code: 'not_found' };
  if (!canManageProcess(caller.role)) return { ok: false, status: 403, code: 'forbidden' };
  const candidate = candidateSettings(loaded, input);
  const existingLaneIds = loaded.settings.lanes.map((l) => l.id);
  const internalItemCounts = await loadInternalItemCounts(db, existingLaneIds);
  const preview = computeProcessAccessPreview({
    projectId: loaded.projectId,
    directory: loaded.directory,
    identity: loaded.scope,
    before: loaded.settings,
    after: candidate,
    internalItemCounts,
  });
  return { ok: true, preview };
}

/** Finds all lanes in `projectId` that `userId` currently belongs to (direct, party, or group). */
export async function loadUserLanesInProject(
  db: Db,
  projectId: string,
  userId: string,
): Promise<{ laneId: string; laneName: string; scopeId: string }[]> {
  const member = await db
    .selectFrom('project_members')
    .select(['party_id', 'state'])
    .where('project_id', '=', projectId)
    .where('user_id', '=', userId)
    .where('state', '!=', 'removed')
    .executeTakeFirst();
  if (!member) return [];

  const groupRows = await db
    .selectFrom('group_members')
    .innerJoin('groups', 'groups.id', 'group_members.group_id')
    .select('group_members.group_id as group_id')
    .where('groups.project_id', '=', projectId)
    .where('group_members.user_id', '=', userId)
    .execute();
  const groupIds = groupRows.map((g) => g.group_id);

  const rows = await db
    .selectFrom('lanes')
    .innerJoin('lane_members', 'lane_members.lane_id', 'lanes.id')
    .select(['lanes.id as lane_id', 'lanes.name as lane_name', 'lanes.scope_id as scope_id'])
    .distinct()
    .where('lanes.project_id', '=', projectId)
    .where((eb) => {
      const conds = [
        eb.and([eb('lane_members.subject_kind', '=', 'user'), eb('lane_members.subject_id', '=', userId)]),
      ];
      if (member.party_id) {
        conds.push(
          eb.and([eb('lane_members.subject_kind', '=', 'party'), eb('lane_members.subject_id', '=', member.party_id)]),
        );
      }
      if (groupIds.length > 0) {
        conds.push(
          eb.and([eb('lane_members.subject_kind', '=', 'group'), eb('lane_members.subject_id', 'in', groupIds)]),
        );
      }
      return eb.or(conds);
    })
    .orderBy('lanes.name', 'asc')
    .execute();

  return rows.map((r) => ({ laneId: r.lane_id, laneName: r.lane_name, scopeId: r.scope_id }));
}

/**
 * Resolves all active, non-disabled project members who belong to `laneId` via direct `user`,
 * `party`, or `group` lane membership, excluding `excludeUserId` and deduplicated by user.
 */
export async function loadActiveLaneRecipients(
  db: Db,
  projectId: string,
  laneId: string,
  excludeUserId?: string,
): Promise<{ userId: string; email: string }[]> {
  const refs = await db
    .selectFrom('lane_members')
    .select(['subject_kind', 'subject_id'])
    .where('lane_id', '=', laneId)
    .execute();
  if (refs.length === 0) return [];

  const userIds: string[] = [];
  const partyIds: string[] = [];
  const groupIds: string[] = [];
  for (const r of refs) {
    if (r.subject_kind === 'user') userIds.push(r.subject_id);
    else if (r.subject_kind === 'party') partyIds.push(r.subject_id);
    else if (r.subject_kind === 'group') groupIds.push(r.subject_id);
  }

  if (groupIds.length > 0) {
    const groupUserRows = await db
      .selectFrom('group_members')
      .innerJoin('groups', 'groups.id', 'group_members.group_id')
      .select('group_members.user_id as user_id')
      .where('groups.project_id', '=', projectId)
      .where('group_members.group_id', 'in', groupIds)
      .execute();
    for (const row of groupUserRows) {
      userIds.push(row.user_id);
    }
  }

  const uniqueUserIds = [...new Set(userIds)];
  const uniquePartyIds = [...new Set(partyIds)];
  if (uniqueUserIds.length === 0 && uniquePartyIds.length === 0) return [];

  let q = db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['users.id as user_id', 'users.email as email'])
    .distinct()
    .where('project_members.project_id', '=', projectId)
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .where((eb) => {
      const conds = [];
      if (uniqueUserIds.length > 0) {
        conds.push(eb('project_members.user_id', 'in', uniqueUserIds));
      }
      if (uniquePartyIds.length > 0) {
        conds.push(eb('project_members.party_id', 'in', uniquePartyIds));
      }
      return eb.or(conds);
    });

  if (excludeUserId) {
    q = q.where('users.id', '!=', excludeUserId);
  }

  const rows = await q.execute();
  return rows.map((r) => ({ userId: r.user_id, email: r.email }));
}

export type MemberPreviewError = {
  ok: false;
  status: 400 | 403 | 404;
  code: 'not_found' | 'forbidden' | 'member_not_found' | 'invalid_request' | 'invalid_role';
};

/**
 * The approval steps, outside closed sessions, that name `userId` as a checker, and those that need a
 * check and would have nobody left to do it without them.
 */
async function checkerStepsOf(
  db: Db,
  projectId: string,
  userId: string,
): Promise<{ checkerSteps: CheckerStep[]; stepsLeftUnchecked: CheckerStep[] }> {
  const checkerSteps: CheckerStep[] = [];
  const stepsLeftUnchecked: CheckerStep[] = [];
  const scopes = await db
    .selectFrom('scopes')
    .select(['id', 'name'])
    .where('project_id', '=', projectId)
    .where((eb) => eb.or([eb('session_state', 'is', null), eb('session_state', '!=', 'closed')]))
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const scope of scopes) {
    const loaded = await loadProcess(db, projectId, scope.id);
    if (!loaded) continue;
    const project = projectConfigFor(projectId, loaded.directory, loaded.settings);
    const process = processConfigFor(loaded.scope, loaded.settings);
    const without = { ...project, members: project.members.filter((m) => m.userId !== userId) };
    for (const gate of process.gates) {
      const step = { scopeId: scope.id, scopeName: scope.name, gateId: gate.id, name: gate.name };
      if (gate.checkers?.some((c) => c.kind === 'user' && c.id === userId)) checkerSteps.push(step);
      if (gate.requiresCheck && checkersOf(project, process, gate).length > 0 && checkersOf(without, process, gate).length === 0) {
        stepsLeftUnchecked.push(step);
      }
    }
  }
  return { checkerSteps, stepsLeftUnchecked };
}

/** Computes a member role-change or removal access preview for an admin caller. */
export async function previewMemberAccess(
  db: Kysely<Database>,
  projectId: string,
  actorId: string,
  targetUserId: string,
  action: MemberChangeAction,
): Promise<{ ok: true; preview: AccessChangePreview } | MemberPreviewError> {
  const caller = await callerOf(db, projectId, actorId);
  if (!caller) return { ok: false, status: 404, code: 'not_found' };
  if (!canManageProcess(caller.role)) return { ok: false, status: 403, code: 'forbidden' };

  const target = await db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['project_members.user_id as user_id', 'project_members.role as role', 'users.name as name'])
    .where('project_members.project_id', '=', projectId)
    .where('project_members.user_id', '=', targetUserId)
    .where('project_members.state', '!=', 'removed')
    .executeTakeFirst();
  if (!target) return { ok: false, status: 404, code: 'member_not_found' };

  const memberLanes = await loadUserLanesInProject(db, projectId, targetUserId);
  const preview = computeMemberAccessPreview({
    userId: target.user_id,
    displayName: target.name,
    currentRole: target.role,
    memberLanes,
    action,
  });
  if (action.action !== 'remove') return { ok: true, preview };
  return { ok: true, preview: { ...preview, ...(await checkerStepsOf(db, projectId, targetUserId)) } };
}

/** Appends one project-stream audit event (used for `access.changed` and `lane.member_joined`). */
export async function appendProjectAuditEvent(
  trx: Transaction<Database>,
  input: {
    projectId: string;
    actorId: string;
    opType: string;
    entityId: string;
    laneId?: string | null;
    payload: Record<string, unknown>;
    now?: Date;
    newId?: () => string;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const newId = input.newId ?? randomUUID;
  await trx
    .insertInto('streams')
    .values({ id: input.projectId, kind: 'project', seq: '0', project_id: input.projectId })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const stream = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: now })
    .where('id', '=', input.projectId)
    .returning('seq')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('events')
    .values({
      stream_id: input.projectId,
      seq: stream.seq,
      op_id: `${input.opType}:${newId()}`,
      actor_id: input.actorId,
      op_type: input.opType,
      entity_id: input.entityId,
      payload_json: sql`${JSON.stringify(input.payload)}::jsonb`,
      received_at: now,
      client_time: null,
      item_kind: null,
      version_rev: null,
      lane_id: input.laneId ?? null,
    })
    .execute();
}

export interface PendingLaneJoinNotification {
  projectId: string;
  scopeId: string;
  laneId: string;
  laneName: string;
  joinedUserId: string;
  joinedDisplayName: string;
  recipientUsers: { userId: string; email: string }[];
  singleSide?: boolean;
}

/**
 * Records `access.changed` and `lane.member_joined` events for a saved process change,
 * returning any lane-join notifications to dispatch after the transaction commits.
 */
export async function recordProcessAccessEvents(
  trx: Transaction<Database>,
  loaded: LoadedProcess,
  next: ProcessSettings,
  actorId: string,
  now: Date,
  newId: () => string,
): Promise<PendingLaneJoinNotification[]> {
  const existingLaneIds = loaded.settings.lanes.map((l) => l.id);
  const internalItemCounts = await loadInternalItemCounts(trx, existingLaneIds);
  const preview = computeProcessAccessPreview({
    projectId: loaded.projectId,
    directory: loaded.directory,
    identity: loaded.scope,
    before: loaded.settings,
    after: next,
    internalItemCounts,
  });

  if (preview.hasAccessChanges) {
    await appendProjectAuditEvent(trx, {
      projectId: loaded.projectId,
      actorId,
      opType: 'access.changed',
      entityId: loaded.scope.id,
      payload: {
        type: 'access.changed',
        scopeId: loaded.scope.id,
        gains: preview.gains,
        losses: preview.losses,
        draftVisibilityWidenedLanes: preview.draftVisibilityWidenedLanes,
      },
      now,
      newId,
    });
  }

  // Record lane.member_joined for every active user newly added to a lane.
  const afterProject = projectConfigFor(loaded.projectId, loaded.directory, next);
  const afterProcess = processConfigFor(loaded.scope, next);
  const activeUserIds = new Set(
    loaded.directory.people.filter((p) => p.state === 'active').map((p) => p.userId),
  );
  const pendingNotifications: PendingLaneJoinNotification[] = [];

  for (const gain of preview.gains) {
    if (gain.reason !== 'added_to_lane' || !gain.userId || !activeUserIds.has(gain.userId)) continue;
    await appendProjectAuditEvent(trx, {
      projectId: loaded.projectId,
      actorId,
      opType: 'lane.member_joined',
      entityId: gain.userId,
      laneId: gain.laneId,
      payload: {
        type: 'lane.member_joined',
        scopeId: loaded.scope.id,
        laneId: gain.laneId,
        laneName: gain.laneName,
        userId: gain.userId,
        displayName: gain.displayName,
      },
      now,
      newId,
    });

    // Recipients are strictly active members of that lane (excluding the joined user).
    const recipients = loaded.directory.people
      .filter((p) => {
        if (p.state !== 'active' || p.userId === gain.userId) return false;
        const member = afterProject.members.find((m) => m.userId === p.userId);
        return member ? memberLaneIds(member, afterProcess).includes(gain.laneId) : false;
      })
      .map((p) => ({ userId: p.userId, email: p.email }));

    if (recipients.length > 0) {
      pendingNotifications.push({
        projectId: loaded.projectId,
        scopeId: loaded.scope.id,
        laneId: gain.laneId,
        laneName: gain.laneName,
        joinedUserId: gain.userId,
        joinedDisplayName: gain.displayName,
        recipientUsers: recipients,
        singleSide: next.lanes.length === 1,
      });
    }
  }

  return pendingNotifications;
}

/** Dispatches lane-join notifications strictly to members of the joined lane. */
export async function dispatchLaneJoinNotifications(
  sink: NotificationSink | undefined,
  notifications: readonly PendingLaneJoinNotification[],
  options: { db?: Kysely<Database>; emailTransport?: EmailTransport; logger?: Logger } = {},
): Promise<void> {
  if (notifications.length === 0) return;
  if (!sink && !options.db && !options.emailTransport) return;
  for (const item of notifications) {
    const singleSide = item.singleSide === true;
    await recordAndDispatchNotifications(
      options.db,
      item.recipientUsers,
      {
        projectId: item.projectId,
        scopeId: item.scopeId,
        laneId: item.laneId,
        actorUserId: item.joinedUserId,
        kind: 'lane_join',
        title: singleSide
          ? `${item.joinedDisplayName} joined the project`
          : `${item.joinedDisplayName} joined your side`,
        body: singleSide
          ? `${item.joinedDisplayName} joined the project.`
          : `${item.joinedDisplayName} joined your side (${item.laneName}).`,
        payload: {
          actorName: item.joinedDisplayName,
          laneName: item.laneName,
          singleSide,
        },
      },
      {
        sink,
        emailTransport: options.emailTransport,
        logger: options.logger,
      },
    );
  }
}

/**
 * Lists recent `lane.member_joined` notices for `projectId`, strictly filtered to lanes that
 * `userId` is currently a member of. Even project admins never see notices for lanes they are not on.
 */
export async function listLaneNoticesForMember(
  db: Kysely<Database>,
  projectId: string,
  userId: string,
): Promise<{ ok: true; notices: LaneJoinNotice[] } | { ok: false; status: 404; code: 'not_found' }> {
  const caller = await callerOf(db, projectId, userId);
  if (!caller) return { ok: false, status: 404, code: 'not_found' };

  const callerLanes = await loadUserLanesInProject(db, projectId, userId);
  if (callerLanes.length === 0) return { ok: true, notices: [] };
  const callerLaneIds = callerLanes.map((l) => l.laneId);
  const currentLaneName = new Map(callerLanes.map((l) => [l.laneId, l.laneName]));

  const rows = await db
    .selectFrom('events')
    .select(['op_id', 'entity_id', 'lane_id', 'payload_json', 'received_at'])
    .where('stream_id', '=', projectId)
    .where('op_type', '=', 'lane.member_joined')
    .where('lane_id', 'in', callerLaneIds)
    .where('entity_id', '!=', userId)
    .orderBy('received_at', 'desc')
    .orderBy('seq', 'desc')
    .limit(50)
    .execute();

  const laneCountRows = await db
    .selectFrom('lanes')
    .select(['scope_id', sql<number>`COUNT(*)::int`.as('count')])
    .where('project_id', '=', projectId)
    .groupBy('scope_id')
    .execute();
  const scopeLaneCounts = new Map(laneCountRows.map((r) => [r.scope_id, Number(r.count)]));

  const notices: LaneJoinNotice[] = [];
  for (const row of rows) {
    if (!row.lane_id) continue;
    const payload = (row.payload_json ?? {}) as Record<string, unknown>;
    const scopeId = typeof payload.scopeId === 'string' ? payload.scopeId : '';
    notices.push({
      id: row.op_id,
      scopeId,
      laneId: row.lane_id,
      laneName: currentLaneName.get(row.lane_id) ?? (typeof payload.laneName === 'string' ? payload.laneName : ''),
      userId: typeof payload.userId === 'string' ? payload.userId : row.entity_id,
      displayName: typeof payload.displayName === 'string' ? payload.displayName : row.entity_id,
      createdAt: row.received_at.toISOString(),
      singleSide: scopeId ? (scopeLaneCounts.get(scopeId) ?? 0) === 1 : false,
    });
  }

  return { ok: true, notices };
}
