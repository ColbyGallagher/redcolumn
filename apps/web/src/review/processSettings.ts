import { msg } from '@nb/i18n';
import type {
  CheckerPowers,
  CloserRule,
  DraftVisibility,
  ProcessIssue,
  ProcessPerson,
  ProcessPresetId,
  ProcessReport,
  ProcessSettings,
  Route,
  RouteItemKind,
  Side,
} from './processApi.ts';

/*
 * What the review process editor shows and does, apart from the screen: the words for presets,
 * rules and problems, and the edits to a draft of the settings. Every edit returns new settings and
 * leaves the old ones alone; the server checks the result before anything is stored.
 */

export const MAX_SIDES = 12;

export function presetLabel(preset: ProcessPresetId | 'custom'): string {
  switch (preset) {
    case 'one_side':
      return msg('Everyone sees everything');
    case 'two_sides':
      return msg('Firm and client (2 sides)');
    case 'three_sides':
      return msg('Certified review (3 sides)');
    case 'custom':
      return msg('Custom');
  }
}

export function presetSummary(preset: ProcessPresetId, sides = true): string {
  switch (preset) {
    case 'one_side':
      // Releasing is between sides, so it is not spoken of where there are none to show.
      if (!sides) return msg('Everyone on the project sees every comment, reply and status as soon as it is made, with no checking.');
      return msg('Everyone on the project sees every comment, reply and status as soon as it is made, with no checking or releasing.');
    case 'two_sides':
      return msg('The client comments and the firm answers. Neither sees the other’s drafts.');
    case 'three_sides':
      return msg('A client, a firm and an independent certifier, with a check before comments leave a side.');
  }
}

export const PRESET_IDS: readonly ProcessPresetId[] = ['one_side', 'two_sides', 'three_sides'];

export function draftVisibilityLabel(visibility: DraftVisibility): string {
  return visibility === 'lane' ? msg('Shared within side') : msg('Private to author and checkers');
}

export function itemKindLabel(kind: RouteItemKind): string {
  switch (kind) {
    case 'comment':
      return msg('Comments');
    case 'response':
      return msg('Responses');
    case 'status':
      return msg('Status changes');
  }
}

export const ITEM_KINDS: readonly RouteItemKind[] = ['comment', 'response', 'status'];

export function partyVisibilityLabel(mode: 'open' | 'separated' | 'custom', sides = true): string {
  switch (mode) {
    case 'open':
      return sides ? msg('Open: firms on this side see each other’s items') : msg('Open: firms see each other’s items');
    case 'separated':
      return msg('Separated: each firm sees only its own and the lead firm’s');
    case 'custom':
      return msg('Custom');
  }
}

/** The checker powers a route starts with when it is first given any. */
export const DEFAULT_CHECKER_POWERS: CheckerPowers = {
  approve: true,
  addNotes: true,
  return: true,
  editWording: false,
  delete: false,
  originatorSeesEdits: true,
  originatorMayOverride: { return: false, edit: false, delete: false },
};

export type PowerKey = 'approve' | 'return' | 'editWording' | 'delete' | 'originatorOverride';

export const POWER_KEYS: readonly PowerKey[] = ['approve', 'return', 'editWording', 'delete', 'originatorOverride'];

export function powerLabel(key: PowerKey): string {
  switch (key) {
    case 'approve':
      return msg('Approve');
    case 'return':
      return msg('Return to the author');
    case 'editWording':
      return msg('Edit the wording');
    case 'delete':
      return msg('Delete before release');
    case 'originatorOverride':
      return msg('The sender can override a checker');
  }
}

export function powerOn(powers: CheckerPowers | undefined, key: PowerKey): boolean {
  const p = powers ?? DEFAULT_CHECKER_POWERS;
  switch (key) {
    case 'approve':
      return p.approve;
    case 'return':
      return p.return;
    case 'editWording':
      return p.editWording;
    case 'delete':
      return p.delete;
    case 'originatorOverride':
      return p.originatorMayOverride.return && p.originatorMayOverride.edit && p.originatorMayOverride.delete;
  }
}

// ---------------------------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------------------------

/** Whether any problem stops the settings being saved. */
export function blocksSaving(report: Pick<ProcessReport, 'issues'> | null): boolean {
  return !!report && report.issues.some((i) => i.severity === 'error');
}

/**
 * A problem in plain words. `nameOf` gives the name of the side, route or person a problem is about,
 * if it is one of them. A problem this editor does not know falls back to the server's own wording.
 */
export function issueText(issue: ProcessIssue, nameOf: (id: string | undefined) => string | null, sides = true): string {
  const name = nameOf(issue.targetId) ?? msg('this');
  // A project that is shown no sides is told the same without naming one.
  if (!sides) {
    switch (issue.code) {
      case 'empty_lane':
        return msg('Nobody has access to the project’s documents.');
      case 'member_without_side':
        return msg('{name} is on the project but has no access to its documents.', { name });
      case 'unknown_member':
      case 'unknown_group':
      case 'unknown_party':
        return msg('Someone given access is no longer on this project.');
      case 'widens_existing_shared_items':
        return msg('Existing shared items will become visible to the added people.');
      case 'invalid_party_matrix':
        return msg('Who sees whose comments is not set up consistently.');
    }
  }
  switch (issue.code) {
    case 'no_lanes':
      return msg('There must be at least one side.');
    case 'duplicate_lane':
      return msg('Two sides are the same.');
    case 'empty_lane':
      return msg('Nobody is on “{name}”. Put at least one person on every side.', { name });
    case 'duplicate_gate':
      return msg('Two routes go the same way.');
    case 'missing_lane':
      return msg('A route points at a side that is not there.');
    case 'self_gate':
      return msg('A route cannot go from a side back to itself.');
    case 'empty_gate_targets':
      return msg('The route “{name}” has nowhere to go.', { name });
    case 'empty_gate_item_kinds':
      return msg('The route “{name}” carries nothing. Choose what may pass along it.', { name });
    case 'unusable_route':
      return msg('Nobody on the sending side can use the route “{name}”.', { name });
    case 'no_checker_for_gate':
      return msg('The route “{name}” needs a check, but nobody can do it. Add a checker, or turn checking off.', { name });
    case 'stuck_private_draft':
      return msg('Drafts on “{name}” are private and nobody is set to check them, so they could stay stuck.', { name });
    case 'stuck_submitted_item':
      return msg('Items sent for checking on “{name}” would have nobody to check them.', { name });
    case 'stuck_item_no_route':
      return msg('Comments made on “{name}” have no route out, so they could never reach anyone.', { name });
    case 'stuck_returned_item':
      return msg('Items returned to the author on “{name}” could not be sent again.', { name });
    case 'stuck_status':
      return msg('Some statuses cannot be closed from where they are.');
    case 'no_closed_status':
      return msg('There is no status that closes a comment.');
    case 'no_closer':
      return msg('Nobody is set to close comments. Choose who may close them.');
    case 'closer_deadlock':
      return msg('The closing rules rule each other out, so nobody could close a comment.');
    case 'invalid_party_matrix':
      return msg('The firms on “{name}” are not set up consistently.', { name });
    case 'session_widens_members':
      return msg('A session cannot add people who are not in its review.');
    case 'session_widens_routes':
      return msg('A session cannot add routes that its review does not have.');
    case 'session_weakens_check':
      return msg('A session cannot skip a check that its review requires.');
    case 'session_widens_drafts':
      return msg('A session cannot share drafts that its review keeps private.');
    case 'session_widens_party_matrix':
      return msg('A session cannot let firms see more than its review lets them.');
    case 'session_widens_checker_visibility':
    case 'session_widens_checker_powers':
    case 'session_widens_checkers':
      return msg('A session cannot give checkers more than its review does.');
    case 'session_widens_document_set':
      return msg('A session cannot open documents that its review keeps closed.');
    case 'missing_parent_review':
    case 'missing_scope_id':
      return msg('This session’s review could not be found.');
    case 'no_admin':
      return msg('The project needs at least one admin.');
    case 'unknown_member':
      return msg('Someone on a side is not on this project.');
    case 'unknown_group':
      return msg('A group on a side is not on this project.');
    case 'unknown_party':
      return msg('A firm on a side is not on this project.');
    case 'unknown_lane':
      return msg('The closing rules name a side that is not there.');
    case 'member_without_side':
      return msg('{name} is on the project but not on any side, so they see nothing.', { name });
    case 'widens_existing_shared_items':
      return msg('Existing items shared within “{name}” will become visible to the added people or firms.', { name });
    case 'existing_private_drafts_stay_hidden':
      return msg('Existing private drafts stay visible only to their author and checkers; new comments will be seen by everyone as they are made.');
    case 'existing_items_waiting_for_check':
      return msg('Existing items waiting for a check or returned to their author will have no route to check or release them.');
    case 'lane_in_use':
      return msg('You cannot remove “{name}”: there is already work on it.', { name });
    case 'gate_in_use':
      return msg('You cannot remove the route “{name}”: it has already been used to send items.', { name });
    default:
      return issue.message;
  }
}

/** The words for a save the server refused, other than for a problem in the settings. */
export function saveFailureText(code: string, sideNames: readonly string[] = []): string {
  switch (code) {
    case 'stale_settings':
      return msg('Someone else changed the process while you were editing. Your changes are kept below; load theirs to compare.');
    case 'lane_in_use':
      return sideNames.length > 0
        ? msg('You cannot remove {sides}: there is already work on it.', { sides: sideNames.join(', ') })
        : msg('You cannot remove a side that already has work on it.');
    case 'gate_in_use':
      return msg('You cannot remove a route that has already been used to send items.');
    case 'session_not_open':
      return msg('This session is no longer open, so its process cannot be changed.');
    case 'forbidden':
      return msg('Only project admins can change the review process.');
    case 'not_found':
      return msg('Project not found or you no longer have access.');
    case 'invalid_process':
      return msg('The process has problems that must be fixed before it can be saved.');
    default:
      return msg('Request failed ({code}).', { code });
  }
}

// ---------------------------------------------------------------------------------------------
// Reading the settings
// ---------------------------------------------------------------------------------------------

export function sideName(settings: ProcessSettings, laneId: string): string {
  return settings.lanes.find((l) => l.id === laneId)?.name ?? msg('Unknown side');
}

export type SideMembershipSource = 'none' | 'user' | 'party' | 'group';

/**
 * The side a person is on and how they are on it. Firm or group membership is inherited and
 * cannot be changed by moving the individual user reference alone.
 */
export function personSideMembership(
  settings: ProcessSettings,
  person: ProcessPerson,
): { side: Side | undefined; source: SideMembershipSource } {
  if (person.partyId !== null) {
    const byParty = settings.lanes.find((lane) => lane.members.some((m) => m.kind === 'party' && m.id === person.partyId));
    if (byParty) return { side: byParty, source: 'party' };
  }
  if (person.groupIds.length > 0) {
    const byGroup = settings.lanes.find((lane) => lane.members.some((m) => m.kind === 'group' && person.groupIds.includes(m.id)));
    if (byGroup) return { side: byGroup, source: 'group' };
  }
  const byUser = settings.lanes.find((lane) => lane.members.some((m) => m.kind === 'user' && m.id === person.userId));
  if (byUser) return { side: byUser, source: 'user' };
  return { side: undefined, source: 'none' };
}

/** The first side a person is on, whether named themselves or through their firm or a group. */
export function sideOfPerson(settings: ProcessSettings, person: ProcessPerson): Side | undefined {
  return settings.lanes.find((lane) =>
    lane.members.some(
      (m) =>
        (m.kind === 'user' && m.id === person.userId) ||
        (m.kind === 'party' && m.id === person.partyId) ||
        (m.kind === 'group' && person.groupIds.includes(m.id)),
    ),
  );
}

export function sidePartyVisibilityMode(side: Side): 'open' | 'separated' | 'custom' {
  return side.partyVisibility?.mode ?? 'open';
}

/**
 * True when everyone on the project sees every comment, reply and status as soon as it is made:
 * one side, no routes, shared drafts, open firm visibility, and (when people are given) every
 * active member on that side.
 */
export function isOpenProcess(settings: ProcessSettings, activePeople?: readonly ProcessPerson[]): boolean {
  if (settings.lanes.length !== 1 || settings.gates.length !== 0) return false;
  const lane = settings.lanes[0]!;
  if (settings.defaultDraftVisibility !== 'lane') return false;
  if ((lane.defaultDraftVisibility ?? 'lane') !== 'lane') return false;
  if (sidePartyVisibilityMode(lane) !== 'open') return false;
  if (activePeople) {
    for (const person of activePeople) {
      if (person.state !== 'active') continue;
      if (!sideOfPerson(settings, person)) return false;
    }
  }
  return true;
}

/** Which preset a draft of the settings matches, or `'custom'` if it does not match any of the three. */
export function detectPreset(settings: ProcessSettings, activePeople?: readonly ProcessPerson[]): ProcessPresetId | 'custom' {
  if (settings.lanes.length === 1 && settings.gates.length === 0) {
    return isOpenProcess(settings, activePeople) ? 'one_side' : 'custom';
  }
  if (settings.lanes.length === 2 && settings.gates.length === 2) {
    const [a, b] = settings.lanes;
    const ab = settings.gates.some((g) => g.fromLaneId === a!.id && g.toLaneIds.length === 1 && g.toLaneIds[0] === b!.id);
    const ba = settings.gates.some((g) => g.fromLaneId === b!.id && g.toLaneIds.length === 1 && g.toLaneIds[0] === a!.id);
    if (ab && ba) return 'two_sides';
  }
  if (settings.lanes.length === 3 && settings.gates.length === 4) {
    const hub = settings.lanes.find((l) => settings.gates.filter((g) => g.fromLaneId === l.id).length === 2);
    if (hub) {
      const spokes = settings.lanes.filter((l) => l.id !== hub.id);
      const out = spokes.every((s) => settings.gates.some((g) => g.fromLaneId === hub.id && g.toLaneIds.length === 1 && g.toLaneIds[0] === s.id));
      const back = spokes.every((s) => settings.gates.some((g) => g.fromLaneId === s.id && g.toLaneIds.length === 1 && g.toLaneIds[0] === hub.id));
      if (out && back) return 'three_sides';
    }
  }
  return 'custom';
}

/**
 * Whether the Register should show checking/releasing controls (the checking bar, Checking column,
 * selection checkboxes and Submit/Approve/Return/Release buttons). Hidden when the project uses
 * "Everyone sees everything" (`one_side`).
 */
export function showsRegisterWorkflow(
  workflow: { preset?: ProcessPresetId | 'custom'; lanes: readonly unknown[]; gates: readonly unknown[] } | null | undefined,
): boolean {
  if (!workflow) return false;
  if (workflow.preset !== undefined) return workflow.preset !== 'one_side';
  return !(workflow.lanes.length === 1 && workflow.gates.length === 0);
}

/** Relative URL inside the app's base path to the plain-English guide on how comments move from raised to closed. */
export const COMMENT_LIFECYCLE_HELP_ANCHOR = 'how-a-comment-moves-from-raised-to-closed';
export const COMMENT_LIFECYCLE_HELP_HASH = `help/index.html#review-projects/${COMMENT_LIFECYCLE_HELP_ANCHOR}`;

/** Whether the project's closing rules allow every reviewer (and admin) to close issues. */
export function allowsEveryReviewerToClose(settings: ProcessSettings): boolean {
  const closers = settings.closing.allowedClosers;
  if (closers.some((r) => r.kind === 'role' && r.role === 'reviewer')) return true;
  if (settings.lanes.length === 1 && closers.some((r) => r.kind === 'lane' && r.id === settings.lanes[0]!.id)) return true;
  return false;
}

/** Updates closing rules so every project admin and reviewer can close issues (viewers still cannot). */
export function allowEveryReviewerToClose(settings: ProcessSettings): ProcessSettings {
  let next = setCloser(settings, { kind: 'role', role: 'project_admin' }, true);
  next = setCloser(next, { kind: 'role', role: 'reviewer' }, true);
  return next;
}

/** Sets whether reviewers may change, move and delete other people's markups, comments and replies (single-side only). */
export function setReviewersMayEditAny(settings: ProcessSettings, allow: boolean): ProcessSettings {
  return { ...settings, reviewersMayEditAny: settings.lanes.length === 1 && allow, onlyAuthorMayEdit: false };
}

/** Sets that nobody but the author may change or delete a comment, admins included (single-side only). */
export function setOnlyAuthorMayEdit(settings: ProcessSettings): ProcessSettings {
  return { ...settings, reviewersMayEditAny: false, onlyAuthorMayEdit: settings.lanes.length === 1 };
}

/** Whether an open single-side project allows every reviewer both to close issues and to edit others' comments. */
export function isFullyOpenRules(settings: ProcessSettings): boolean {
  return allowsEveryReviewerToClose(settings) && settings.reviewersMayEditAny === true;
}

/** One-click helper for older single-side projects: opens up both closing and editing others' comments for reviewers. */
export function openUpProjectRules(settings: ProcessSettings): ProcessSettings {
  return setReviewersMayEditAny(allowEveryReviewerToClose(settings), true);
}

/** Toggles the plain "Any admin or reviewer" closer choice on an open single-side project while keeping stored non-role rules intact. */
export function setAdminOrReviewerCloser(settings: ProcessSettings, allowReviewers: boolean): ProcessSettings {
  let next = setCloser(settings, { kind: 'role', role: 'project_admin' }, true);
  next = setCloser(next, { kind: 'role', role: 'reviewer' }, allowReviewers);
  return next;
}

export function draftVisibilityOf(settings: ProcessSettings, side: Side): DraftVisibility {
  return side.defaultDraftVisibility ?? settings.defaultDraftVisibility;
}

/** A route in one line: "Client → Firm". */
export function routeTitle(settings: ProcessSettings, route: Route): string {
  const to = route.toLaneIds.map((id) => sideName(settings, id)).join(', ');
  return msg('{from} to {to}', { from: sideName(settings, route.fromLaneId), to });
}

export function closerRuleLabel(rule: CloserRule, settings: ProcessSettings): string {
  switch (rule.kind) {
    case 'author':
      return msg('The author of the comment');
    case 'assignee':
      return msg('Whoever the comment is assigned to');
    case 'designer':
      return msg('The designer');
    case 'role':
      return rule.role === 'project_admin'
        ? msg('A project admin')
        : rule.role === 'reviewer'
          ? msg('Any reviewer')
          : msg('Someone with the role {role}', { role: rule.role });
    case 'lane':
      return msg('Anyone on {side}', { side: sideName(settings, rule.id) });
    case 'user':
      return msg('A named person');
    case 'group':
      return msg('A named group');
    case 'party':
      return msg('A named firm');
  }
}

const sameRule = (a: CloserRule, b: CloserRule): boolean =>
  a.kind === b.kind && ('id' in a ? 'id' in b && a.id === b.id : true) && ('role' in a ? 'role' in b && a.role === b.role : true);

export function hasCloser(settings: ProcessSettings, rule: CloserRule): boolean {
  return settings.closing.allowedClosers.some((r) => sameRule(r, rule));
}

/** Whether two sets of settings say the same, whatever the order their keys were written in. */
export function sameSettings(a: ProcessSettings, b: ProcessSettings): boolean {
  return stable(a) === stable(b);
}

function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : v,
  );
}

// ---------------------------------------------------------------------------------------------
// Editing a draft of the settings
// ---------------------------------------------------------------------------------------------

const withLane = (settings: ProcessSettings, laneId: string, change: (side: Side) => Side): ProcessSettings => ({
  ...settings,
  lanes: settings.lanes.map((l) => (l.id === laneId ? change(l) : l)),
});

const withGate = (settings: ProcessSettings, gateId: string, change: (route: Route) => Route): ProcessSettings => ({
  ...settings,
  gates: settings.gates.map((g) => (g.id === gateId ? change(g) : g)),
});

export function renameSide(settings: ProcessSettings, laneId: string, name: string): ProcessSettings {
  return withLane(settings, laneId, (l) => ({ ...l, name }));
}

/** A new, empty side. The server gives it its real id when the settings are saved. */
export function addSide(settings: ProcessSettings, id: string, name: string): ProcessSettings {
  if (settings.lanes.length >= MAX_SIDES) return settings;
  return { ...settings, lanes: [...settings.lanes, { id, name, members: [] }] };
}

/** Removes a side with the routes that start or end at it and the closing rules that name it. */
export function removeSide(settings: ProcessSettings, laneId: string): ProcessSettings {
  if (settings.lanes.length <= 1) return settings;
  const gates = settings.gates
    .filter((g) => g.fromLaneId !== laneId)
    .map((g) => ({ ...g, toLaneIds: g.toLaneIds.filter((t) => t !== laneId) }))
    .filter((g) => g.toLaneIds.length > 0);
  return {
    ...settings,
    lanes: settings.lanes.filter((l) => l.id !== laneId),
    gates,
    closing: { ...settings.closing, allowedClosers: settings.closing.allowedClosers.filter((r) => !(r.kind === 'lane' && r.id === laneId)) },
  };
}

export function setSideDraftVisibility(settings: ProcessSettings, laneId: string, visibility: DraftVisibility): ProcessSettings {
  return withLane(settings, laneId, (l) => ({ ...l, defaultDraftVisibility: visibility }));
}

/** Open or separated; separated needs the firm that sees everything on the side. Custom is preserved as-is. */
export function setSidePartyVisibility(
  settings: ProcessSettings,
  laneId: string,
  mode: 'open' | 'separated' | 'custom',
  leadPartyId: string | null,
): ProcessSettings {
  if (mode === 'custom') return settings;
  return withLane(settings, laneId, (l) => {
    const { partyVisibility: _old, ...rest } = l;
    return mode === 'open' ? rest : { ...rest, partyVisibility: { mode: 'separated', leadPartyId } };
  });
}

/** Puts a person on one side, and takes them off every other side they were named on. `null` takes them off all. */
export function movePerson(settings: ProcessSettings, userId: string, laneId: string | null): ProcessSettings {
  return {
    ...settings,
    lanes: settings.lanes.map((l) => {
      const without = l.members.filter((m) => !(m.kind === 'user' && m.id === userId));
      return l.id === laneId ? { ...l, members: [...without, { kind: 'user', id: userId }] } : { ...l, members: without };
    }),
  };
}

/** A new route from one side to another, for comments and responses. */
export function addRoute(settings: ProcessSettings, id: string, fromLaneId: string, toLaneId: string): ProcessSettings {
  if (fromLaneId === toLaneId) return settings;
  if (settings.gates.some((g) => g.fromLaneId === fromLaneId && g.toLaneIds.length === 1 && g.toLaneIds[0] === toLaneId)) return settings;
  const name = msg('{from} to {to}', { from: sideName(settings, fromLaneId), to: sideName(settings, toLaneId) });
  return { ...settings, gates: [...settings.gates, { id, name, fromLaneId, toLaneIds: [toLaneId], itemKinds: ['comment', 'response'], requiresCheck: false }] };
}

export function removeRoute(settings: ProcessSettings, gateId: string): ProcessSettings {
  return { ...settings, gates: settings.gates.filter((g) => g.id !== gateId) };
}

export function setRouteKind(settings: ProcessSettings, gateId: string, kind: RouteItemKind, on: boolean): ProcessSettings {
  return withGate(settings, gateId, (g) => {
    const rest = g.itemKinds.filter((k) => k !== kind);
    const kinds = on ? ITEM_KINDS.filter((k) => k === kind || rest.includes(k)) : rest;
    return { ...g, itemKinds: kinds };
  });
}

export function setRouteRequiresCheck(settings: ProcessSettings, gateId: string, requiresCheck: boolean): ProcessSettings {
  return withGate(settings, gateId, (g) => ({ ...g, requiresCheck }));
}

export function setRouteChecker(settings: ProcessSettings, gateId: string, userId: string, on: boolean): ProcessSettings {
  return withGate(settings, gateId, (g) => {
    const rest = (g.checkers ?? []).filter((c) => !(c.kind === 'user' && c.id === userId));
    const checkers = on ? [...rest, { kind: 'user' as const, id: userId }] : rest;
    const { checkers: _old, ...without } = g;
    return checkers.length > 0 ? { ...without, checkers } : without;
  });
}

export function setCheckerPower(settings: ProcessSettings, gateId: string, key: PowerKey, on: boolean): ProcessSettings {
  return withGate(settings, gateId, (g) => {
    const p = g.checkerPowers ?? DEFAULT_CHECKER_POWERS;
    switch (key) {
      case 'approve':
        return { ...g, checkerPowers: { ...p, approve: on } };
      case 'return':
        return { ...g, checkerPowers: { ...p, return: on } };
      case 'editWording':
        return { ...g, checkerPowers: { ...p, editWording: on } };
      case 'delete':
        return { ...g, checkerPowers: { ...p, delete: on } };
      case 'originatorOverride':
        return { ...g, checkerPowers: { ...p, originatorMayOverride: { return: on, edit: on, delete: on } } };
    }
  });
}

export function setCloser(settings: ProcessSettings, rule: CloserRule, on: boolean): ProcessSettings {
  const rest = settings.closing.allowedClosers.filter((r) => !sameRule(r, rule));
  return { ...settings, closing: { ...settings.closing, allowedClosers: on ? [...rest, rule] : rest } };
}

export function setCloserNotResponder(settings: ProcessSettings, on: boolean): ProcessSettings {
  const { closerNotResponder: _old, ...rest } = settings.closing;
  return { ...settings, closing: on ? { ...rest, closerNotResponder: true } : rest };
}

export function setDefaultDraftVisibility(settings: ProcessSettings, visibility: DraftVisibility): ProcessSettings {
  return { ...settings, defaultDraftVisibility: visibility };
}

export function setFlag(settings: ProcessSettings, key: 'tickClosesIssue' | 'allowAmendmentWhileOpen', on: boolean): ProcessSettings {
  return { ...settings, [key]: on };
}

/** The names of the sides among `laneIds`, for a message about them. */
export function sideNames(settings: ProcessSettings, laneIds: readonly string[]): string[] {
  return laneIds.map((id) => sideName(settings, id));
}
