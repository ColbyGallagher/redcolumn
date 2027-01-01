import { createHash } from 'node:crypto';
import type { StatusDef } from '@nb/ops';
import {
  compilePartyVisibility,
  createPolicyState,
  effectiveGrantsForMember,
  effectiveRolesForMember,
  executeAction,
  matchesCloserRef,
  matchesSubject,
  memberLaneIds,
  partiesInLane,
  presets,
  ROLE_PRESET_IDS,
  validateProcess,
  viewAsPerspective,
  type CheckerPowers,
  type CloserRef,
  type ClosingConfig,
  type DraftAccessRef,
  type DraftVisibility,
  type GateConfig,
  type GateItemKind,
  type Grant,
  type Group,
  type ItemMeta,
  type LaneConfig,
  type LaneMemberRef,
  type Party,
  type PartyVisibilityConfig,
  type ProcessConfig,
  type ProjectConfig,
  type ProjectMember,
  type RoleAssignment,
  type ValidationIssue,
} from '@nb/policy';
import type { ProjectRole } from './db.ts';
import { DEFAULT_CLOSING, OPEN_PROCESS_CLOSING } from './documentAccess.ts';

/*
 * The review process of one scope as a settings editor shows it: sides (lanes), routes between them
 * (gates), draft visibility and closing rules. Everything in this file is pure: it turns the rows
 * the database holds into `@nb/policy` configuration and back, builds the three starting presets,
 * and runs the policy validator and the "view as" projection. The database side is `processStore.ts`.
 *
 * The rules of the editor, which the tests pin down:
 *   - a configuration is validated by `validateProcess` before every save, and a blocking error
 *     refuses the save;
 *   - settings apply going forward: nothing here rewrites an item's audience rows, so a draft
 *     already made stays as private (or as shared) as it was made;
 *   - being a project admin gives no way into another side's drafts: lane membership, not role,
 *     decides which side a person is on;
 *   - "view as" is answered from the structure of the process and a made-up sample, never from the
 *     project's own items.
 */

// ---------------------------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------------------------

export const PROCESS_PRESET_IDS = ['one_side', 'two_sides', 'three_sides'] as const;
export type ProcessPresetId = (typeof PROCESS_PRESET_IDS)[number];

/** The editable part of a scope's process. What is derived from it is in `derivedSettings`. */
export interface ProcessSettings {
  /** Where a new draft is visible when its side does not say. */
  defaultDraftVisibility: DraftVisibility;
  tickClosesIssue: boolean;
  allowAmendmentWhileOpen: boolean;
  /** When true (only on single-side projects), every reviewer may change, move and delete anyone's markups, comments and replies. */
  reviewersMayEditAny?: boolean;
  /** When true (only on single-side projects), nobody but the author may change or delete a comment, admins included. */
  onlyAuthorMayEdit?: boolean;
  lanes: LaneConfig[];
  gates: GateConfig[];
  closing: ClosingConfig;
}

/** What follows from the number of sides, and so is not set on its own. */
export function derivedSettings(settings: Pick<ProcessSettings, 'lanes'>): {
  autoReleaseOnCreate: boolean;
  numberingMode: 'on_create' | 'on_first_crossing';
} {
  // One side has no wall to cross: everything is shared with the side as it is made.
  const single = settings.lanes.length === 1;
  return { autoReleaseOnCreate: single, numberingMode: single ? 'on_create' : 'on_first_crossing' };
}

export interface ProcessPerson {
  userId: string;
  name: string;
  email: string;
  role: ProjectRole;
  state: 'active' | 'invited';
  partyId: string | null;
  groupIds: string[];
}

/** The project's people, firms and groups, which the lane and checker pickers choose from. */
export interface ProcessDirectory {
  people: ProcessPerson[];
  parties: Party[];
  groups: Group[];
  statuses: readonly StatusDef[];
}

export type ProcessIssueCode =
  | ValidationIssue['code']
  | 'unknown_member'
  | 'unknown_group'
  | 'unknown_party'
  | 'unknown_lane'
  | 'member_without_side'
  | 'widens_existing_shared_items'
  | 'existing_private_drafts_stay_hidden'
  | 'existing_items_waiting_for_check'
  | 'lane_in_use'
  | 'gate_in_use';

export interface ProcessIssue {
  severity: 'error' | 'warning';
  code: ProcessIssueCode;
  /** English, for logs and clients that do not know the code. Interface text is made from the code. */
  message: string;
  /** The lane, route, member or scope the issue is about. */
  targetId?: string;
}

export interface ProcessReport {
  /** False when any issue is an error: such settings are refused on save. */
  ok: boolean;
  /** Errors first. */
  issues: ProcessIssue[];
}

export const MAX_LANES = 12;
export const MAX_GATES = 48;
export const MAX_NAME_LENGTH = 120;
const MAX_ID_LENGTH = 128;
const MAX_REFS = 1000;

// ---------------------------------------------------------------------------------------------
// Who can do what: the project roles as `@nb/policy` reads them
// ---------------------------------------------------------------------------------------------

/**
 * A project member's role as policy roles and grants. Admins coordinate and check; reviewers
 * comment and release their own side's items through its routes (a route that requires a check
 * still needs a checker); viewers do nothing. No role reaches into another side: only lane
 * membership decides whose items a person sees.
 *
 * A side whose routes carry no comments only answers (the firm side of "firm and client"):
 * its people respond rather than start comments, because a comment started there could never
 * leave the side.
 */
function rolesFor(person: ProcessPerson, responding: boolean): { roles: RoleAssignment[]; grants: Grant[] } {
  const subject = { kind: 'user', id: person.userId } as const;
  const assign = (role: RoleAssignment['role'], withRoutes: boolean): RoleAssignment => ({
    subject,
    role,
    level: 'project',
    ...(withRoutes ? { gateIds: '*' as const, transitions: '*' as const } : {}),
  });
  switch (person.role) {
    case 'project_admin':
      return responding
        ? { roles: [assign('project_admin', false), assign('responder', true)], grants: [{ subject, level: 'project', action: 'check.review', scope: 'group' }] }
        : { roles: [assign('project_admin', false), assign('review_coordinator', true), assign('lead_reviewer', true)], grants: [] };
    case 'reviewer':
      return responding
        ? { roles: [assign('responder', true)], grants: [] }
        : { roles: [assign('reviewer', true)], grants: [{ subject, level: 'project', action: 'release', gateIds: '*' }] };
    case 'viewer':
      return { roles: [assign('viewer', false)], grants: [] };
  }
}

/**
 * Whether people on `lane` start comments: on a single side, or when a route out carries them, or
 * when no route leaves the side at all (that is then a mistake the validator reports, not a
 * responding side).
 */
function laneStartsComments(settings: Pick<ProcessSettings, 'lanes' | 'gates'>, lane: LaneConfig): boolean {
  const routesOut = settings.gates.filter((g) => g.fromLaneId === lane.id);
  return settings.lanes.length === 1 || routesOut.length === 0 || routesOut.some((g) => g.itemKinds.includes('comment'));
}

/**
 * The project as `@nb/policy` reads it. With `settings`, a person who is only on responding sides
 * is given the responding roles; without them everyone gets the commenting ones.
 */
export function projectConfigFor(
  projectId: string,
  directory: ProcessDirectory,
  settings?: Pick<ProcessSettings, 'lanes' | 'gates'>,
): ProjectConfig {
  const members: ProjectMember[] = directory.people.map((p) => ({
    userId: p.userId,
    name: p.name,
    partyId: p.partyId,
    groupIds: p.groupIds,
    state: p.state,
  }));
  const roles: RoleAssignment[] = [];
  const grants: Grant[] = [];
  for (const [i, person] of directory.people.entries()) {
    const member = members[i]!;
    const sides = settings ? settings.lanes.filter((lane) => lane.members.some((ref) => matchesSubject(member, ref))) : [];
    const responding = !!settings && sides.length > 0 && sides.every((lane) => !laneStartsComments(settings, lane));
    const r = rolesFor(person, responding);
    roles.push(...r.roles);
    grants.push(...r.grants);
  }
  return {
    id: projectId,
    parties: directory.parties,
    groups: directory.groups,
    members,
    statuses: directory.statuses,
    defaultClosing: DEFAULT_CLOSING,
    grants,
    roles,
  };
}

/** What identifies a scope in a `ProcessConfig`, kept apart from the settings a person edits. */
export interface ScopeIdentity {
  id: string;
  kind: 'review' | 'session';
  parentReviewId: string | null;
  documentSetId: string | null;
  sessionState: 'open' | 'locked' | 'closed' | null;
}

export function processConfigFor(identity: ScopeIdentity, settings: ProcessSettings): ProcessConfig {
  const derived = derivedSettings(settings);
  return {
    id: identity.id,
    kind: identity.kind,
    parentReviewId: identity.parentReviewId,
    documentSetId: identity.documentSetId,
    lanes: settings.lanes,
    gates: settings.gates,
    defaultDraftVisibility: settings.defaultDraftVisibility,
    autoReleaseOnCreate: derived.autoReleaseOnCreate,
    numberingMode: derived.numberingMode,
    tickClosesIssue: settings.tickClosesIssue,
    allowAmendmentWhileOpen: settings.allowAmendmentWhileOpen,
    onlyAuthorMayEdit: settings.lanes.length === 1 && settings.onlyAuthorMayEdit === true,
    closing: settings.closing,
    ...(identity.sessionState ? { sessionState: identity.sessionState } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading what a client sent
// ---------------------------------------------------------------------------------------------

export type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const present = (v: unknown): boolean => v !== undefined && v !== null;

function parseId(v: unknown, what: string): ParseResult<string> {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_ID_LENGTH) return fail(`${what} must be a short text`);
  return { ok: true, value: v };
}

function parseName(v: unknown, what: string): ParseResult<string> {
  if (typeof v !== 'string') return fail(`${what} must be text`);
  const name = v.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return fail(`${what} must be 1 to ${MAX_NAME_LENGTH} characters`);
  return { ok: true, value: name };
}

function parseBool(v: unknown, what: string): ParseResult<boolean> {
  return typeof v === 'boolean' ? { ok: true, value: v } : fail(`${what} must be true or false`);
}

function parseEnum<T extends string>(v: unknown, allowed: readonly T[], what: string): ParseResult<T> {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? { ok: true, value: v as T } : fail(`${what} is not one of ${allowed.join(', ')}`);
}

function parseList<T>(v: unknown, what: string, each: (item: unknown, index: number) => ParseResult<T>, max = MAX_REFS): ParseResult<T[]> {
  if (!Array.isArray(v)) return fail(`${what} must be a list`);
  if (v.length > max) return fail(`${what} has too many entries`);
  const out: T[] = [];
  for (const [i, item] of v.entries()) {
    const parsed = each(item, i);
    if (!parsed.ok) return parsed;
    out.push(parsed.value);
  }
  return { ok: true, value: out };
}

const LANE_MEMBER_KINDS = ['user', 'group', 'party'] as const;

function parseSubject<K extends string>(v: unknown, kinds: readonly K[], what: string): ParseResult<{ kind: K; id: string }> {
  if (!isRecord(v)) return fail(`${what} must be an object`);
  const kind = parseEnum(v.kind, kinds, `${what} kind`);
  if (!kind.ok) return kind;
  const id = parseId(v.id, `${what} id`);
  if (!id.ok) return id;
  return { ok: true, value: { kind: kind.value, id: id.value } };
}

/** Removes repeated entries, keeping the first, so the same person is never listed twice. */
function unique<T extends { kind: string; id: string }>(refs: readonly T[]): T[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.kind}\0${r.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parsePartyVisibility(v: unknown, what: string): ParseResult<PartyVisibilityConfig | undefined> {
  if (!present(v)) return { ok: true, value: undefined };
  if (!isRecord(v)) return fail(`${what} must be an object`);
  const mode = parseEnum(v.mode, ['open', 'separated', 'custom'] as const, `${what} mode`);
  if (!mode.ok) return mode;
  const config: PartyVisibilityConfig = { mode: mode.value };
  if (present(v.leadPartyId)) {
    const lead = parseId(v.leadPartyId, `${what} lead party`);
    if (!lead.ok) return lead;
    config.leadPartyId = lead.value;
  }
  if (present(v.pairs)) {
    const pairs = parseList(v.pairs, `${what} pairs`, (p) => {
      if (!isRecord(p)) return fail(`${what} pair must be an object`);
      const viewer = parseId(p.viewerPartyId, `${what} viewer party`);
      if (!viewer.ok) return viewer;
      const owner = parseId(p.ownerPartyId, `${what} owner party`);
      if (!owner.ok) return owner;
      return { ok: true, value: { viewerPartyId: viewer.value, ownerPartyId: owner.value } };
    });
    if (!pairs.ok) return pairs;
    config.pairs = pairs.value;
  }
  return { ok: true, value: config };
}

function parseLane(v: unknown): ParseResult<LaneConfig> {
  if (!isRecord(v)) return fail('A side must be an object');
  const id = parseId(v.id, 'A side id');
  if (!id.ok) return id;
  const name = parseName(v.name, 'A side name');
  if (!name.ok) return name;
  const members = parseList(v.members, 'A side’s members', (m) => parseSubject<LaneMemberRef['kind']>(m, LANE_MEMBER_KINDS, 'A side member'));
  if (!members.ok) return members;
  const pv = parsePartyVisibility(v.partyVisibility, 'Party visibility');
  if (!pv.ok) return pv;
  const lane: LaneConfig = { id: id.value, name: name.value, members: unique(members.value) as LaneMemberRef[] };
  if (present(v.defaultDraftVisibility)) {
    const vis = parseEnum(v.defaultDraftVisibility, ['private', 'lane'] as const, 'A side’s draft visibility');
    if (!vis.ok) return vis;
    lane.defaultDraftVisibility = vis.value;
  }
  if (pv.value) lane.partyVisibility = pv.value;
  return { ok: true, value: lane };
}

function parseCheckerPowers(v: unknown): ParseResult<CheckerPowers | undefined> {
  if (!present(v)) return { ok: true, value: undefined };
  if (!isRecord(v)) return fail('Checker powers must be an object');
  const flags: Record<string, boolean> = {};
  for (const key of ['approve', 'addNotes', 'return', 'editWording', 'delete', 'originatorSeesEdits'] as const) {
    const parsed = parseBool(v[key], `Checker power "${key}"`);
    if (!parsed.ok) return parsed;
    flags[key] = parsed.value;
  }
  const override = v.originatorMayOverride;
  if (!isRecord(override)) return fail('Checker powers need an "originatorMayOverride" object');
  const over: Record<string, boolean> = {};
  for (const key of ['return', 'edit', 'delete'] as const) {
    const parsed = parseBool(override[key], `Override "${key}"`);
    if (!parsed.ok) return parsed;
    over[key] = parsed.value;
  }
  return {
    ok: true,
    value: {
      approve: flags.approve!,
      addNotes: flags.addNotes!,
      return: flags.return!,
      editWording: flags.editWording!,
      delete: flags.delete!,
      originatorSeesEdits: flags.originatorSeesEdits!,
      originatorMayOverride: { return: over.return!, edit: over.edit!, delete: over.delete! },
    },
  };
}

const GATE_KINDS: readonly GateItemKind[] = ['comment', 'response', 'status'];

function parseGate(v: unknown): ParseResult<GateConfig> {
  if (!isRecord(v)) return fail('A route must be an object');
  const id = parseId(v.id, 'A route id');
  if (!id.ok) return id;
  const name = parseName(v.name, 'A route name');
  if (!name.ok) return name;
  const from = parseId(v.fromLaneId, 'A route’s starting side');
  if (!from.ok) return from;
  const to = parseList(v.toLaneIds, 'A route’s target sides', (t) => parseId(t, 'A target side'), MAX_LANES);
  if (!to.ok) return to;
  const kinds = parseList(v.itemKinds, 'A route’s item kinds', (k) => parseEnum(k, GATE_KINDS, 'An item kind'), GATE_KINDS.length);
  if (!kinds.ok) return kinds;
  const requires = parseBool(v.requiresCheck, 'A route’s "requires check"');
  if (!requires.ok) return requires;
  const checkers = present(v.checkers)
    ? parseList(v.checkers, 'A route’s checkers', (c) => parseSubject<DraftAccessRef['kind']>(c, ['user', 'group'], 'A checker'))
    : ({ ok: true, value: [] } as ParseResult<DraftAccessRef[]>);
  if (!checkers.ok) return checkers;
  const powers = parseCheckerPowers(v.checkerPowers);
  if (!powers.ok) return powers;
  const gate: GateConfig = {
    id: id.value,
    name: name.value,
    fromLaneId: from.value,
    toLaneIds: [...new Set(to.value)],
    itemKinds: [...new Set(kinds.value)],
    requiresCheck: requires.value,
  };
  if (checkers.value.length) gate.checkers = unique(checkers.value) as DraftAccessRef[];
  if (powers.value) gate.checkerPowers = powers.value;
  return { ok: true, value: gate };
}

const CLOSER_KINDS = ['author', 'assignee', 'designer', 'role', 'user', 'group', 'party', 'lane'] as const;

function parseCloser(v: unknown): ParseResult<CloserRef> {
  if (!isRecord(v)) return fail('A closer must be an object');
  const kind = parseEnum(v.kind, CLOSER_KINDS, 'A closer kind');
  if (!kind.ok) return kind;
  switch (kind.value) {
    case 'author':
    case 'assignee':
    case 'designer':
      return { ok: true, value: { kind: kind.value } };
    case 'role': {
      const role = parseEnum(v.role, ROLE_PRESET_IDS, 'A closer role');
      return role.ok ? { ok: true, value: { kind: 'role', role: role.value } } : role;
    }
    default: {
      const id = parseId(v.id, 'A closer id');
      return id.ok ? { ok: true, value: { kind: kind.value, id: id.value } } : id;
    }
  }
}

function parseClosing(v: unknown): ParseResult<ClosingConfig> {
  if (!isRecord(v)) return fail('Closing rules must be an object');
  const closers = parseList(v.allowedClosers, 'Closers', parseCloser, 50);
  if (!closers.ok) return closers;
  const seen = new Set<string>();
  const allowedClosers = closers.value.filter((c) => {
    const key = JSON.stringify(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const closing: ClosingConfig = { allowedClosers };
  if (present(v.closerNotResponder)) {
    const flag = parseBool(v.closerNotResponder, '"Closer must not be a responder"');
    if (!flag.ok) return flag;
    if (flag.value) closing.closerNotResponder = true;
  }
  return { ok: true, value: closing };
}

/** Reads settings from untrusted JSON. A shape problem is a bad request, not a validation issue. */
export function parseProcessSettings(raw: unknown): ParseResult<ProcessSettings> {
  if (!isRecord(raw)) return fail('Settings must be an object');
  const draft = parseEnum(raw.defaultDraftVisibility, ['private', 'lane'] as const, 'Default draft visibility');
  if (!draft.ok) return draft;
  const tick = parseBool(raw.tickClosesIssue, '"Ticking closes the issue"');
  if (!tick.ok) return tick;
  const amend = present(raw.allowAmendmentWhileOpen)
    ? parseBool(raw.allowAmendmentWhileOpen, '"Amend while open"')
    : ({ ok: true, value: true } as ParseResult<boolean>);
  if (!amend.ok) return amend;
  const editAny = present(raw.reviewersMayEditAny)
    ? parseBool(raw.reviewersMayEditAny, '"Reviewers may edit any comment"')
    : ({ ok: true, value: false } as ParseResult<boolean>);
  if (!editAny.ok) return editAny;
  const onlyAuthor = present(raw.onlyAuthorMayEdit)
    ? parseBool(raw.onlyAuthorMayEdit, '"Only the author may edit"')
    : ({ ok: true, value: false } as ParseResult<boolean>);
  if (!onlyAuthor.ok) return onlyAuthor;
  const lanes = parseList(raw.lanes, 'Sides', parseLane, MAX_LANES);
  if (!lanes.ok) return lanes;
  const gates = parseList(raw.gates, 'Routes', parseGate, MAX_GATES);
  if (!gates.ok) return gates;
  const closing = parseClosing(raw.closing);
  if (!closing.ok) return closing;
  const laneIds = new Set<string>();
  for (const lane of lanes.value) {
    if (laneIds.has(lane.id)) return fail(`Side id "${lane.id}" is used twice`);
    laneIds.add(lane.id);
  }
  const gateIds = new Set<string>();
  for (const gate of gates.value) {
    if (gateIds.has(gate.id)) return fail(`Route id "${gate.id}" is used twice`);
    gateIds.add(gate.id);
  }
  return {
    ok: true,
    value: {
      defaultDraftVisibility: draft.value,
      tickClosesIssue: tick.value,
      allowAmendmentWhileOpen: amend.value,
      reviewersMayEditAny: lanes.value.length === 1 && editAny.value && !onlyAuthor.value,
      onlyAuthorMayEdit: lanes.value.length === 1 && onlyAuthor.value,
      lanes: lanes.value,
      gates: gates.value,
      closing: closing.value,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

function referenceIssues(directory: ProcessDirectory, settings: ProcessSettings): ProcessIssue[] {
  const issues: ProcessIssue[] = [];
  const error = (code: ProcessIssueCode, message: string, targetId?: string): void => {
    issues.push(targetId ? { severity: 'error', code, message, targetId } : { severity: 'error', code, message });
  };
  const users = new Set(directory.people.map((p) => p.userId));
  const parties = new Set(directory.parties.map((p) => p.id));
  const groups = new Set(directory.groups.map((g) => g.id));
  const lanes = new Set(settings.lanes.map((l) => l.id));
  const check = (kind: 'user' | 'group' | 'party', id: string, where: string, targetId?: string): void => {
    if (kind === 'user' && !users.has(id)) error('unknown_member', `${where} names someone who is not on this project`, targetId);
    if (kind === 'group' && !groups.has(id)) error('unknown_group', `${where} names a group that is not on this project`, targetId);
    if (kind === 'party' && !parties.has(id)) error('unknown_party', `${where} names a firm that is not on this project`, targetId);
  };
  for (const lane of settings.lanes) {
    for (const m of lane.members) check(m.kind, m.id, `Side "${lane.name}"`, lane.id);
    if (lane.partyVisibility?.leadPartyId) check('party', lane.partyVisibility.leadPartyId, `Side "${lane.name}"`, lane.id);
  }
  for (const gate of settings.gates) {
    for (const c of gate.checkers ?? []) check(c.kind, c.id, `Route "${gate.name}"`, gate.id);
  }
  for (const c of settings.closing.allowedClosers) {
    if (c.kind === 'user' || c.kind === 'group' || c.kind === 'party') check(c.kind, c.id, 'The closing rules');
    if (c.kind === 'lane' && !lanes.has(c.id)) error('unknown_lane', 'The closing rules name a side that does not exist');
  }
  return issues;
}

/** Active people who would be on no side: they could not see any of this scope's work. */
function sidelessMemberIssues(project: ProjectConfig, process: ProcessConfig): ProcessIssue[] {
  const issues: ProcessIssue[] = [];
  for (const member of project.members) {
    if (member.state !== 'active') continue;
    if (memberLaneIds(member, process).length === 0) {
      issues.push({
        severity: 'warning',
        code: 'member_without_side',
        message: `${member.name ?? member.userId} is not on any side, so cannot see any of this review`,
        targetId: member.userId,
      });
    }
  }
  return issues;
}

export interface ValidateInput {
  projectId: string;
  directory: ProcessDirectory;
  identity: ScopeIdentity;
  settings: ProcessSettings;
  /** The parent review's configuration, when the scope is a session inside a review. */
  parentReview?: ProcessConfig;
}

/**
 * Everything wrong with `settings`, or worth knowing about them: unknown people, the policy
 * validator's findings (routes nobody can use, items that can get stuck, nobody able to close,
 * a session that widens its review) and people left on no side.
 */
export function validateProcessSettings(input: ValidateInput): ProcessReport {
  const { settings } = input;
  const issues: ProcessIssue[] = [];
  if (settings.lanes.length > MAX_LANES) {
    issues.push({ severity: 'error', code: 'no_lanes', message: `A review has at most ${MAX_LANES} sides` });
  }
  issues.push(...referenceIssues(input.directory, settings));
  const project = projectConfigFor(input.projectId, input.directory, settings);
  const process = processConfigFor(input.identity, settings);
  const report = validateProcess(project, process, input.parentReview ? { parentReview: input.parentReview } : {});
  issues.push(...report.issues);
  issues.push(...sidelessMemberIssues(project, process));
  const ordered = [...issues.filter((i) => i.severity === 'error'), ...issues.filter((i) => i.severity === 'warning')];
  return { ok: ordered.every((i) => i.severity !== 'error'), issues: ordered };
}

// ---------------------------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------------------------

/** Makes an id for a side or route that is not stored yet. The store replaces it with its own. */
export type NewId = () => string;

/**
 * The starting settings of a preset, built on `settings` so that what exists stays: the first
 * existing side becomes the preset's own side (the one the work is done on), and the others take
 * the remaining sides in order, with their people. A side that is not in the preset is left out,
 * and saving refuses to remove one that already has items. Everyone on the project is put on the
 * single side of "one side". A side with nobody on it is reported by the validator, not guessed at.
 */
export function buildPreset(
  preset: ProcessPresetId,
  current: ProcessSettings,
  directory: ProcessDirectory,
  newId: NewId,
): ProcessSettings {
  const membersOf = (lane: LaneConfig | undefined): LaneMemberRef[] => (lane ? [...lane.members] : []);
  const existing = current.lanes;
  const allActive: LaneMemberRef[] = directory.people.filter((p) => p.state === 'active').map((p) => ({ kind: 'user', id: p.userId }));

  let generated: ProcessConfig;
  let own: string;
  let order: string[];
  switch (preset) {
    case 'one_side':
      generated = presets.singleTeam({ id: 'preset', members: allActive, allowedClosers: OPEN_PROCESS_CLOSING.allowedClosers });
      own = 'team';
      order = ['team'];
      break;
    case 'two_sides':
      generated = presets.twoSided({ id: 'preset', clientMembers: [], firmMembers: [] });
      own = 'firm';
      order = ['client', 'firm'];
      break;
    case 'three_sides':
      generated = presets.threeSided({ id: 'preset', clientMembers: [], certifierMembers: [], partnerMembers: [] });
      own = 'partner';
      order = ['client', 'certifier', 'partner'];
      break;
  }

  // The preset's side keys -> the existing side each takes over (or a new one).
  const takeover = new Map<string, LaneConfig | undefined>();
  takeover.set(own, existing[0]);
  const rest = order.filter((k) => k !== own);
  existing.slice(1).forEach((lane, i) => {
    const key = rest[i];
    if (key !== undefined) takeover.set(key, lane);
  });

  const laneIdOf = new Map<string, string>();
  for (const key of order) laneIdOf.set(key, takeover.get(key)?.id ?? newId());

  const lanes: LaneConfig[] = generated.lanes.map((lane) => {
    const old = takeover.get(lane.id);
    const members = preset === 'one_side' ? allActive : membersOf(old);
    const out: LaneConfig = { id: laneIdOf.get(lane.id)!, name: lane.name, members };
    if (lane.defaultDraftVisibility) out.defaultDraftVisibility = lane.defaultDraftVisibility;
    if (lane.partyVisibility) out.partyVisibility = lane.partyVisibility;
    return out;
  });

  const routeKey = (from: string, to: readonly string[]): string => `${from}>${[...to].sort().join(',')}`;
  const existingGates = new Map(current.gates.map((g) => [routeKey(g.fromLaneId, g.toLaneIds), g.id]));
  const gates: GateConfig[] = generated.gates.map((gate) => {
    const from = laneIdOf.get(gate.fromLaneId)!;
    const to = gate.toLaneIds.map((l) => laneIdOf.get(l)!);
    const out: GateConfig = {
      id: existingGates.get(routeKey(from, to)) ?? newId(),
      name: gate.name,
      fromLaneId: from,
      toLaneIds: to,
      itemKinds: [...gate.itemKinds],
      requiresCheck: gate.requiresCheck,
    };
    if (gate.checkers?.length) out.checkers = [...gate.checkers];
    if (gate.checkerPowers) out.checkerPowers = gate.checkerPowers;
    return out;
  });

  const closers = generated.closing.allowedClosers.map((c): CloserRef => (c.kind === 'lane' ? { kind: 'lane', id: laneIdOf.get(c.id) ?? c.id } : c));
  return {
    defaultDraftVisibility: generated.defaultDraftVisibility,
    tickClosesIssue: current.tickClosesIssue,
    allowAmendmentWhileOpen: generated.allowAmendmentWhileOpen,
    reviewersMayEditAny: preset === 'one_side',
    onlyAuthorMayEdit: false,
    lanes,
    gates,
    closing: { allowedClosers: closers, ...(generated.closing.closerNotResponder ? { closerNotResponder: true } : {}) },
  };
}

/**
 * Whether `settings` is literally "Everyone sees everything": one side, no routes, shared drafts
 * (not private), open firm visibility (not separated/custom), and — when `directory` is given —
 * every active project member on that side.
 */
export function isOpenProcess(settings: ProcessSettings, directory?: ProcessDirectory): boolean {
  const { lanes, gates } = settings;
  if (lanes.length !== 1 || gates.length !== 0) return false;
  const lane = lanes[0]!;
  if (settings.defaultDraftVisibility !== 'lane') return false;
  if ((lane.defaultDraftVisibility ?? settings.defaultDraftVisibility) !== 'lane') return false;
  if ((lane.partyVisibility?.mode ?? 'open') !== 'open') return false;
  if (directory) {
    for (const person of directory.people) {
      if (person.state !== 'active') continue;
      const member: ProjectMember = {
        userId: person.userId,
        name: person.name,
        partyId: person.partyId,
        groupIds: person.groupIds,
        state: person.state,
      };
      if (!lane.members.some((ref) => matchesSubject(member, ref))) return false;
    }
  }
  return true;
}

/** Which starting preset the settings still are in shape, or `custom` once they have been changed. */
export function detectPreset(settings: ProcessSettings, directory?: ProcessDirectory): ProcessPresetId | 'custom' {
  const { lanes, gates } = settings;
  if (lanes.length === 1 && gates.length === 0) return isOpenProcess(settings, directory) ? 'one_side' : 'custom';
  const link = (from: string, to: string): boolean => gates.some((g) => g.fromLaneId === from && g.toLaneIds.includes(to));
  if (lanes.length === 2 && gates.length === 2) {
    const [a, b] = lanes as [LaneConfig, LaneConfig];
    if (link(a.id, b.id) && link(b.id, a.id)) return 'two_sides';
  }
  if (lanes.length === 3 && gates.length >= 4 && gates.length <= 5) {
    for (const hub of lanes) {
      const others = lanes.filter((l) => l.id !== hub.id);
      const spokes = others.every((o) => link(o.id, hub.id) && link(hub.id, o.id));
      const direct = gates.some((g) => g.fromLaneId !== hub.id && g.toLaneIds.some((t) => t !== hub.id));
      if (spokes && !direct) return 'three_sides';
    }
  }
  return 'custom';
}

/** A short stable fingerprint of the settings, for a save to say which version it was made from. */
export function settingsVersion(settings: ProcessSettings): string {
  return createHash('sha256').update(JSON.stringify(canonical(settings))).digest('hex').slice(0, 32);
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (isRecord(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/** Gives every side and route that is not in `known` a new id of its own, and follows the references. */
export function assignIds(
  settings: ProcessSettings,
  knownLaneIds: ReadonlySet<string>,
  knownGateIds: ReadonlySet<string>,
  newId: NewId,
): ProcessSettings {
  const laneMap = new Map<string, string>();
  for (const lane of settings.lanes) laneMap.set(lane.id, knownLaneIds.has(lane.id) ? lane.id : newId());
  const lane = (id: string): string => laneMap.get(id) ?? id;
  return {
    ...settings,
    lanes: settings.lanes.map((l) => ({ ...l, id: lane(l.id) })),
    gates: settings.gates.map((g) => ({
      ...g,
      id: knownGateIds.has(g.id) ? g.id : newId(),
      fromLaneId: lane(g.fromLaneId),
      toLaneIds: g.toLaneIds.map(lane),
    })),
    closing: {
      ...settings.closing,
      allowedClosers: settings.closing.allowedClosers.map((c) => (c.kind === 'lane' ? { kind: 'lane', id: lane(c.id) } : c)),
    },
  };
}

/** The rows the party matrix compiles to, which the database keeps beside the mode. */
export function partyVisibilityRows(
  project: ProjectConfig,
  process: ProcessConfig,
): { laneId: string; viewerPartyId: string; ownerPartyId: string }[] {
  return compilePartyVisibility(process, project);
}

export interface WidenedLane {
  laneId: string;
  laneName: string;
  reason: 'members' | 'party_visibility' | 'both';
}

const memberRefKey = (m: LaneMemberRef): string => `${m.kind}\0${m.id}`;

/**
 * Existing sides whose change would expose items already shared within the side (`internal`
 * access rows): adding people/firms/groups to the side, or widening its firm visibility matrix.
 */
export function widenedLanes(
  projectId: string,
  directory: ProcessDirectory,
  identity: ScopeIdentity,
  before: ProcessSettings,
  after: ProcessSettings,
): WidenedLane[] {
  const beforeById = new Map(before.lanes.map((l) => [l.id, l]));
  const beforeProject = projectConfigFor(projectId, directory, before);
  const afterProject = projectConfigFor(projectId, directory, after);
  const beforeProcess = processConfigFor(identity, before);
  const afterProcess = processConfigFor(identity, after);
  const beforeMatrix = compilePartyVisibility(beforeProcess, beforeProject);
  const afterMatrix = compilePartyVisibility(afterProcess, afterProject);

  const pairsByLane = (rows: readonly { laneId: string; viewerPartyId: string; ownerPartyId: string }[]): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>();
    for (const r of rows) {
      let set = map.get(r.laneId);
      if (!set) {
        set = new Set();
        map.set(r.laneId, set);
      }
      set.add(`${r.viewerPartyId}\0${r.ownerPartyId}`);
    }
    return map;
  };
  const beforePairs = pairsByLane(beforeMatrix);
  const afterPairs = pairsByLane(afterMatrix);

  const activeUsersInLane = (project: ProjectConfig, process: ProcessConfig, laneId: string): Set<string> => {
    const out = new Set<string>();
    for (const m of project.members) {
      if (m.state === 'active' && memberLaneIds(m, process).includes(laneId)) out.add(m.userId);
    }
    return out;
  };

  const out: WidenedLane[] = [];
  for (const afterLane of after.lanes) {
    const beforeLane = beforeById.get(afterLane.id);
    if (!beforeLane) continue;

    const beforeKeys = new Set(beforeLane.members.map(memberRefKey));
    const addedRef = afterLane.members.some((m) => !beforeKeys.has(memberRefKey(m)));
    const beforeUsers = activeUsersInLane(beforeProject, beforeProcess, afterLane.id);
    const afterUsers = activeUsersInLane(afterProject, afterProcess, afterLane.id);
    const addedUser = [...afterUsers].some((u) => !beforeUsers.has(u));
    const membersWidened = addedRef || addedUser;

    const beforeMode = beforeLane.partyVisibility?.mode ?? 'open';
    const afterMode = afterLane.partyVisibility?.mode ?? 'open';
    const prevSet = beforePairs.get(afterLane.id) ?? new Set<string>();
    const nextSet = afterPairs.get(afterLane.id) ?? new Set<string>();
    const addedPair = [...nextSet].some((p) => !prevSet.has(p));
    const partyWidened = addedPair || (beforeMode !== 'open' && afterMode === 'open');

    if (membersWidened || partyWidened) {
      out.push({
        laneId: afterLane.id,
        laneName: afterLane.name,
        reason: membersWidened && partyWidened ? 'both' : membersWidened ? 'members' : 'party_visibility',
      });
    }
  }
  return out;
}

export interface ProcessAuditDiff {
  membersChanged: { laneId: string; added: LaneMemberRef[]; removed: LaneMemberRef[] }[];
  draftVisibilityChanged: string[];
  partyVisibilityChanged: string[];
  gatesAdded: string[];
  gatesRemoved: string[];
  actorAddedSelfToLane: boolean;
}

/** Structured summary of what changed between two process settings, for the audit stream. */
export function processAuditDiff(
  projectId: string,
  directory: ProcessDirectory,
  identity: ScopeIdentity,
  before: ProcessSettings,
  after: ProcessSettings,
  actorId: string,
): ProcessAuditDiff {
  const beforeLanes = new Map(before.lanes.map((l) => [l.id, l]));
  const afterLanes = new Map(after.lanes.map((l) => [l.id, l]));
  const membersChanged: ProcessAuditDiff['membersChanged'] = [];
  const draftVisibilityChanged: string[] = [];
  const partyVisibilityChanged: string[] = [];

  for (const afterLane of after.lanes) {
    const beforeLane = beforeLanes.get(afterLane.id);
    const prevMembers = beforeLane?.members ?? [];
    const prevKeys = new Set(prevMembers.map(memberRefKey));
    const nextKeys = new Set(afterLane.members.map(memberRefKey));
    const added = afterLane.members.filter((m) => !prevKeys.has(memberRefKey(m)));
    const removed = prevMembers.filter((m) => !nextKeys.has(memberRefKey(m)));
    if (added.length > 0 || removed.length > 0) {
      membersChanged.push({ laneId: afterLane.id, added, removed });
    }
    if (beforeLane) {
      const prevDraft = beforeLane.defaultDraftVisibility ?? before.defaultDraftVisibility;
      const nextDraft = afterLane.defaultDraftVisibility ?? after.defaultDraftVisibility;
      if (beforeLane.defaultDraftVisibility !== afterLane.defaultDraftVisibility || prevDraft !== nextDraft) {
        draftVisibilityChanged.push(afterLane.id);
      }
      const prevPv = JSON.stringify(canonical(beforeLane.partyVisibility ?? { mode: 'open' }));
      const nextPv = JSON.stringify(canonical(afterLane.partyVisibility ?? { mode: 'open' }));
      if (prevPv !== nextPv) {
        partyVisibilityChanged.push(afterLane.id);
      }
    }
  }
  for (const beforeLane of before.lanes) {
    if (!afterLanes.has(beforeLane.id) && beforeLane.members.length > 0) {
      membersChanged.push({ laneId: beforeLane.id, added: [], removed: [...beforeLane.members] });
    }
  }

  const beforeGateIds = new Set(before.gates.map((g) => g.id));
  const afterGateIds = new Set(after.gates.map((g) => g.id));
  const gatesAdded = after.gates.filter((g) => !beforeGateIds.has(g.id)).map((g) => g.id);
  const gatesRemoved = before.gates.filter((g) => !afterGateIds.has(g.id)).map((g) => g.id);

  const beforeProject = projectConfigFor(projectId, directory, before);
  const afterProject = projectConfigFor(projectId, directory, after);
  const beforeProcess = processConfigFor(identity, before);
  const afterProcess = processConfigFor(identity, after);
  const actorBefore = beforeProject.members.find((m) => m.userId === actorId);
  const actorAfter = afterProject.members.find((m) => m.userId === actorId);
  const beforeActorLanes = new Set(actorBefore ? memberLaneIds(actorBefore, beforeProcess) : []);
  const afterActorLanes = actorAfter ? memberLaneIds(actorAfter, afterProcess) : [];
  const actorAddedSelfToLane = afterActorLanes.some((id) => !beforeActorLanes.has(id));

  return {
    membersChanged,
    draftVisibilityChanged,
    partyVisibilityChanged,
    gatesAdded,
    gatesRemoved,
    actorAddedSelfToLane,
  };
}

// ---------------------------------------------------------------------------------------------
// Reading it back for a person who may not see the whole of it
// ---------------------------------------------------------------------------------------------

/**
 * What a member who is not an admin is shown: the sides and routes, but only the people of their
 * own sides, and not who the checkers are. Which firms and people stand on the other side of a
 * wall is not theirs to read.
 */
export function redactSettingsFor(settings: ProcessSettings, viewerLaneIds: ReadonlySet<string>): ProcessSettings {
  return {
    ...settings,
    lanes: settings.lanes.map((lane) =>
      viewerLaneIds.has(lane.id) ? lane : { ...lane, members: [], partyVisibility: lane.partyVisibility && { mode: lane.partyVisibility.mode } },
    ),
    gates: settings.gates.map((g) => {
      const { checkers: _checkers, ...rest } = g;
      return viewerLaneIds.has(g.fromLaneId) ? g : rest;
    }),
    closing: {
      ...settings.closing,
      allowedClosers: settings.closing.allowedClosers.filter((c) => c.kind !== 'user' && c.kind !== 'group' && c.kind !== 'party'),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// "View as"
// ---------------------------------------------------------------------------------------------

export type Perspective = { laneId: string } | { partyId: string } | { userId: string };

export interface PersonRef {
  userId: string;
  name: string;
}

export interface ViewAsSide {
  laneId: string;
  name: string;
  /** Whether the perspective is on this side. */
  own: boolean;
  /** Where a new draft made on this side is seen: by its author and checkers, or by the whole side. */
  draftVisibility: DraftVisibility;
  /** What the perspective sees of this side's drafts: only a side's own people ever see its drafts. */
  seesDrafts: 'none' | 'author_and_checkers' | 'whole_side';
  /** Whether items released from other sides reach this side. */
  receivesFrom: string[];
}

export interface ViewAsRoute {
  gateId: string;
  name: string;
  fromLaneId: string;
  toLaneIds: string[];
  itemKinds: GateItemKind[];
  requiresCheck: boolean;
  /** People on the starting side who can release through it. */
  releasers: PersonRef[];
  /** People who can check items before they leave, when it requires a check. */
  checkers: PersonRef[];
  /** What the receiving side's checkers may do to what arrives. */
  checkerPowers: CheckerPowers | null;
}

export interface ViewAsSampleItem {
  id: string;
  /** A comment, or a response to one. */
  itemKind: 'comment' | 'response';
  /** The side the made-up item was written on. */
  originLaneId: string;
  originPartyId: string | null;
  kind: 'draft' | 'released';
  viaGateId: string | null;
  visible: boolean;
  /** How the perspective sees it, when it does. */
  visibility: 'draft' | 'internal' | 'released' | null;
}

export interface ViewAsPreview {
  perspective: { kind: 'lane' | 'party' | 'user'; laneIds: string[]; partyId: string | null; userId: string | null };
  sides: ViewAsSide[];
  routesOut: ViewAsRoute[];
  routesIn: ViewAsRoute[];
  /** The firms whose own items the perspective sees inside each of its sides. */
  partiesSeen: { laneId: string; partyIds: string[] }[];
  closing: {
    rules: CloserRef[];
    people: PersonRef[];
    authorMayClose: boolean;
    assigneeMayClose: boolean;
    closerNotResponder: boolean;
    tickClosesIssue: boolean;
  };
  /** A made-up scenario, never the project's own items. */
  sample: ViewAsSampleItem[];
}

const SAMPLE_PREFIX = 'sample';

type SampleRecord = Omit<ViewAsSampleItem, 'visible' | 'visibility'>;

function personRef(p: ProcessPerson): PersonRef {
  return { userId: p.userId, name: p.name };
}

function activeProject(project: ProjectConfig): ProjectMember[] {
  return project.members.filter((m) => m.state === 'active');
}

/** People of `lane` who hold a release grant for `gate`, as the validator counts them. */
function releasersOf(project: ProjectConfig, process: ProcessConfig, gate: GateConfig): ProjectMember[] {
  return activeProject(project).filter((m) => {
    const lanes = memberLaneIds(m, process);
    if (!lanes.includes(gate.fromLaneId)) return false;
    return effectiveGrantsForMember(m, project, process, lanes).some(
      (g) => g.action === 'release' && (g.gateIds === '*' || (g.gateIds ?? []).includes(gate.id)),
    );
  });
}

export function checkersOf(project: ProjectConfig, process: ProcessConfig, gate: GateConfig): ProjectMember[] {
  return activeProject(project).filter((m) => {
    const lanes = memberLaneIds(m, process);
    if (!lanes.includes(gate.fromLaneId)) return false;
    const assigned = (gate.checkers ?? []).some((c) => (c.kind === 'user' ? m.userId === c.id : m.groupIds.includes(c.id)));
    return assigned || effectiveGrantsForMember(m, project, process, lanes).some((g) => g.action === 'check.review');
  });
}

/** A stand-in issue, to ask a closing rule who matches it without naming anyone's real item. */
function standInIssue(scopeId: string, laneId: string): ItemMeta {
  return {
    kind: 'issue',
    id: `${SAMPLE_PREFIX}-issue`,
    scopeId,
    originLaneId: laneId,
    owner: { userId: `${SAMPLE_PREFIX}-author`, partyId: null, groupId: null },
    draftVisibility: 'lane',
    checkingState: 'released',
    assignedCheckers: [],
    releasesByLane: {},
    latestRev: 1,
    history: [],
  };
}

/**
 * A scenario made of nothing real: one made-up author per side (and per firm on a side with firms)
 * writes a draft and an item they release through the side's first route for comments. The sample
 * runs through the same `@nb/policy` rules as real items, so what the perspective sees of it is
 * what the settings would let it see of real ones.
 */
function runSample(
  identity: ScopeIdentity,
  settings: ProcessSettings,
  real: { project: ProjectConfig; process: ProcessConfig },
): { project: ProjectConfig; process: ProcessConfig; items: SampleRecord[]; state: ReturnType<typeof createPolicyState> } {
  const members: ProjectMember[] = [];
  const roles: RoleAssignment[] = [];
  const authors = new Map<string, { userId: string; partyId: string | null }[]>();
  for (const lane of settings.lanes) {
    const partyIds = partiesInLane(lane, real.project).slice(0, 4);
    const list: { userId: string; partyId: string | null }[] = (partyIds.length ? partyIds : [null]).map((partyId, i) => ({
      userId: `${SAMPLE_PREFIX}-author-${lane.id}-${i}`,
      partyId,
    }));
    list.push({ userId: `${SAMPLE_PREFIX}-checker-${lane.id}`, partyId: list[0]!.partyId });
    authors.set(lane.id, list);
    for (const a of list) {
      members.push({ userId: a.userId, partyId: a.partyId, groupIds: [], state: 'active' });
      roles.push({ subject: { kind: 'user', id: a.userId }, role: 'lead_reviewer', level: 'project', gateIds: '*', transitions: '*' });
    }
  }
  const project: ProjectConfig = { ...real.project, members, roles, grants: [] };
  const process: ProcessConfig = {
    ...real.process,
    lanes: settings.lanes.map((lane) => ({
      ...lane,
      members: authors.get(lane.id)!.map((a) => ({ kind: 'user', id: a.userId }) as const),
    })),
    gates: settings.gates.map((g) => ({ ...g, checkers: [] })),
    grants: [],
    roles: [],
  };

  let state = createPolicyState();
  const items: SampleRecord[] = [];
  let seq = 0;
  let n = 0;
  const run = (userId: string, action: Parameters<typeof executeAction>[2]) => {
    const result = executeAction(state, userId, action, { project, process, now: 1000 + n, opSeq: (seq += 20) });
    if (result.ok) state = result.state;
    return result.ok;
  };
  /** Checks (when the route needs it) and releases one made-up item through `gate`. */
  const send = (gate: GateConfig, author: string, checker: string, kind: 'issue' | 'response', id: string): boolean => {
    if (gate.requiresCheck) {
      run(author, { type: 'submit', kind, id });
      run(checker, { type: 'approve', kind, id });
    }
    return run(author, { type: 'release', gateId: gate.id, toLaneIds: gate.toLaneIds, items: [{ kind, id }] });
  };

  // Comments: one that stays a draft, and one sent through the side's first route for comments.
  const sent: { id: string; originLaneId: string; toLaneIds: readonly string[] }[] = [];
  for (const lane of settings.lanes) {
    const list = authors.get(lane.id)!;
    const checker = list[list.length - 1]!;
    for (const author of list.slice(0, -1)) {
      n += 1;
      const draftId = `${SAMPLE_PREFIX}-draft-${n}`;
      if (run(author.userId, { type: 'createIssue', id: draftId, title: 'Sample draft' })) {
        items.push({ id: draftId, itemKind: 'comment', originLaneId: lane.id, originPartyId: author.partyId, kind: 'draft', viaGateId: null });
      }
      const sentId = `${SAMPLE_PREFIX}-sent-${n}`;
      const gate = process.gates.find((g) => g.fromLaneId === lane.id && g.itemKinds.includes('comment'));
      if (!run(author.userId, { type: 'createIssue', id: sentId, title: 'Sample comment' })) continue;
      if (gate) {
        const released = send(gate, author.userId, checker.userId, 'issue', sentId);
        items.push({ id: sentId, itemKind: 'comment', originLaneId: lane.id, originPartyId: author.partyId, kind: released ? 'released' : 'draft', viaGateId: released ? gate.id : null });
        if (released) sent.push({ id: sentId, originLaneId: lane.id, toLaneIds: gate.toLaneIds });
      } else {
        // One side: items are shared with it as they are made. With several sides and no route out,
        // the item stays where it was written, which the validator reports as a stuck item.
        items.push({ id: sentId, itemKind: 'comment', originLaneId: lane.id, originPartyId: author.partyId, kind: process.autoReleaseOnCreate ? 'released' : 'draft', viaGateId: null });
      }
    }
  }

  // Responses: a side that received a comment answers it, once as a draft and once through a route for responses.
  for (const lane of settings.lanes) {
    const gate = process.gates.find((g) => g.fromLaneId === lane.id && g.itemKinds.includes('response'));
    const comment = sent.find((s) => s.toLaneIds.includes(lane.id) && gate?.toLaneIds.includes(s.originLaneId));
    const list = authors.get(lane.id)!;
    const author = list[0]!;
    const checker = list[list.length - 1]!;
    if (!gate || !comment) continue;
    n += 1;
    const draftId = `${SAMPLE_PREFIX}-reply-draft-${n}`;
    if (run(author.userId, { type: 'respond', id: draftId, parent: { kind: 'issue', id: comment.id }, body: 'Sample reply' })) {
      items.push({ id: draftId, itemKind: 'response', originLaneId: lane.id, originPartyId: author.partyId, kind: 'draft', viaGateId: null });
    }
    const sentId = `${SAMPLE_PREFIX}-reply-sent-${n}`;
    if (run(author.userId, { type: 'respond', id: sentId, parent: { kind: 'issue', id: comment.id }, body: 'Sample reply' })) {
      const released = send(gate, author.userId, checker.userId, 'response', sentId);
      items.push({ id: sentId, itemKind: 'response', originLaneId: lane.id, originPartyId: author.partyId, kind: released ? 'released' : 'draft', viaGateId: released ? gate.id : null });
    }
  }
  return { project, process, items, state };
}

/**
 * The preview of `settings` as seen from `perspective`: which sides' drafts it sees (only its
 * own, and only as author, checker or fellow side member), what it can release and where, who checks
 * and who closes, and how a made-up sample comes out. Nothing here reads an item of the project.
 */
export function buildViewAsPreview(
  projectId: string,
  directory: ProcessDirectory,
  identity: ScopeIdentity,
  settings: ProcessSettings,
  perspective: Perspective,
): ViewAsPreview | { error: 'unknown_lane' | 'unknown_party' | 'unknown_member' } {
  const project = projectConfigFor(projectId, directory, settings);
  const process = processConfigFor(identity, settings);
  const peopleById = new Map(directory.people.map((p) => [p.userId, p]));
  const laneNames = new Map(settings.lanes.map((l) => [l.id, l.name]));

  let kind: 'lane' | 'party' | 'user';
  let laneIds: string[];
  let partyId: string | null = null;
  let userId: string | null = null;
  let groupIds: string[] = [];
  if ('laneId' in perspective) {
    if (!laneNames.has(perspective.laneId)) return { error: 'unknown_lane' };
    kind = 'lane';
    laneIds = [perspective.laneId];
  } else if ('partyId' in perspective) {
    if (!directory.parties.some((p) => p.id === perspective.partyId)) return { error: 'unknown_party' };
    kind = 'party';
    partyId = perspective.partyId;
    // A firm is on the sides where any of its people (or the firm itself) is named.
    laneIds = process.lanes.filter((lane) => partiesInLane(lane, project).includes(perspective.partyId)).map((lane) => lane.id);
  } else {
    const person = peopleById.get(perspective.userId);
    if (!person || person.state !== 'active') return { error: 'unknown_member' };
    kind = 'user';
    userId = person.userId;
    partyId = person.partyId;
    groupIds = person.groupIds;
    laneIds = memberLaneIds(project.members.find((m) => m.userId === person.userId)!, process);
  }
  const mine = new Set(laneIds);

  const sides: ViewAsSide[] = settings.lanes.map((lane) => {
    const draftVisibility = lane.defaultDraftVisibility ?? settings.defaultDraftVisibility;
    const own = mine.has(lane.id);
    return {
      laneId: lane.id,
      name: lane.name,
      own,
      draftVisibility,
      seesDrafts: !own ? 'none' : draftVisibility === 'lane' ? 'whole_side' : 'author_and_checkers',
      receivesFrom: [...new Set(settings.gates.filter((g) => g.toLaneIds.includes(lane.id)).map((g) => g.fromLaneId))],
    };
  });

  const routeOf = (gate: GateConfig): ViewAsRoute => ({
    gateId: gate.id,
    name: gate.name,
    fromLaneId: gate.fromLaneId,
    toLaneIds: [...gate.toLaneIds],
    itemKinds: [...gate.itemKinds],
    requiresCheck: gate.requiresCheck,
    releasers: releasersOf(project, process, gate).map((m) => personRef(peopleById.get(m.userId)!)),
    checkers: gate.requiresCheck || (gate.checkers?.length ?? 0) > 0 ? checkersOf(project, process, gate).map((m) => personRef(peopleById.get(m.userId)!)) : [],
    checkerPowers: gate.checkerPowers ?? null,
  });
  const routesOut = settings.gates.filter((g) => mine.has(g.fromLaneId)).map(routeOf);
  const routesIn = settings.gates.filter((g) => !mine.has(g.fromLaneId) && g.toLaneIds.some((t) => mine.has(t))).map(routeOf);

  const matrix = compilePartyVisibility(process, project);
  const partiesSeen = partyId
    ? laneIds
        .filter((laneId) => (settings.lanes.find((l) => l.id === laneId)?.partyVisibility?.mode ?? 'open') !== 'open')
        .map((laneId) => ({
          laneId,
          partyIds: [...new Set(matrix.filter((r) => r.laneId === laneId && r.viewerPartyId === partyId).map((r) => r.ownerPartyId))],
        }))
    : [];

  const closing = settings.closing;
  const stand = standInIssue(identity.id, laneIds[0] ?? settings.lanes[0]?.id ?? '');
  const closers = activeProject(project).filter((m) => {
    const lanes = memberLaneIds(m, process);
    const roles = effectiveRolesForMember(m, project, process, lanes);
    return closing.allowedClosers.some((ref) => matchesCloserRef(ref, m, lanes, roles, stand, project));
  });

  const sample = runSample(identity, settings, { project, process });
  // The policy finds a viewer's sides from the sides' member lists, so the made-up viewer joins the
  // sides of the perspective (and nothing else) before the sample is looked at through their eyes.
  const viewerId = `${SAMPLE_PREFIX}-viewer`;
  const viewerProject: ProjectConfig = { ...sample.project, members: [...sample.project.members, { userId: viewerId, partyId, groupIds: [], state: 'active' }] };
  const viewerProcess: ProcessConfig = {
    ...sample.process,
    lanes: sample.process.lanes.map((lane) => (mine.has(lane.id) ? { ...lane, members: [...lane.members, { kind: 'user' as const, id: viewerId }] } : lane)),
  };
  const views = laneIds.map((laneId) => viewAsPerspective({ id: viewerId, laneId, partyId, groupIds: [] }, viewerProject, viewerProcess, sample.state));
  const sampleItems: ViewAsSampleItem[] = sample.items.map((item) => {
    const seen = views.map((v) => (item.itemKind === 'comment' ? v.issues[item.id] : v.responses[item.id])).find((i) => i !== undefined);
    return { ...item, visible: !!seen, visibility: seen ? seen.visibility : null };
  });

  return {
    perspective: { kind, laneIds, partyId, userId },
    sides,
    routesOut,
    routesIn,
    partiesSeen,
    closing: {
      rules: [...closing.allowedClosers],
      people: closers.map((m) => personRef(peopleById.get(m.userId)!)),
      authorMayClose: closing.allowedClosers.some((c) => c.kind === 'author'),
      assigneeMayClose: closing.allowedClosers.some((c) => c.kind === 'assignee'),
      closerNotResponder: closing.closerNotResponder === true,
      tickClosesIssue: settings.tickClosesIssue,
    },
    sample: sampleItems,
  };
}
