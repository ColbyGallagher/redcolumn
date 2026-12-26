import type { Kysely } from 'kysely';
import {
  appendProjectAuditEvent,
  loadActiveLaneRecipients,
  loadUserLanesInProject,
} from './accessPreview.ts';
import type { UserProfile } from './auth.ts';
import type { Database } from './db.ts';
import {
  dispatchNotificationChannels,
  insertUserNotificationsInTx,
  type NotificationDispatchDeps,
  type NotificationRecipient,
  type RecordNotificationInput,
} from './notificationStore.ts';

export interface AssignAdminCandidate {
  id: string;
  name: string;
  email: string;
}

export type AssignAdminError = {
  ok: false;
  status: number;
  code: 'forbidden' | 'not_found' | 'has_active_admin' | 'invalid_request' | 'user_not_found' | 'user_inactive';
};

export type ListAssignAdminCandidatesResult =
  | { ok: true; accounts: AssignAdminCandidate[] }
  | AssignAdminError;

export type AssignProjectAdminResult =
  | { ok: true; assigned: { userId: string; name: string } }
  | AssignAdminError;

/**
 * Lists active server accounts a server admin may choose to assign as project admin.
 * Refuses unless the caller is a server admin and the project is unarchived with no active admin.
 * Reveals no project membership, documents or register details.
 */
export async function listAssignAdminCandidates(
  db: Kysely<Database>,
  actor: UserProfile,
  projectId: string,
): Promise<ListAssignAdminCandidatesResult> {
  if (!actor.isAdmin) {
    return { ok: false, status: 403, code: 'forbidden' };
  }

  const project = await db
    .selectFrom('projects')
    .select(['id', 'archived_at'])
    .where('id', '=', projectId)
    .executeTakeFirst();
  if (!project || project.archived_at !== null) {
    return { ok: false, status: 404, code: 'not_found' };
  }

  const activeAdmin = await db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select('project_members.user_id')
    .where('project_members.project_id', '=', projectId)
    .where('project_members.role', '=', 'project_admin')
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (activeAdmin) {
    return { ok: false, status: 409, code: 'has_active_admin' };
  }

  const accounts = await db
    .selectFrom('users')
    .select(['id', 'name', 'email'])
    .where('disabled_at', 'is', null)
    .orderBy('name', 'asc')
    .orderBy('email', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return { ok: true, accounts };
}

/**
 * Assigns an existing active server account as a project admin, ONLY while the project is
 * unarchived and has no active project admin (both membership and account active).
 *
 * Decided inside a single transaction under row locks on the project and relevant user rows,
 * recording the project audit event and notifying every active project member in the same
 * transaction so neither can be missing.
 */
export async function assignProjectAdmin(
  db: Kysely<Database>,
  actor: UserProfile,
  projectId: string,
  targetUserIdInput: unknown,
  deps: NotificationDispatchDeps = {},
): Promise<AssignProjectAdminResult> {
  if (!actor.isAdmin) {
    return { ok: false, status: 403, code: 'forbidden' };
  }

  const targetUserId = typeof targetUserIdInput === 'string' ? targetUserIdInput.trim() : '';
  if (!targetUserId) {
    return { ok: false, status: 400, code: 'invalid_request' };
  }

  const now = new Date();

  type PendingChannelDispatch = {
    recipients: NotificationRecipient[];
    notification: RecordNotificationInput;
  };

  type TxOutcome =
    | AssignAdminError
    | {
        ok: true;
        assigned: { userId: string; name: string };
        dispatches: PendingChannelDispatch[];
      };

  const outcome = await db.transaction().execute(async (trx): Promise<TxOutcome> => {
    // Lock the project first so concurrent rescues, role changes, removals and invite acceptances
    // serialize on this project (matching projectLock.ts).
    const project = await trx
      .selectFrom('projects')
      .select(['id', 'name', 'archived_at'])
      .where('id', '=', projectId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }

    const members = await trx
      .selectFrom('project_members')
      .select(['user_id', 'role', 'state'])
      .where('project_id', '=', projectId)
      .execute();

    // Lock all candidate admin user rows and the target user row in deterministic ID order so
    // an account being re-enabled or deactivated concurrently cannot race past this check.
    const activeRoleAdminIds = members
      .filter((m) => m.role === 'project_admin' && m.state === 'active')
      .map((m) => m.user_id);
    const userIdsToLock = [...new Set([...activeRoleAdminIds, targetUserId])].sort();

    const lockedUsers = await trx
      .selectFrom('users')
      .select(['id', 'name', 'email', 'disabled_at'])
      .where('id', 'in', userIdsToLock)
      .orderBy('id', 'asc')
      .forNoKeyUpdate()
      .execute();
    const usersById = new Map(lockedUsers.map((u) => [u.id, u]));

    const hasActiveAdmin = activeRoleAdminIds.some((id) => {
      const u = usersById.get(id);
      return u !== undefined && u.disabled_at === null;
    });
    if (hasActiveAdmin) {
      return { ok: false, status: 409, code: 'has_active_admin' };
    }

    const targetUser = usersById.get(targetUserId);
    if (!targetUser) {
      return { ok: false, status: 404, code: 'user_not_found' };
    }
    if (targetUser.disabled_at !== null) {
      return { ok: false, status: 409, code: 'user_inactive' };
    }

    const previousMember = members.find((m) => m.user_id === targetUser.id);
    const wasActiveMember = previousMember?.state === 'active';

    // When a previously removed or invited account is made admin, clear any stale party,
    // project-scoped group, and direct lane rows so they never silently regain access to an
    // old side's private comments or notifications. An already-active member keeps theirs.
    if (!wasActiveMember) {
      const projectGroups = await trx
        .selectFrom('groups')
        .select('id')
        .where('project_id', '=', projectId)
        .execute();
      if (projectGroups.length > 0) {
        await trx
          .deleteFrom('group_members')
          .where('user_id', '=', targetUser.id)
          .where(
            'group_id',
            'in',
            projectGroups.map((g) => g.id),
          )
          .execute();
      }
      const projectLanes = await trx
        .selectFrom('lanes')
        .select('id')
        .where('project_id', '=', projectId)
        .execute();
      if (projectLanes.length > 0) {
        await trx
          .deleteFrom('lane_members')
          .where('subject_kind', '=', 'user')
          .where('subject_id', '=', targetUser.id)
          .where(
            'lane_id',
            'in',
            projectLanes.map((l) => l.id),
          )
          .execute();
      }
    }

    await trx
      .insertInto('project_members')
      .values({
        project_id: projectId,
        user_id: targetUser.id,
        party_id: null,
        role: 'project_admin',
        state: 'active',
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['project_id', 'user_id']).doUpdateSet({
          role: 'project_admin',
          state: 'active',
          updated_at: now,
          ...(wasActiveMember ? {} : { party_id: null }),
        }),
      )
      .execute();

    await appendProjectAuditEvent(trx, {
      projectId,
      actorId: actor.id,
      opType: 'access.changed',
      entityId: targetUser.id,
      payload: {
        type: 'access.changed',
        action: 'assign_admin',
        userId: targetUser.id,
        displayName: targetUser.name,
        previousRole: wasActiveMember ? previousMember.role : null,
        nextRole: 'project_admin',
        hadNoActiveAdmin: true,
      },
      now,
    });

    const dispatches: PendingChannelDispatch[] = [];

    // Follow acceptInvite's rule: if the new admin is not already on a side, add them to the
    // default scope's single unambiguous lane (with the same audit event and lane-join notice).
    // With more than one lane, leave them off every side so they are added explicitly in Process.
    const currentLanes = await loadUserLanesInProject(trx, projectId, targetUser.id);
    if (currentLanes.length === 0) {
      const defaultScope = await trx
        .selectFrom('scopes')
        .select('id')
        .where('project_id', '=', projectId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .executeTakeFirst();
      if (defaultScope) {
        const scopeLanes = await trx
          .selectFrom('lanes')
          .select(['id', 'name', 'scope_id'])
          .where('project_id', '=', projectId)
          .where('scope_id', '=', defaultScope.id)
          .execute();
        if (scopeLanes.length === 1) {
          const lane = scopeLanes[0]!;
          const inserted = await trx
            .insertInto('lane_members')
            .values({
              lane_id: lane.id,
              subject_kind: 'user',
              subject_id: targetUser.id,
            })
            .onConflict((oc) => oc.doNothing())
            .returning('lane_id')
            .executeTakeFirst();
          if (inserted) {
            await appendProjectAuditEvent(trx, {
              projectId,
              actorId: actor.id,
              opType: 'lane.member_joined',
              entityId: targetUser.id,
              laneId: lane.id,
              payload: {
                type: 'lane.member_joined',
                scopeId: lane.scope_id,
                laneId: lane.id,
                laneName: lane.name,
                userId: targetUser.id,
                displayName: targetUser.name,
              },
              now,
            });
            const laneRecipients = await loadActiveLaneRecipients(trx, projectId, lane.id, targetUser.id);
            if (laneRecipients.length > 0) {
              const laneNotification: RecordNotificationInput = {
                projectId,
                scopeId: lane.scope_id,
                laneId: lane.id,
                kind: 'lane_join',
                title: `${targetUser.name} joined your side`,
                body: `${targetUser.name} joined your side (${lane.name}).`,
              };
              const persistedLane = await insertUserNotificationsInTx(trx, laneRecipients, laneNotification, now);
              dispatches.push({ recipients: persistedLane, notification: laneNotification });
            }
          }
        }
      }
    }

    const activeRecipients = await trx
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .select(['users.id as userId', 'users.email as email'])
      .where('project_members.project_id', '=', projectId)
      .where('project_members.state', '=', 'active')
      .where('users.disabled_at', 'is', null)
      .execute();

    const adminNotification: RecordNotificationInput = {
      projectId,
      scopeId: null,
      laneId: null,
      kind: 'project_admin_assigned',
      title: 'Project admin assigned',
      body: `${actor.name} made ${targetUser.name} an admin of ${project.name}, which had no admin`,
    };

    const persistedRecipients = await insertUserNotificationsInTx(trx, activeRecipients, adminNotification, now);
    dispatches.push({ recipients: persistedRecipients, notification: adminNotification });

    return {
      ok: true,
      assigned: { userId: targetUser.id, name: targetUser.name },
      dispatches,
    };
  });

  if (!outcome.ok) {
    return outcome;
  }

  for (const item of outcome.dispatches) {
    await dispatchNotificationChannels(item.recipients, item.notification, deps, now);
  }

  return { ok: true, assigned: outcome.assigned };
}
