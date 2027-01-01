import { randomUUID } from 'node:crypto';
import type { AnyOperation } from '@nb/ops';
import type { Group, LaneConfig, LaneMemberRef, Party, ProcessConfig } from '@nb/policy';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import type { Broadcaster, StreamEvent } from './broadcaster.ts';
import type { Database, ProjectRole } from './db.ts';
import { DEFAULT_CLOSING, loadProjectStatuses } from './documentAccess.ts';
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
import {
  dispatchLaneJoinNotifications,
  recordProcessAccessEvents,
  type PendingLaneJoinNotification,
} from './accessPreview.ts';
import { lockProject } from './projectLock.ts';
import { buildProcessUpdatedNotification } from './projectNotifications.ts';
import { retryTransient } from './txRetry.ts';
import {
  assignIds,
  buildPreset,
  buildViewAsPreview,
  derivedSettings,
  detectPreset,
  partyVisibilityRows,
  processAuditDiff,
  processConfigFor,
  projectConfigFor,
  redactSettingsFor,
  settingsVersion,
  validateProcessSettings,
  widenedLanes,
  type Perspective,
  type ProcessDirectory,
  type ProcessIssue,
  type ProcessPerson,
  type ProcessPresetId,
  type ProcessReport,
  type ProcessSettings,
  type ScopeIdentity,
  type ViewAsPreview,
} from './processSettings.ts';

/*
 * Reads and writes one scope's process in the lane, route and scope rows. A save is one
 * transaction under the project lock: it is validated against what is stored, then applied.
 * Nothing it writes touches an item, an item's audience rows, or a release, so default draft
 * visibility applies only to new work, while side membership and firm visibility also govern
 * existing items already shared within a side (`internal` access rows) at read time.
 */

type Db = Kysely<Database> | Transaction<Database>;

export type ProcessError = {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code:
    | 'not_found'
    | 'forbidden'
    | 'invalid_process'
    | 'stale_settings'
    | 'lane_in_use'
    | 'gate_in_use'
    | 'session_not_open'
    | 'invalid_request';
  issues?: ProcessIssue[];
  /** For `lane_in_use`: the sides that have work on them and so cannot be removed. */
  laneIds?: string[];
  /** For `gate_in_use`: the routes that have releases recorded on them and so cannot be removed. */
  gateIds?: string[];
};

/** Who may change a project's process. The project role is the only grant the server stores. */
export const canManageProcess = (role: ProjectRole): boolean => role === 'project_admin';

export interface LoadedProcess {
  projectId: string;
  scope: ScopeIdentity & { name: string };
  directory: ProcessDirectory;
  settings: ProcessSettings;
  /** The parent review's configuration, for a session that belongs to one. */
  parentReview?: ProcessConfig;
}

interface ScopeRow {
  id: string;
  kind: 'review' | 'session';
  name: string;
  parent_review_id: string | null;
  document_set_id: string | null;
  session_state: 'open' | 'locked' | 'closed' | null;
  default_draft_visibility: 'private' | 'lane';
  tick_closes_issue: boolean;
  allow_amendment_while_open: boolean;
  only_author_may_edit: boolean;
  reviewers_may_edit_any: boolean;
  closing_json: unknown;
}

const SCOPE_COLUMNS = [
  'id',
  'kind',
  'name',
  'parent_review_id',
  'document_set_id',
  'session_state',
  'default_draft_visibility',
  'tick_closes_issue',
  'allow_amendment_while_open',
  'only_author_may_edit',
  'reviewers_may_edit_any',
  'closing_json',
] as const;

/** The scope a request names, or the project's default (oldest) scope, which is the one people work in. */
async function findScope(db: Db, projectId: string, scopeId: string | undefined): Promise<ScopeRow | undefined> {
  let q = db.selectFrom('scopes').select(SCOPE_COLUMNS).where('project_id', '=', projectId);
  q = scopeId === undefined ? q.orderBy('created_at', 'asc').orderBy('id', 'asc') : q.where('id', '=', scopeId);
  return q.executeTakeFirst();
}

function closingFrom(stored: unknown): ProcessSettings['closing'] {
  const c = stored as { allowedClosers?: unknown; closerNotResponder?: unknown } | null;
  if (!c || !Array.isArray(c.allowedClosers)) return DEFAULT_CLOSING;
  return {
    allowedClosers: c.allowedClosers as ProcessSettings['closing']['allowedClosers'],
    ...(c.closerNotResponder === true ? { closerNotResponder: true } : {}),
  };
}

export async function loadDirectory(db: Db, projectId: string): Promise<ProcessDirectory> {
  const [partyRows, groupRows, groupMemberRows, memberRows, statuses] = await Promise.all([
    db.selectFrom('parties').select(['id', 'name', 'contract_role']).where('project_id', '=', projectId).orderBy('name').orderBy('id').execute(),
    db.selectFrom('groups').select(['id', 'name', 'party_id']).where('project_id', '=', projectId).orderBy('name').orderBy('id').execute(),
    db
      .selectFrom('group_members')
      .innerJoin('groups', 'groups.id', 'group_members.group_id')
      .select(['group_members.group_id as group_id', 'group_members.user_id as user_id'])
      .where('groups.project_id', '=', projectId)
      .execute(),
    db
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .select([
        'project_members.user_id as user_id',
        'project_members.role as role',
        'project_members.state as state',
        'project_members.party_id as party_id',
        'users.name as name',
        'users.email as email',
      ])
      .where('project_members.project_id', '=', projectId)
      .where('project_members.state', 'in', ['active', 'invited'])
      .where('users.disabled_at', 'is', null)
      .orderBy('project_members.created_at', 'asc')
      .orderBy('project_members.user_id', 'asc')
      .execute(),
    loadProjectStatuses(db, projectId),
  ]);
  const groupsOf = new Map<string, string[]>();
  for (const row of groupMemberRows) groupsOf.set(row.user_id, [...(groupsOf.get(row.user_id) ?? []), row.group_id]);
  const people: ProcessPerson[] = memberRows.map((row) => ({
    userId: row.user_id,
    name: row.name,
    email: row.email,
    role: row.role,
    state: row.state === 'invited' ? 'invited' : 'active',
    partyId: row.party_id,
    groupIds: groupsOf.get(row.user_id) ?? [],
  }));
  const parties: Party[] = partyRows.map((p) => ({ id: p.id, name: p.name, contractRole: p.contract_role }));
  const groups: Group[] = groupRows.map((g) => ({ id: g.id, name: g.name, partyId: g.party_id }));
  return { people, parties, groups, statuses };
}

/** The sides, routes and rules stored for one scope, in the shape the editor and `@nb/policy` use. */
export async function loadSettings(db: Db, scope: ScopeRow): Promise<ProcessSettings> {
  const laneRows = await db
    .selectFrom('lanes')
    .select(['id', 'name', 'position', 'default_draft_visibility', 'party_visibility_mode', 'lead_party_id'])
    .where('scope_id', '=', scope.id)
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const laneIds = laneRows.map((l) => l.id);
  const [memberRows, pvRows, gateRows] = await Promise.all([
    laneIds.length ? db.selectFrom('lane_members').select(['lane_id', 'subject_kind', 'subject_id']).where('lane_id', 'in', laneIds).execute() : [],
    laneIds.length ? db.selectFrom('party_visibility').select(['lane_id', 'viewer_party_id', 'owner_party_id']).where('lane_id', 'in', laneIds).execute() : [],
    db.selectFrom('gates').selectAll().where('scope_id', '=', scope.id).execute(),
  ]);
  const gateIds = gateRows.map((g) => g.id);
  const [targetRows, checkerRows] = await Promise.all([
    gateIds.length ? db.selectFrom('gate_targets').select(['gate_id', 'to_lane_id']).where('gate_id', 'in', gateIds).execute() : [],
    gateIds.length ? db.selectFrom('gate_checkers').select(['gate_id', 'subject_kind', 'subject_id']).where('gate_id', 'in', gateIds).execute() : [],
  ]);

  const lanes: LaneConfig[] = laneRows.map((lane) => {
    const members: LaneMemberRef[] = memberRows
      .filter((m) => m.lane_id === lane.id)
      .map((m) => ({ kind: m.subject_kind, id: m.subject_id }) as LaneMemberRef)
      .sort((a, b) => (a.kind + a.id < b.kind + b.id ? -1 : 1));
    const out: LaneConfig = { id: lane.id, name: lane.name, members };
    if (lane.default_draft_visibility) out.defaultDraftVisibility = lane.default_draft_visibility;
    if (lane.party_visibility_mode !== 'open') {
      out.partyVisibility = {
        mode: lane.party_visibility_mode,
        ...(lane.lead_party_id ? { leadPartyId: lane.lead_party_id } : {}),
        ...(lane.party_visibility_mode === 'custom'
          ? {
              pairs: pvRows
                .filter((r) => r.lane_id === lane.id && r.viewer_party_id !== r.owner_party_id)
                .map((r) => ({ viewerPartyId: r.viewer_party_id, ownerPartyId: r.owner_party_id }))
                .sort((a, b) => (a.viewerPartyId + a.ownerPartyId < b.viewerPartyId + b.ownerPartyId ? -1 : 1)),
            }
          : {}),
      };
    }
    return out;
  });

  const laneIndex = new Map(laneIds.map((id, i) => [id, i]));
  const gates = gateRows
    .map((g) => {
      const toLaneIds = targetRows
        .filter((t) => t.gate_id === g.id)
        .map((t) => t.to_lane_id)
        .sort((a, b) => (laneIndex.get(a) ?? 0) - (laneIndex.get(b) ?? 0));
      const checkers = checkerRows
        .filter((c) => c.gate_id === g.id)
        .map((c) => ({ kind: c.subject_kind, id: c.subject_id }))
        .sort((a, b) => (a.kind + a.id < b.kind + b.id ? -1 : 1));
      const hasPowers =
        g.checker_can_approve ||
        g.checker_can_add_notes ||
        g.checker_can_return ||
        g.checker_can_edit_wording ||
        g.checker_can_delete ||
        g.originator_may_override_return ||
        g.originator_may_override_edit ||
        g.originator_may_override_delete ||
        !g.originator_sees_edits;
      return {
        id: g.id,
        name: g.name,
        fromLaneId: g.from_lane_id,
        toLaneIds,
        itemKinds: [...g.item_kinds],
        requiresCheck: g.requires_check,
        ...(checkers.length ? { checkers } : {}),
        ...(hasPowers
          ? {
              checkerPowers: {
                approve: g.checker_can_approve,
                addNotes: g.checker_can_add_notes,
                return: g.checker_can_return,
                editWording: g.checker_can_edit_wording,
                delete: g.checker_can_delete,
                originatorSeesEdits: g.originator_sees_edits,
                originatorMayOverride: {
                  return: g.originator_may_override_return,
                  edit: g.originator_may_override_edit,
                  delete: g.originator_may_override_delete,
                },
              },
            }
          : {}),
      };
    })
    .sort((a, b) => (laneIndex.get(a.fromLaneId) ?? 0) - (laneIndex.get(b.fromLaneId) ?? 0) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));

  return {
    defaultDraftVisibility: scope.default_draft_visibility,
    tickClosesIssue: scope.tick_closes_issue,
    allowAmendmentWhileOpen: scope.allow_amendment_while_open,
    onlyAuthorMayEdit: scope.only_author_may_edit === true,
    reviewersMayEditAny: scope.reviewers_may_edit_any === true,
    lanes,
    gates,
    closing: closingFrom(scope.closing_json),
  };
}

function identityOf(scope: ScopeRow): ScopeIdentity {
  return {
    id: scope.id,
    kind: scope.kind,
    parentReviewId: scope.parent_review_id,
    documentSetId: scope.document_set_id,
    sessionState: scope.session_state,
  };
}

/** One scope's process with the people it is about, or null when the project or scope is not there. */
export async function loadProcess(db: Db, projectId: string, scopeId?: string): Promise<LoadedProcess | null> {
  const scope = await findScope(db, projectId, scopeId);
  if (!scope) return null;
  const [directory, settings] = await Promise.all([loadDirectory(db, projectId), loadSettings(db, scope)]);
  let parentReview: ProcessConfig | undefined;
  if (scope.parent_review_id) {
    const parent = await findScope(db, projectId, scope.parent_review_id);
    if (parent && parent.kind === 'review') parentReview = processConfigFor(identityOf(parent), await loadSettings(db, parent));
  }
  return {
    projectId,
    scope: { ...identityOf(scope), name: scope.name },
    directory,
    settings,
    ...(parentReview ? { parentReview } : {}),
  };
}

export interface Caller {
  userId: string;
  role: ProjectRole;
}

/** The caller's role on the project, or null when they are not an active member of it. */
export async function callerOf(db: Db, projectId: string, userId: string): Promise<Caller | null> {
  const row = await db
    .selectFrom('projects')
    .innerJoin('project_members', 'project_members.project_id', 'projects.id')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select('project_members.role as role')
    .where('projects.id', '=', projectId)
    .where('projects.archived_at', 'is', null)
    .where('project_members.user_id', '=', userId)
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .executeTakeFirst();
  return row ? { userId, role: row.role } : null;
}

export function validateLoaded(loaded: LoadedProcess, settings: ProcessSettings): ProcessReport {
  const report = validateProcessSettings({
    projectId: loaded.projectId,
    directory: loaded.directory,
    identity: loaded.scope,
    settings,
    ...(loaded.parentReview ? { parentReview: loaded.parentReview } : {}),
  });
  if (
    loaded.scope.kind === 'session' &&
    loaded.scope.parentReviewId !== null &&
    !loaded.parentReview &&
    !report.issues.some((i) => i.code === 'missing_parent_review')
  ) {
    const missing: ProcessIssue = {
      severity: 'error',
      code: 'missing_parent_review',
      message: `Parent review "${loaded.scope.parentReviewId}" is needed to check this session`,
      targetId: loaded.scope.parentReviewId,
    };
    return { ok: false, issues: [missing, ...report.issues] };
  }
  return report;
}

function mergeReport(base: ProcessReport, extra: readonly ProcessIssue[]): ProcessReport {
  if (extra.length === 0) return base;
  const all = [...base.issues, ...extra];
  const ordered = [...all.filter((i) => i.severity === 'error'), ...all.filter((i) => i.severity === 'warning')];
  return { ok: ordered.every((i) => i.severity !== 'error'), issues: ordered };
}

/** Checks that narrowing a review scope does not leave any child session wider than its parent. */
async function childSessionIssues(db: Db, loaded: LoadedProcess, candidate: ProcessSettings): Promise<ProcessIssue[]> {
  if (loaded.scope.kind !== 'review') return [];
  const children = await db
    .selectFrom('scopes')
    .select(SCOPE_COLUMNS)
    .where('project_id', '=', loaded.projectId)
    .where('kind', '=', 'session')
    .where('parent_review_id', '=', loaded.scope.id)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  if (children.length === 0) return [];
  const candidateParent = processConfigFor(loaded.scope, candidate);
  const issues: ProcessIssue[] = [];
  for (const child of children) {
    const childSettings = await loadSettings(db, child);
    const report = validateProcessSettings({
      projectId: loaded.projectId,
      directory: loaded.directory,
      identity: identityOf(child),
      settings: childSettings,
      parentReview: candidateParent,
    });
    for (const issue of report.issues) {
      if (issue.severity === 'error' && issue.code.startsWith('session_')) {
        issues.push({
          severity: 'error',
          code: issue.code,
          message: `Session "${child.name}": ${issue.message}`,
          targetId: issue.targetId ?? child.id,
        });
      }
    }
  }
  return issues;
}

/** Warns when adding members or loosening firm visibility on a side that already has `internal` items. */
async function wideningWarnings(db: Db, loaded: LoadedProcess, candidate: ProcessSettings): Promise<ProcessIssue[]> {
  const widened = widenedLanes(loaded.projectId, loaded.directory, loaded.scope, loaded.settings, candidate);
  if (widened.length === 0) return [];
  const rows = await db
    .selectFrom('item_access')
    .select('lane_id')
    .distinct()
    .where('lane_id', 'in', widened.map((w) => w.laneId))
    .where('kind', '=', 'internal')
    .execute();
  const hasInternal = new Set(rows.map((r) => r.lane_id));
  const warnings: ProcessIssue[] = [];
  for (const w of widened) {
    if (!hasInternal.has(w.laneId)) continue;
    warnings.push({
      severity: 'warning',
      code: 'widens_existing_shared_items',
      targetId: w.laneId,
      message:
        w.reason === 'party_visibility'
          ? `Widening firm visibility on "${w.laneName}" will expose existing items shared within this side`
          : w.reason === 'members'
            ? `Adding members to "${w.laneName}" will expose existing items shared within this side`
            : `Widening membership and firm visibility on "${w.laneName}" will expose existing items shared within this side`,
    });
  }
  return warnings;
}

/**
 * Warns before saving when switching away from private drafts or removing checking routes while
 * existing private drafts or items waiting for a check exist in this scope.
 * Settings apply going forward: existing private drafts stay hidden, and items waiting for a check
 * lose their checking route.
 */
async function existingItemsTransitionWarnings(
  db: Db,
  loaded: LoadedProcess,
  candidate: ProcessSettings,
): Promise<ProcessIssue[]> {
  const warnings: ProcessIssue[] = [];
  const scopeId = loaded.scope.id;

  const beforeHadPrivate =
    loaded.settings.defaultDraftVisibility === 'private' ||
    loaded.settings.lanes.some((l) => (l.defaultDraftVisibility ?? loaded.settings.defaultDraftVisibility) === 'private');
  const candidateAllShared =
    candidate.defaultDraftVisibility === 'lane' &&
    candidate.lanes.every((l) => (l.defaultDraftVisibility ?? candidate.defaultDraftVisibility) === 'lane');

  if (beforeHadPrivate && candidateAllShared) {
    const privateRes = await sql<{ n: string }>`
      SELECT (
        (SELECT count(*) FROM markups m WHERE m.scope_id = ${scopeId} AND NOT m.deleted AND m.draft_visibility = 'private'
          AND NOT EXISTS (SELECT 1 FROM item_access a WHERE a.item_kind = 'markup' AND a.item_id = m.id AND a.version_rev = m.rev))
        + (SELECT count(*) FROM issues i WHERE i.scope_id = ${scopeId} AND NOT i.deleted AND i.draft_visibility = 'private'
          AND NOT EXISTS (SELECT 1 FROM item_access a WHERE a.item_kind = 'issue' AND a.item_id = i.id AND a.version_rev = i.rev))
        + (SELECT count(*) FROM responses r WHERE r.scope_id = ${scopeId} AND NOT r.deleted AND r.draft_visibility = 'private'
          AND NOT EXISTS (SELECT 1 FROM item_access a WHERE a.item_kind = 'response' AND a.item_id = r.id AND a.version_rev = r.rev))
      )::text AS n
    `.execute(db);
    const privateCount = Number(privateRes.rows[0]?.n ?? 0);
    if (privateCount > 0) {
      warnings.push({
        severity: 'warning',
        code: 'existing_private_drafts_stay_hidden',
        message: `${privateCount} existing private ${privateCount === 1 ? 'draft' : 'drafts'} will stay visible only to ${privateCount === 1 ? 'its' : 'their'} author and existing checkers; new settings apply going forward.`,
      });
    }
  }

  const candidateGateIds = new Set(candidate.gates.map((g) => g.id));
  const candidateCheckingGateIds = new Set(candidate.gates.filter((g) => g.requiresCheck).map((g) => g.id));
  const removedOrUncheckedGates = loaded.settings.gates
    .filter((g) => !candidateGateIds.has(g.id) || (g.requiresCheck && !candidateCheckingGateIds.has(g.id)))
    .map((g) => g.id);

  if (removedOrUncheckedGates.length > 0 || (loaded.settings.gates.length > 0 && candidate.gates.length === 0)) {
    const checkAllInScope = candidate.gates.length === 0;
    const checkingRes = checkAllInScope
      ? await sql<{ n: string }>`
          SELECT (
            (SELECT count(*) FROM markups WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned'))
            + (SELECT count(*) FROM issues WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned'))
            + (SELECT count(*) FROM responses WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned'))
          )::text AS n
        `.execute(db)
      : await sql<{ n: string }>`
          SELECT (
            (SELECT count(*) FROM markups WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned') AND checked_by_gate_id = ANY(${removedOrUncheckedGates}::text[]))
            + (SELECT count(*) FROM issues WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned') AND checked_by_gate_id = ANY(${removedOrUncheckedGates}::text[]))
            + (SELECT count(*) FROM responses WHERE scope_id = ${scopeId} AND NOT deleted AND checking_state IN ('submitted', 'returned') AND checked_by_gate_id = ANY(${removedOrUncheckedGates}::text[]))
          )::text AS n
        `.execute(db);
    const checkingCount = Number(checkingRes.rows[0]?.n ?? 0);
    if (checkingCount > 0) {
      warnings.push({
        severity: 'warning',
        code: 'existing_items_waiting_for_check',
        message: `${checkingCount} existing ${checkingCount === 1 ? 'item' : 'items'} waiting for a check or returned will have no checking route after this change and may stay stuck until handled first.`,
      });
    }
  }

  return warnings;
}

export interface ProcessView {
  projectId: string;
  scopeId: string;
  scopeKind: 'review' | 'session';
  scopeName: string;
  /** Whether this scope is a session inside a review, whose walls it may not widen. */
  insideReview: boolean;
  canEdit: boolean;
  preset: ProcessPresetId | 'custom';
  /** Which stored settings a save was made from; sent back with a save to detect a change since. */
  version: string;
  settings: ProcessSettings;
  derived: ReturnType<typeof derivedSettings>;
  /** Who and what the editor can pick. Empty for a member who cannot edit. */
  directory: Pick<ProcessDirectory, 'people' | 'parties' | 'groups'>;
  /** Null for a member who cannot edit. */
  validation: ProcessReport | null;
}

/** The process as `caller` is allowed to read it. */
export function presentProcess(loaded: LoadedProcess, caller: Caller): ProcessView {
  const canEdit = canManageProcess(caller.role);
  const person = loaded.directory.people.find((p) => p.userId === caller.userId);
  const callerLanes = new Set(
    canEdit
      ? []
      : loaded.settings.lanes
          .filter((lane) =>
            lane.members.some(
              (m) =>
                (m.kind === 'user' && m.id === caller.userId) ||
                (m.kind === 'party' && person?.partyId === m.id) ||
                (m.kind === 'group' && (person?.groupIds ?? []).includes(m.id)),
            ),
          )
          .map((l) => l.id),
  );
  const settings = canEdit ? loaded.settings : redactSettingsFor(loaded.settings, callerLanes);
  const version = settingsVersion(settings);
  return {
    projectId: loaded.projectId,
    scopeId: loaded.scope.id,
    scopeKind: loaded.scope.kind,
    scopeName: loaded.scope.name,
    insideReview: loaded.scope.parentReviewId !== null,
    canEdit,
    preset: detectPreset(loaded.settings, loaded.directory),
    version,
    settings,
    derived: derivedSettings(loaded.settings),
    directory: canEdit
      ? { people: loaded.directory.people, parties: loaded.directory.parties, groups: loaded.directory.groups }
      : { people: [], parties: [], groups: [] },
    validation: canEdit ? validateLoaded(loaded, loaded.settings) : null,
  };
}

/** What a request wants saved or checked: settings, or a starting preset to build them from. */
export type CandidateInput = { kind: 'settings'; settings: ProcessSettings } | { kind: 'preset'; preset: ProcessPresetId };

/** A counter-based id source for candidates that are only checked: nothing is stored under them. */
export function candidateIdSource(): () => string {
  let n = 0;
  return () => `new-${(n += 1)}`;
}

export function candidateSettings(loaded: LoadedProcess, input: CandidateInput): ProcessSettings {
  return input.kind === 'preset'
    ? buildPreset(input.preset, loaded.settings, loaded.directory, candidateIdSource())
    : input.settings;
}

/** Checks a candidate without storing it. */
export async function checkCandidate(
  db: Kysely<Database>,
  projectId: string,
  caller: Caller,
  scopeId: string | undefined,
  input: CandidateInput,
): Promise<{ ok: true; settings: ProcessSettings; preset: ProcessPresetId | 'custom'; report: ProcessReport } | ProcessError> {
  const loaded = await loadProcess(db, projectId, scopeId);
  if (!loaded) return { ok: false, status: 404, code: 'not_found' };
  if (!canManageProcess(caller.role)) return { ok: false, status: 403, code: 'forbidden' };
  const settings = candidateSettings(loaded, input);
  const base = validateLoaded(loaded, settings);
  const [childIssues, widening, existingWarnings, removalIssues] = await Promise.all([
    childSessionIssues(db, loaded, settings),
    wideningWarnings(db, loaded, settings),
    existingItemsTransitionWarnings(db, loaded, settings),
    removedInUseIssues(db, loaded, settings),
  ]);
  return {
    ok: true,
    settings,
    preset: detectPreset(settings, loaded.directory),
    report: mergeReport(base, [...removalIssues, ...childIssues, ...widening, ...existingWarnings]),
  };
}

/**
 * Checks whether the candidate removes any side that already has work on it or any route that has
 * release history, so the editor explains why before the user clicks Save.
 */
async function removedInUseIssues(
  db: Kysely<Database>,
  loaded: LoadedProcess,
  candidate: ProcessSettings,
): Promise<ProcessIssue[]> {
  const issues: ProcessIssue[] = [];
  const keptLaneIds = new Set(candidate.lanes.map((l) => l.id));
  const removedLaneIds = loaded.settings.lanes.map((l) => l.id).filter((id) => !keptLaneIds.has(id));
  for (const laneId of await lanesInUse(db, removedLaneIds)) {
    const name = loaded.settings.lanes.find((l) => l.id === laneId)?.name ?? laneId;
    issues.push({
      severity: 'error',
      code: 'lane_in_use',
      targetId: laneId,
      message: `You cannot remove "${name}": there is already work on it.`,
    });
  }
  const keptGateIds = new Set(candidate.gates.map((g) => g.id));
  const removedGateIds = loaded.settings.gates.map((g) => g.id).filter((id) => !keptGateIds.has(id));
  for (const gateId of await gatesInUse(db, removedGateIds)) {
    issues.push({
      severity: 'error',
      code: 'gate_in_use',
      targetId: gateId,
      message: 'You cannot remove a route that has already been used to send items.',
    });
  }
  return issues;
}

/** The "view as" preview of a candidate (or the stored settings), for people who may edit the process. */
export async function previewViewAs(
  db: Kysely<Database>,
  projectId: string,
  caller: Caller,
  scopeId: string | undefined,
  input: CandidateInput | null,
  perspective: Perspective,
): Promise<{ ok: true; preview: ViewAsPreview } | ProcessError> {
  const loaded = await loadProcess(db, projectId, scopeId);
  if (!loaded) return { ok: false, status: 404, code: 'not_found' };
  if (!canManageProcess(caller.role)) return { ok: false, status: 403, code: 'forbidden' };
  const settings = input ? candidateSettings(loaded, input) : loaded.settings;
  if (input) {
    const report = validateLoaded(loaded, settings);
    if (!report.ok) return { ok: false, status: 400, code: 'invalid_request' };
  }
  const preview = buildViewAsPreview(loaded.projectId, loaded.directory, loaded.scope, settings, perspective);
  if ('error' in preview) return { ok: false, status: 400, code: 'invalid_request' };
  return { ok: true, preview };
}

/** The sides among `laneIds` that have work on them: items, releases, access rows or takeoff records. */
async function lanesInUse(trx: Db, laneIds: readonly string[]): Promise<string[]> {
  if (laneIds.length === 0) return [];
  const ids = [...laneIds].sort();
  // Lock the lane rows FOR UPDATE so concurrent inserts holding FOR KEY SHARE commit first.
  await trx.selectFrom('lanes').select('id').where('id', 'in', ids).orderBy('id', 'asc').forUpdate().execute();
  const result = await sql<{ lane_id: string }>`
    SELECT DISTINCT lane_id FROM (
      SELECT origin_lane_id AS lane_id FROM issues WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM responses WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM status_events WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM issue_lane_state WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM item_versions WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM item_access WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT from_lane_id FROM releases WHERE from_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT to_lane_id FROM releases WHERE to_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM markups WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM placements WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT origin_lane_id FROM asset_refs WHERE origin_lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM scales WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM viewports WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM assemblies WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM catalog_items WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM product_lists WHERE lane_id = ANY(${ids}::text[])
      UNION ALL SELECT lane_id FROM takeoff_templates WHERE lane_id = ANY(${ids}::text[])
    ) used
  `.execute(trx);
  return result.rows.map((r) => r.lane_id);
}

/** The routes among `gateIds` that have release history recorded against them. */
async function gatesInUse(trx: Db, gateIds: readonly string[]): Promise<string[]> {
  if (gateIds.length === 0) return [];
  const ids = [...gateIds].sort();
  await trx.selectFrom('gates').select('id').where('id', 'in', ids).orderBy('id', 'asc').forUpdate().execute();
  const rows = await trx
    .selectFrom('releases')
    .select('gate_id')
    .distinct()
    .where('gate_id', 'in', ids)
    .execute();
  return rows.map((r) => r.gate_id).filter((id): id is string => id !== null);
}

export interface SaveRequest {
  projectId: string;
  scopeId?: string;
  actorId: string;
  input: CandidateInput;
  /** The version the editor was showing. Required for settings saves; a save made from an older one is refused. */
  baseVersion?: string;
  /** Optional notification sink for lane-join notices. */
  notifications?: NotificationSink;
  /** Optional email transport for lane-join notices. */
  emailTransport?: EmailTransport;
  logger?: Logger;
  /** Woken once the change is committed, so open connections look again at what they may see. */
  broadcaster?: Broadcaster;
}

/**
 * Validates and stores a scope's process. Refused, with nothing written, when the caller is not
 * an admin, the settings were changed since the caller read them, the validator finds an error,
 * a session is not open, or a side or route that has work on it would be removed.
 */
export async function saveProcess(
  db: Kysely<Database>,
  request: SaveRequest,
  newId: () => string = randomUUID,
): Promise<{ ok: true; view: ProcessView } | ProcessError> {
  if (request.input.kind === 'settings' && (!request.baseVersion || request.baseVersion.length === 0)) {
    return { ok: false, status: 400, code: 'invalid_request' };
  }
  const now = new Date();
  let pendingNotifications: PendingLaneJoinNotification[] = [];
  let pendingProcessNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;
  let appended: StreamEvent | null = null;
  const result = await retryTransient(() => db.transaction().execute(async (trx): Promise<{ ok: true; view: ProcessView } | ProcessError> => {
    pendingNotifications = [];
    pendingProcessNotif = null;
    appended = null;
    const project = await lockProject(trx, request.projectId);
    if (!project || project.archived_at !== null) return { ok: false, status: 404, code: 'not_found' };
    const caller = await callerOf(trx, request.projectId, request.actorId);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };
    if (!canManageProcess(caller.role)) return { ok: false, status: 403, code: 'forbidden' };

    const loaded = await loadProcess(trx, request.projectId, request.scopeId);
    if (!loaded) return { ok: false, status: 404, code: 'not_found' };
    if (loaded.scope.kind === 'session' && loaded.scope.sessionState !== 'open') {
      return { ok: false, status: 409, code: 'session_not_open' };
    }
    if (request.baseVersion !== undefined && request.baseVersion !== settingsVersion(loaded.settings)) {
      return { ok: false, status: 409, code: 'stale_settings' };
    }

    const candidate = candidateSettings(loaded, request.input);
    const baseReport = validateLoaded(loaded, candidate);
    const childIssues = await childSessionIssues(trx, loaded, candidate);
    const report = mergeReport(baseReport, childIssues);
    if (!report.ok) return { ok: false, status: 400, code: 'invalid_process', issues: report.issues };

    const keptLaneIds = new Set(candidate.lanes.map((l) => l.id));
    const removedLaneIds = loaded.settings.lanes.map((l) => l.id).filter((id) => !keptLaneIds.has(id));
    const inUse = await lanesInUse(trx, removedLaneIds);
    if (inUse.length > 0) return { ok: false, status: 409, code: 'lane_in_use', laneIds: inUse };

    const keptGateIds = new Set(candidate.gates.map((g) => g.id));
    const removedGateIds = loaded.settings.gates.map((g) => g.id).filter((id) => !keptGateIds.has(id));
    const usedGates = await gatesInUse(trx, removedGateIds);
    if (usedGates.length > 0) return { ok: false, status: 409, code: 'gate_in_use', gateIds: usedGates };

    const knownLanes = new Set(loaded.settings.lanes.map((l) => l.id));
    const knownGates = new Set(loaded.settings.gates.map((g) => g.id));
    const next = assignIds(candidate, knownLanes, knownGates, newId);
    const settingsChanged = settingsVersion(loaded.settings) !== settingsVersion(next);
    const written = await writeProcess(trx, loaded, next, request.actorId, now, newId);
    pendingNotifications = written.notifications;
    appended = written.event;

    if (settingsChanged) {
      pendingProcessNotif = await runNotificationInSavepoint(trx, request.logger, async () => {
        const excluded = new Set<string>([request.actorId]);
        for (const n of written.notifications) {
          for (const r of n.recipientUsers) excluded.add(r.userId);
        }
        const recipients = await loadActiveProjectRecipients(trx, request.projectId, {
          excludeUserIds: [...excluded],
          scopeId: loaded.scope.id,
        });
        if (recipients.length === 0) return null;
        const [projectRow, actorRow] = await Promise.all([
          trx.selectFrom('projects').select('name').where('id', '=', request.projectId).executeTakeFirst(),
          trx.selectFrom('users').select('name').where('id', '=', request.actorId).executeTakeFirst(),
        ]);
        const input = buildProcessUpdatedNotification({
          projectId: request.projectId,
          projectName: projectRow?.name ?? '',
          scopeId: loaded.scope.id,
          scopeName: loaded.scope.name,
          actorUserId: request.actorId,
          actorName: actorRow?.name ?? '',
        });
        const persisted = await insertUserNotificationsInTx(trx, recipients, input, now);
        return persisted.length > 0 ? { recipients: persisted, input } : null;
      });
    }

    const after = await loadProcess(trx, request.projectId, loaded.scope.id);
    if (!after) return { ok: false, status: 404, code: 'not_found' };
    return { ok: true, view: presentProcess(after, caller) };
  }));
  if (result.ok) {
    if (appended) request.broadcaster?.publish(appended);
    await dispatchLaneJoinNotifications(request.notifications, pendingNotifications, {
      db,
      emailTransport: request.emailTransport,
      logger: request.logger,
    });
    if (pendingProcessNotif) {
      const { recipients, input } = pendingProcessNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
      await dispatchNotificationChannels(
        recipients,
        input,
        { sink: request.notifications, emailTransport: request.emailTransport, logger: request.logger },
        now,
      );
    }
  }
  return result;
}

async function writeProcess(
  trx: Transaction<Database>,
  loaded: LoadedProcess,
  next: ProcessSettings,
  actorId: string,
  now: Date,
  newId: () => string,
): Promise<{ notifications: PendingLaneJoinNotification[]; event: StreamEvent }> {
  const scopeId = loaded.scope.id;
  const derived = derivedSettings(next);
  await trx
    .updateTable('scopes')
    .set({
      default_draft_visibility: next.defaultDraftVisibility,
      auto_release_on_create: derived.autoReleaseOnCreate,
      numbering_mode: derived.numberingMode,
      tick_closes_issue: next.tickClosesIssue,
      allow_amendment_while_open: next.allowAmendmentWhileOpen,
      reviewers_may_edit_any: next.lanes.length === 1 && next.reviewersMayEditAny === true,
      only_author_may_edit: next.lanes.length === 1 && next.onlyAuthorMayEdit === true,
      closing_json: JSON.stringify(next.closing),
    })
    .where('id', '=', scopeId)
    .execute();

  const knownLanes = new Set(loaded.settings.lanes.map((l) => l.id));
  const keptLanes = new Set(next.lanes.map((l) => l.id));
  const keptGates = new Set(next.gates.map((g) => g.id));

  // Sides: update the ones that exist, add the new ones.
  for (const [position, lane] of next.lanes.entries()) {
    const values = {
      name: lane.name,
      position,
      default_draft_visibility: lane.defaultDraftVisibility ?? null,
      party_visibility_mode: lane.partyVisibility?.mode ?? ('open' as const),
      lead_party_id: lane.partyVisibility?.leadPartyId ?? null,
    };
    if (knownLanes.has(lane.id)) {
      await trx.updateTable('lanes').set(values).where('id', '=', lane.id).where('scope_id', '=', scopeId).execute();
    } else {
      await trx.insertInto('lanes').values({ id: lane.id, project_id: loaded.projectId, scope_id: scopeId, ...values }).execute();
    }
  }

  // Routes and sides that are gone. A side with work on it was refused before this point.
  const goneGates = loaded.settings.gates.map((g) => g.id).filter((id) => !keptGates.has(id));
  if (goneGates.length) await trx.deleteFrom('gates').where('id', 'in', goneGates).where('scope_id', '=', scopeId).execute();
  const goneLanes = loaded.settings.lanes.map((l) => l.id).filter((id) => !keptLanes.has(id));
  if (goneLanes.length) await trx.deleteFrom('lanes').where('id', 'in', goneLanes).where('scope_id', '=', scopeId).execute();

  // Who is on each side, and which firms see which inside it.
  const laneIds = next.lanes.map((l) => l.id);
  const project = projectConfigFor(loaded.projectId, loaded.directory, next);
  const process = processConfigFor(loaded.scope, next);
  await trx.deleteFrom('lane_members').where('lane_id', 'in', laneIds).execute();
  const memberRows = next.lanes.flatMap((lane) => lane.members.map((m) => ({ lane_id: lane.id, subject_kind: m.kind, subject_id: m.id })));
  if (memberRows.length) await trx.insertInto('lane_members').values(memberRows).execute();
  await trx.deleteFrom('party_visibility').where('lane_id', 'in', laneIds).execute();
  const matrixRows = partyVisibilityRows(project, process).map((r) => ({
    lane_id: r.laneId,
    viewer_party_id: r.viewerPartyId,
    owner_party_id: r.ownerPartyId,
  }));
  if (matrixRows.length) await trx.insertInto('party_visibility').values(matrixRows).execute();

  // Routes.
  const knownGates = new Set(loaded.settings.gates.map((g) => g.id));
  for (const gate of next.gates) {
    const cp = gate.checkerPowers;
    const values = {
      from_lane_id: gate.fromLaneId,
      name: gate.name,
      item_kinds: [...gate.itemKinds],
      requires_check: gate.requiresCheck,
      checker_can_approve: cp?.approve ?? false,
      checker_can_add_notes: cp?.addNotes ?? false,
      checker_can_return: cp?.return ?? false,
      checker_can_edit_wording: cp?.editWording ?? false,
      checker_can_delete: cp?.delete ?? false,
      originator_sees_edits: cp?.originatorSeesEdits ?? true,
      originator_may_override_return: cp?.originatorMayOverride.return ?? false,
      originator_may_override_edit: cp?.originatorMayOverride.edit ?? false,
      originator_may_override_delete: cp?.originatorMayOverride.delete ?? false,
    };
    if (knownGates.has(gate.id)) {
      await trx.updateTable('gates').set(values).where('id', '=', gate.id).where('scope_id', '=', scopeId).execute();
    } else {
      await trx.insertInto('gates').values({ id: gate.id, scope_id: scopeId, ...values }).execute();
    }
    await trx.deleteFrom('gate_targets').where('gate_id', '=', gate.id).execute();
    await trx.insertInto('gate_targets').values(gate.toLaneIds.map((to) => ({ gate_id: gate.id, to_lane_id: to }))).execute();
    await trx.deleteFrom('gate_checkers').where('gate_id', '=', gate.id).execute();
    if (gate.checkers?.length) {
      await trx
        .insertInto('gate_checkers')
        .values(gate.checkers.map((c) => ({ gate_id: gate.id, subject_kind: c.kind, subject_id: c.id })))
        .execute();
    }
  }

  await syncStoredProcessConfig(trx, loaded, next);
  const event = await recordProcessUpdated(trx, loaded, next, actorId, now, newId);
  const notifications = await recordProcessAccessEvents(trx, loaded, next, actorId, now, newId);
  return { notifications, event };
}

/**
 * A project seeded through the review store keeps a copy of each scope's process in its settings,
 * which that store reads. It is kept in step with the rows so the two never disagree.
 */
async function syncStoredProcessConfig(trx: Transaction<Database>, loaded: LoadedProcess, next: ProcessSettings): Promise<void> {
  const row = await trx.selectFrom('projects').select('settings_json').where('id', '=', loaded.projectId).executeTakeFirst();
  const stored = row?.settings_json as { scopes?: Record<string, { processConfig?: ProcessConfig }> } | null;
  const entry = stored?.scopes && Object.hasOwn(stored.scopes, loaded.scope.id) ? stored.scopes[loaded.scope.id] : undefined;
  if (!stored || !entry || !entry.processConfig) return;
  const config = processConfigFor(loaded.scope, next);
  const merged = {
    ...stored,
    scopes: {
      ...stored.scopes,
      [loaded.scope.id]: {
        ...entry,
        processConfig: {
          ...entry.processConfig,
          lanes: config.lanes,
          gates: config.gates,
          defaultDraftVisibility: config.defaultDraftVisibility,
          autoReleaseOnCreate: config.autoReleaseOnCreate,
          numberingMode: config.numberingMode,
          tickClosesIssue: config.tickClosesIssue,
          allowAmendmentWhileOpen: config.allowAmendmentWhileOpen,
          onlyAuthorMayEdit: config.onlyAuthorMayEdit,
          closing: config.closing,
        },
      },
    },
  };
  await trx.updateTable('projects').set({ settings_json: JSON.stringify(merged) }).where('id', '=', loaded.projectId).execute();
}

/**
 * Notes the change in the project's stream. The event names no item, so no reader's access rows
 * match it: it is history for the server, and does not reach any member's sync feed. What is
 * returned for the broadcaster carries none of what changed; it only says the stream moved.
 */
async function recordProcessUpdated(
  trx: Transaction<Database>,
  loaded: LoadedProcess,
  next: ProcessSettings,
  actorId: string,
  now: Date,
  newId: () => string,
): Promise<StreamEvent> {
  await trx
    .insertInto('streams')
    .values({ id: loaded.projectId, kind: 'project', seq: '0', project_id: loaded.projectId })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const stream = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: now })
    .where('id', '=', loaded.projectId)
    .returning('seq')
    .executeTakeFirstOrThrow();
  const diff = processAuditDiff(loaded.projectId, loaded.directory, loaded.scope, loaded.settings, next, actorId);
  const payload = {
    type: 'process.updated',
    scopeId: loaded.scope.id,
    preset: detectPreset(next, loaded.directory),
    sides: next.lanes.length,
    routes: next.gates.length,
    before: settingsVersion(loaded.settings),
    after: settingsVersion(next),
    ...diff,
  };
  const opId = `process.updated:${newId()}`;
  await trx
    .insertInto('events')
    .values({
      stream_id: loaded.projectId,
      seq: stream.seq,
      op_id: opId,
      actor_id: actorId,
      op_type: 'process.updated',
      entity_id: loaded.scope.id,
      payload_json: sql`${JSON.stringify(payload)}::jsonb`,
      received_at: now,
      client_time: null,
      item_kind: null,
      version_rev: null,
      lane_id: null,
    })
    .execute();
  // Not an operation any client applies, so it is not one of `AnyOperation`'s types.
  const wake = { opId, streamId: loaded.projectId, type: 'process.updated', entityId: loaded.scope.id, payload: {} } as unknown as AnyOperation;
  return {
    streamId: loaded.projectId,
    seq: Number(stream.seq),
    opId,
    actorId,
    opType: wake.type,
    entityId: loaded.scope.id,
    op: wake,
    receivedAt: now.toISOString(),
  };
}
