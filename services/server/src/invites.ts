import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  createSession,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  type SessionClientInfo,
  type UserProfile,
} from './auth.ts';
import type { Database, ProjectRole } from './db.ts';
import {
  appendProjectAuditEvent,
  dispatchLaneJoinNotifications,
  loadActiveLaneRecipients,
  type PendingLaneJoinNotification,
} from './accessPreview.ts';
import type { Logger } from 'pino';
import type { NotificationSink } from './notifications.ts';
import {
  dispatchNotificationChannels,
  insertUserNotificationsInTx,
  loadActiveProjectRecipients,
  runNotificationInSavepoint,
  type NotificationRecipient,
  type RecordNotificationInput,
} from './notificationStore.ts';
import type { EmailTransport } from './smtpMailer.ts';
import { clearProjectLinks } from './projectLinks.ts';
import { lockProject } from './projectLock.ts';
import { buildMemberJoinedNotification } from './projectNotifications.ts';

export interface CreateInviteInput {
  email?: string | null;
  name?: string | null;
  projectId?: string | null;
  scopeId?: string | null;
  role?: 'user' | 'admin';
  projectRole?: ProjectRole | null;
  createdBy?: string | null;
  ttlMs?: number;
}

export interface CreatedInvite {
  id: string;
  token: string;
  email: string | null;
  name: string | null;
  projectRole: ProjectRole | null;
  expiresAt: Date;
  createdAt: Date;
}

export type InvitePreviewResult =
  | {
      ok: true;
      invite: {
        email: string | null;
        name: string | null;
        projectName: string | null;
        scopeName: string | null;
        projectRole: ProjectRole | null;
        hasAccount: boolean;
        expiresAt: string;
      };
    }
  | { ok: false; code: 'invite_not_found' | 'invite_expired' | 'invite_already_accepted' | 'invite_revoked' };

export type AcceptInviteResult =
  | {
      ok: true;
      user: UserProfile;
      session?: { sessionId: string; token: string; expiresAt: Date };
    }
  | {
      ok: false;
      status: number;
      code:
        | 'invite_not_found'
        | 'invite_expired'
        | 'invite_already_accepted'
        | 'invite_revoked'
        | 'already_member'
        | 'lane_unresolved'
        | 'email_mismatch'
        | 'account_exists'
        | 'invalid_email'
        | 'invalid_password'
        | 'invalid_name';
    };

export interface AccessibleProject {
  id: string;
  name: string;
  number: string | null;
  description: string | null;
  role: ProjectRole | null;
  hasActiveAdmin: boolean;
  canAssignAdmin?: boolean;
  needsSide?: boolean;
  /** With `needsSide`: the project has only one side. */
  oneSide?: boolean;
  createdAt: string;
  /** Who to ask when the server cannot be reached. Absent for a project the person is not on. */
  admins?: Contact[];
}

export interface Contact {
  name: string;
  email: string;
}

export interface AccessibleSession {
  id: string;
  projectId: string;
  projectName: string;
  kind: 'review' | 'session';
  name: string;
  state: 'open' | 'locked' | 'closed' | null;
  createdAt: string;
}

const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isValidEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 320 || /\s/.test(trimmed)) return false;
  const atIndex = trimmed.indexOf('@');
  return atIndex > 0 && atIndex < trimmed.length - 1;
}

export async function createInvite(db: Kysely<Database>, input: CreateInviteInput): Promise<CreatedInvite> {
  const rawEmail = input.email === undefined || input.email === null ? null : input.email.trim();
  const email = rawEmail && rawEmail.length > 0 ? rawEmail : null;
  if (email !== null && !isValidEmail(email)) {
    throw new Error('A valid email address is required');
  }
  const role = input.role ?? 'user';
  // Mirrors invites_link_only_check: a bearer link may only add an ordinary user to a project.
  if (email === null && (!input.projectId || role !== 'user')) {
    throw new Error('An invite without an email must be a project invite with the user role');
  }
  const id = randomUUID();
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? DEFAULT_INVITE_TTL_MS));
  const name = input.name?.trim() || null;
  const projectRole: ProjectRole | null =
    input.projectRole ?? (input.projectId ? 'reviewer' : null);

  await db
    .insertInto('invites')
    .values({
      id,
      token_hash: tokenHash,
      email,
      email_lower: email ? email.toLowerCase() : null,
      name,
      project_id: input.projectId ?? null,
      scope_id: input.scopeId ?? null,
      role,
      project_role: projectRole,
      revoked_at: null,
      created_by: input.createdBy ?? null,
      expires_at: expiresAt,
      accepted_at: null,
      accepted_by: null,
    })
    .execute();

  return { id, token, email, name, projectRole, expiresAt, createdAt: now };
}

export async function previewInvite(db: Kysely<Database>, rawToken: string): Promise<InvitePreviewResult> {
  const token = rawToken.trim();
  if (!token) return { ok: false, code: 'invite_not_found' };

  const tokenHash = hashSessionToken(token);
  const row = await db
    .selectFrom('invites')
    .leftJoin('projects', 'projects.id', 'invites.project_id')
    .leftJoin('scopes', 'scopes.id', 'invites.scope_id')
    .select([
      'invites.email as email',
      'invites.email_lower as email_lower',
      'invites.name as name',
      'invites.project_role as project_role',
      'invites.expires_at as expires_at',
      'invites.accepted_at as accepted_at',
      'invites.revoked_at as revoked_at',
      'projects.name as project_name',
      'scopes.name as scope_name',
    ])
    .where('invites.token_hash', '=', tokenHash)
    .executeTakeFirst();

  if (!row) return { ok: false, code: 'invite_not_found' };
  if (row.accepted_at !== null) return { ok: false, code: 'invite_already_accepted' };
  if (row.revoked_at !== null) return { ok: false, code: 'invite_revoked' };
  if (row.expires_at.getTime() <= Date.now()) return { ok: false, code: 'invite_expired' };

  const existingUser = row.email_lower
    ? await db
        .selectFrom('users')
        .select('id')
        .where('email_lower', '=', row.email_lower)
        .executeTakeFirst()
    : undefined;

  return {
    ok: true,
    invite: {
      email: row.email,
      name: row.name,
      projectName: row.project_name ?? null,
      scopeName: row.scope_name ?? null,
      projectRole: row.project_role ?? null,
      hasAccount: existingUser !== undefined,
      expiresAt: row.expires_at.toISOString(),
    },
  };
}

/**
 * Backstop for revocation: a project invite is only as good as its creator's authority when it is
 * used. The creator must be enabled and still an active project admin. A server admin who has never
 * been a member of the project (an invite made by an operator, not through the project routes) also
 * counts. An invite with no creator on record is refused.
 */
async function creatorMayStillInvite(
  trx: Transaction<Database>,
  projectId: string,
  creatorId: string | null,
): Promise<boolean> {
  if (creatorId === null) return false;
  const creator = await trx
    .selectFrom('users')
    .leftJoin('project_members', (join) =>
      join.onRef('project_members.user_id', '=', 'users.id').on('project_members.project_id', '=', projectId),
    )
    .select([
      'users.is_admin as is_admin',
      'users.disabled_at as disabled_at',
      'project_members.role as role',
      'project_members.state as state',
    ])
    .where('users.id', '=', creatorId)
    .executeTakeFirst();
  if (!creator || creator.disabled_at !== null) return false;
  if (creator.state === null) return creator.is_admin;
  return creator.state === 'active' && creator.role === 'project_admin';
}

/**
 * The lanes of the scope an invite points at: its own scope, or else the project's default (oldest)
 * scope.
 *
 * Choosing a lane: invites do not name one yet, so a new member only joins an unambiguous target,
 * the scope's single lane. Several lanes mean a wall, and joining all of them, or guessing one,
 * would put the user on a side nobody chose, so the caller refuses the invite. Once invites carry a
 * lane id, the inviting admin chooses the lane and that id replaces this rule.
 */
async function targetScopeLanes(
  trx: Transaction<Database>,
  projectId: string,
  inviteScopeId: string | null,
): Promise<{ id: string; name: string; scopeId: string }[]> {
  let scopeId = inviteScopeId;
  if (scopeId === null) {
    const defaultScope = await trx
      .selectFrom('scopes')
      .select('id')
      .where('project_id', '=', projectId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (!defaultScope) return [];
    scopeId = defaultScope.id;
  }
  const lanes = await trx
    .selectFrom('lanes')
    .select(['id', 'name', 'scope_id'])
    .where('project_id', '=', projectId)
    .where('scope_id', '=', scopeId)
    .execute();
  return lanes.map((lane) => ({ id: lane.id, name: lane.name, scopeId: lane.scope_id }));
}

export async function acceptInvite(
  db: Kysely<Database>,
  rawToken: string,
  options: {
    signedInUser: UserProfile | null;
    email?: string;
    name?: string;
    password?: string;
    sessionTtlMs: number;
    /** Browser details kept with the session this creates for a new account. */
    sessionClient?: SessionClientInfo;
    /**
     * Signs a new account in some other way than with a web session: no web session is created, and
     * this runs in the transaction that creates the account and spends the invite, so a failure
     * leaves neither.
     */
    signInNewAccount?: (trx: Transaction<Database>, userId: string) => Promise<void>;
    /** Optional notification sink for lane-join notices. */
    notifications?: NotificationSink;
    /** Optional email transport for lane-join notices. */
    emailTransport?: EmailTransport;
    logger?: Logger;
  },
): Promise<AcceptInviteResult> {
  const token = rawToken.trim();
  if (!token) return { ok: false, status: 404, code: 'invite_not_found' };

  const tokenHash = hashSessionToken(token);

  // Pre-check invite existence, expiry, acceptance, and existing account before hashing
  // so bogus/expired/used tokens never trigger argon2id work or return 400 invalid_password.
  const precheckNow = new Date();
  const precheckInvite = await db
    .selectFrom('invites')
    .select(['email', 'email_lower', 'project_id', 'expires_at', 'accepted_at', 'revoked_at'])
    .where('token_hash', '=', tokenHash)
    .executeTakeFirst();

  if (!precheckInvite) return { ok: false, status: 404, code: 'invite_not_found' };
  if (precheckInvite.accepted_at !== null) return { ok: false, status: 409, code: 'invite_already_accepted' };
  if (precheckInvite.revoked_at !== null) return { ok: false, status: 410, code: 'invite_revoked' };
  if (precheckInvite.expires_at.getTime() <= precheckNow.getTime()) {
    return { ok: false, status: 410, code: 'invite_expired' };
  }

  // Hash the password before opening the transaction so we don't hold a DB row lock during argon2id.
  let preparedPasswordHash: string | null = null;
  let suppliedEmail: string | null = null;
  if (!options.signedInUser) {
    let targetEmailLower = precheckInvite.email_lower;
    if (targetEmailLower === null) {
      const candidate = options.email?.trim() ?? '';
      if (!isValidEmail(candidate)) {
        return { ok: false, status: 400, code: 'invalid_email' };
      }
      suppliedEmail = candidate;
      targetEmailLower = candidate.toLowerCase();
    }

    // Checked before the account lookup, so a request with no usable password gets the same answer
    // whether or not the address has an account.
    if (typeof options.password !== 'string' || options.password.length < 8) {
      return { ok: false, status: 400, code: 'invalid_password' };
    }

    const existingPrecheck = await db
      .selectFrom('users')
      .select('id')
      .where('email_lower', '=', targetEmailLower)
      .executeTakeFirst();
    if (existingPrecheck) {
      return { ok: false, status: 409, code: 'account_exists' };
    }
    preparedPasswordHash = await hashPassword(options.password);
  }

  const now = new Date();
  let pendingNotifications: PendingLaneJoinNotification[] = [];
  let pendingJoinedNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput; now: Date } | null = null;
  const txResult = await db.transaction().execute(async (trx): Promise<
    | Extract<AcceptInviteResult, { ok: true }>
    | { ok: false; status: number; code: Extract<AcceptInviteResult, { ok: false }>['code'] }
  > => {
    // Returning a refusal commits the transaction, so every refusal below comes before the first
    // write. The project lock comes before the invite row lock (see lockProject).
    if (precheckInvite.project_id !== null) {
      await lockProject(trx, precheckInvite.project_id);
    }

    const invite = await trx
      .selectFrom('invites')
      .select([
        'id',
        'email',
        'email_lower',
        'name',
        'project_id',
        'scope_id',
        'role',
        'project_role',
        'created_by',
        'expires_at',
        'accepted_at',
        'revoked_at',
      ])
      .where('token_hash', '=', tokenHash)
      .forUpdate()
      .executeTakeFirst();

    if (!invite) return { ok: false, status: 404, code: 'invite_not_found' };
    if (invite.accepted_at !== null) return { ok: false, status: 409, code: 'invite_already_accepted' };
    if (invite.revoked_at !== null) return { ok: false, status: 410, code: 'invite_revoked' };
    if (invite.expires_at.getTime() <= now.getTime()) return { ok: false, status: 410, code: 'invite_expired' };

    let user: UserProfile;
    let needsSession = false;

    if (
      options.signedInUser &&
      invite.email_lower !== null &&
      options.signedInUser.email.trim().toLowerCase() !== invite.email_lower
    ) {
      return { ok: false, status: 403, code: 'email_mismatch' };
    }

    let targetLanes: { id: string; name: string; scopeId: string }[] = [];
    let comingBack = false;
    if (invite.project_id) {
      if (!(await creatorMayStillInvite(trx, invite.project_id, invite.created_by))) {
        return { ok: false, status: 410, code: 'invite_revoked' };
      }
      // An invite adds a member; it never changes one. Overwriting an active member's role would
      // let a stale or test link demote them, and would bypass the last-admin guard. The invite
      // stays unused, and role changes go through the members routes. A new account cannot be a
      // member yet, so only a signed-in user needs the check.
      if (options.signedInUser) {
        const membership = await trx
          .selectFrom('project_members')
          .select('state')
          .where('project_id', '=', invite.project_id)
          .where('user_id', '=', options.signedInUser.id)
          .executeTakeFirst();
        if (membership?.state === 'active') {
          return { ok: false, status: 409, code: 'already_member' };
        }
        comingBack = membership !== undefined;
      }
      targetLanes = await targetScopeLanes(trx, invite.project_id, invite.scope_id);
      if (targetLanes.length > 1) {
        return { ok: false, status: 409, code: 'lane_unresolved' };
      }
    }

    if (options.signedInUser) {
      user = options.signedInUser;
    } else {
      const targetEmail = invite.email ?? suppliedEmail ?? '';
      const targetEmailLower = invite.email_lower ?? targetEmail.toLowerCase();
      if (!targetEmail || !isValidEmail(targetEmail)) {
        return { ok: false, status: 400, code: 'invalid_email' };
      }

      const existing = await trx
        .selectFrom('users')
        .select('id')
        .where('email_lower', '=', targetEmailLower)
        .executeTakeFirst();
      if (existing) {
        return { ok: false, status: 409, code: 'account_exists' };
      }
      if (!preparedPasswordHash) {
        return { ok: false, status: 400, code: 'invalid_password' };
      }
      const displayName = (options.name?.trim() || invite.name?.trim() || targetEmail.split('@')[0] || '').trim();
      if (!displayName) {
        return { ok: false, status: 400, code: 'invalid_name' };
      }

      const id = randomUUID();
      const isAdmin = invite.role === 'admin';
      const inserted = await trx
        .insertInto('users')
        .values({
          id,
          email: targetEmail,
          email_lower: targetEmailLower,
          name: displayName,
          password_hash: preparedPasswordHash,
          role: invite.role,
          is_admin: isAdmin,
          disabled_at: null,
        })
        .onConflict((oc) => oc.column('email_lower').doNothing())
        .returning('id')
        .executeTakeFirst();

      if (!inserted) {
        return { ok: false, status: 409, code: 'account_exists' };
      }

      user = {
        id,
        email: targetEmail,
        name: displayName,
        role: invite.role,
        isAdmin,
      };
      needsSession = true;
    }

    if (invite.project_id) {
      const projectRole: ProjectRole = invite.project_role ?? 'reviewer';
      // Somebody removed before removal cleared these still has them.
      if (comingBack) await clearProjectLinks(trx, invite.project_id, user.id);
      await trx
        .insertInto('project_members')
        .values({
          project_id: invite.project_id,
          user_id: user.id,
          party_id: null,
          role: projectRole,
          state: 'active',
        })
        .onConflict((oc) =>
          oc.columns(['project_id', 'user_id']).doUpdateSet({
            role: projectRole,
            state: 'active',
            updated_at: now,
          }),
        )
        .execute();

      const laneJoinUserIds = new Set<string>([user.id]);
      for (const lane of targetLanes) {
        const inserted = await trx
          .insertInto('lane_members')
          .values({
            lane_id: lane.id,
            subject_kind: 'user',
            subject_id: user.id,
          })
          .onConflict((oc) => oc.doNothing())
          .returning('lane_id')
          .executeTakeFirst();
        if (inserted) {
          await appendProjectAuditEvent(trx, {
            projectId: invite.project_id,
            actorId: invite.created_by ?? user.id,
            opType: 'lane.member_joined',
            entityId: user.id,
            laneId: lane.id,
            payload: {
              type: 'lane.member_joined',
              scopeId: lane.scopeId,
              laneId: lane.id,
              laneName: lane.name,
              userId: user.id,
              displayName: user.name,
            },
            now,
          });
          const recipients = await loadActiveLaneRecipients(trx, invite.project_id, lane.id, user.id);
          if (recipients.length > 0) {
            for (const r of recipients) laneJoinUserIds.add(r.userId);
            pendingNotifications.push({
              projectId: invite.project_id,
              scopeId: lane.scopeId,
              laneId: lane.id,
              laneName: lane.name,
              joinedUserId: user.id,
              joinedDisplayName: user.name,
              recipientUsers: recipients,
              singleSide: targetLanes.length === 1,
            });
          }
        }
      }

      pendingJoinedNotif = await runNotificationInSavepoint(trx, options.logger, async () => {
        const otherMembers = await loadActiveProjectRecipients(trx, invite.project_id!, {
          excludeUserIds: [...laneJoinUserIds],
        });
        if (otherMembers.length === 0) return null;
        const projectRow = await trx
          .selectFrom('projects')
          .select('name')
          .where('id', '=', invite.project_id!)
          .executeTakeFirst();
        const input = buildMemberJoinedNotification({
          projectId: invite.project_id!,
          projectName: projectRow?.name ?? '',
          actorUserId: user.id,
          actorName: user.name,
          role: projectRole,
        });
        const written = await insertUserNotificationsInTx(trx, otherMembers, input, now);
        return written.length > 0 ? { recipients: written, input, now } : null;
      });
    }

    await trx
      .updateTable('invites')
      .set({
        accepted_at: now,
        accepted_by: user.id,
      })
      .where('id', '=', invite.id)
      .execute();

    // With the account, not after it: a password reset cannot see the account until this commits,
    // and then finds what was created for it too.
    if (needsSession && options.signInNewAccount) {
      await options.signInNewAccount(trx, user.id);
      needsSession = false;
    }
    const session = needsSession
      ? await createSession(trx, user.id, options.sessionTtlMs, options.sessionClient)
      : undefined;

    return session ? { ok: true, user, session } : { ok: true, user };
  });

  if (!txResult.ok) {
    return txResult;
  }

  await dispatchLaneJoinNotifications(options.notifications, pendingNotifications, {
    db,
    emailTransport: options.emailTransport,
    logger: options.logger,
  });
  if (pendingJoinedNotif) {
    const { recipients, input, now: joinedAt } = pendingJoinedNotif as {
      recipients: NotificationRecipient[];
      input: RecordNotificationInput;
      now: Date;
    };
    await dispatchNotificationChannels(
      recipients,
      input,
      { sink: options.notifications, emailTransport: options.emailTransport, logger: options.logger },
      joinedAt,
    );
  }

  return txResult;
}

export async function listAccessibleSessions(
  db: Kysely<Database>,
  user: UserProfile,
  /** Set for a server the desktop app runs on someone's computer. */
  { hosted = false }: { hosted?: boolean } = {},
): Promise<{ projects: AccessibleProject[]; sessions: AccessibleSession[]; hostedBy?: Contact }> {
  const projectRows = user.isAdmin
    ? await db
        .selectFrom('projects')
        .leftJoin('project_members', (join) =>
          join
            .onRef('project_members.project_id', '=', 'projects.id')
            .on('project_members.user_id', '=', user.id)
            .on('project_members.state', '=', 'active'),
        )
        .select([
          'projects.id as id',
          'projects.name as name',
          'projects.number as number',
          'projects.description as description',
          'projects.created_at as created_at',
          'project_members.role as role',
        ])
        .where('projects.archived_at', 'is', null)
        .orderBy('projects.created_at', 'desc')
        .execute()
    : await db
        .selectFrom('projects')
        .innerJoin('project_members', 'project_members.project_id', 'projects.id')
        .select([
          'projects.id as id',
          'projects.name as name',
          'projects.number as number',
          'projects.description as description',
          'projects.created_at as created_at',
          'project_members.role as role',
        ])
        .where('project_members.user_id', '=', user.id)
        .where('project_members.state', '=', 'active')
        .where('projects.archived_at', 'is', null)
        .orderBy('projects.created_at', 'desc')
        .execute();

  if (projectRows.length === 0) {
    return { projects: [], sessions: [] };
  }

  const projectIds = projectRows.map((p) => p.id);
  const activeAdminRows = await db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select('project_members.project_id as project_id')
    .distinct()
    .where('project_members.project_id', 'in', projectIds)
    .where('project_members.role', '=', 'project_admin')
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .execute();
  const projectsWithActiveAdmin = new Set(activeAdminRows.map((r) => r.project_id));

  const memberProjectIds = projectRows.filter((row) => row.role !== null).map((row) => row.id);
  const memberProjectsWithLane = new Set<string>();
  if (memberProjectIds.length > 0) {
    const laneProjectRows = await db
      .selectFrom('lanes')
      .innerJoin('lane_members', 'lane_members.lane_id', 'lanes.id')
      .innerJoin('project_members', (join) =>
        join
          .onRef('project_members.project_id', '=', 'lanes.project_id')
          .on('project_members.user_id', '=', user.id)
          .on('project_members.state', '=', 'active'),
      )
      .select('lanes.project_id as project_id')
      .distinct()
      .where('lanes.project_id', 'in', memberProjectIds)
      .where(sql<boolean>`(
        (lane_members.subject_kind = 'user' AND lane_members.subject_id = ${user.id})
        OR (
          lane_members.subject_kind = 'party'
          AND project_members.party_id IS NOT NULL
          AND lane_members.subject_id = project_members.party_id
        )
        OR (
          lane_members.subject_kind = 'group'
          AND EXISTS (
            SELECT 1
            FROM group_members gm
            JOIN groups g ON g.id = gm.group_id
            WHERE gm.group_id = lane_members.subject_id
              AND gm.user_id = ${user.id}
              AND g.project_id = lanes.project_id
          )
        )
      )`)
      .execute();
    for (const r of laneProjectRows) memberProjectsWithLane.add(r.project_id);
  }

  const withoutLane = memberProjectIds.filter((id) => !memberProjectsWithLane.has(id));
  const laneCounts = withoutLane.length
    ? await db
        .selectFrom('lanes')
        .select(['project_id', (eb) => eb.fn.count<string>('id').as('count')])
        .where('project_id', 'in', withoutLane)
        .groupBy(['project_id', 'scope_id'])
        .execute()
    : [];
  const manySided = new Set(laneCounts.filter((row) => Number(row.count) > 1).map((row) => row.project_id));

  const projects: AccessibleProject[] = projectRows.map((row) => {
    const hasActiveAdmin = projectsWithActiveAdmin.has(row.id);
    const needsSide = row.role !== null && !memberProjectsWithLane.has(row.id);
    return {
      id: row.id,
      name: row.name,
      number: row.number,
      description: row.description,
      role: row.role ?? null,
      hasActiveAdmin,
      ...(user.isAdmin && !hasActiveAdmin ? { canAssignAdmin: true } : {}),
      ...(needsSide ? { needsSide: true } : {}),
      ...(needsSide && !manySided.has(row.id) ? { oneSide: true } : {}),
      createdAt: row.created_at.toISOString(),
    };
  });

  // Only people the person is shown already, among the members of their own projects.
  const own = projects.filter((p) => p.role !== null);
  const hostedBy = await addContacts(db, own, hosted);

  const projectNames = new Map(projects.map((p) => [p.id, p.name]));

  const scopeRows = await db
    .selectFrom('scopes')
    .select(['id', 'project_id', 'kind', 'name', 'session_state', 'created_at'])
    .where('project_id', 'in', projectIds)
    .orderBy('created_at', 'desc')
    .execute();

  const sessions: AccessibleSession[] = scopeRows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    projectName: projectNames.get(row.project_id) ?? '',
    kind: row.kind,
    name: row.name,
    state: row.session_state,
    createdAt: row.created_at.toISOString(),
  }));

  return { projects, sessions, ...(hostedBy ? { hostedBy } : {}) };
}

/**
 * Gives each of these projects its admins, and on a hosted server returns the person hosting it (the
 * first server admin, made at setup) if they are on one of them. Somebody sharing no project with
 * them is not told here. Somebody who may not create projects is still told a server admin's name,
 * with or without a project (serverAdminName, projectCreation.ts), which is usually this person.
 */
async function addContacts(db: Kysely<Database>, projects: AccessibleProject[], hosted: boolean): Promise<Contact | undefined> {
  if (!projects.length) return undefined;
  const ids = projects.map((p) => p.id);
  const members = () =>
    db
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .where('project_members.project_id', 'in', ids)
      .where('project_members.state', '=', 'active')
      .where('users.disabled_at', 'is', null);

  const admins = await members()
    .select(['project_members.project_id as project_id', 'users.name as name', 'users.email as email'])
    .where('project_members.role', '=', 'project_admin')
    .orderBy('project_members.created_at', 'asc')
    .execute();
  for (const project of projects) {
    project.admins = admins.filter((a) => a.project_id === project.id).map(({ name, email }) => ({ name, email }));
  }

  if (!hosted) return undefined;
  const host = await db.selectFrom('users').select('id').where('is_admin', '=', true).orderBy('created_at', 'asc').limit(1).executeTakeFirst();
  if (!host) return undefined;
  return members().select(['users.name as name', 'users.email as email']).where('users.id', '=', host.id).limit(1).executeTakeFirst();
}
