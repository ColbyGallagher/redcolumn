import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProcessPerson, ProcessSettings } from './processApi.ts';
import {
  addRoute,
  addSide,
  allowEveryReviewerToClose,
  allowsEveryReviewerToClose,
  blocksSaving,
  DEFAULT_CHECKER_POWERS,
  detectPreset,
  hasCloser,
  isFullyOpenRules,
  isOpenProcess,
  issueText,
  movePerson,
  openUpProjectRules,
  personSideMembership,
  powerOn,
  presetLabel,
  presetSummary,
  removeRoute,
  removeSide,
  renameSide,
  routeTitle,
  sameSettings,
  saveFailureText,
  setCheckerPower,
  setCloser,
  setCloserNotResponder,
  setOnlyAuthorMayEdit,
  setReviewersMayEditAny,
  setRouteChecker,
  setRouteKind,
  setRouteRequiresCheck,
  setSideDraftVisibility,
  setSidePartyVisibility,
  showsRegisterWorkflow,
  sideOfPerson,
  sidePartyVisibilityMode,
} from './processSettings.ts';

const person = (userId: string, extra: Partial<ProcessPerson> = {}): ProcessPerson => ({
  userId,
  name: userId,
  email: `${userId}@example.test`,
  role: 'reviewer',
  state: 'active',
  partyId: null,
  groupIds: [],
  ...extra,
});

/** Two sides, a route each way, and closing by the client side. */
function twoSides(): ProcessSettings {
  return {
    defaultDraftVisibility: 'private',
    tickClosesIssue: false,
    allowAmendmentWhileOpen: true,
    lanes: [
      { id: 'client', name: 'Client', members: [{ kind: 'user', id: 'rey' }] },
      { id: 'firm', name: 'Firm', members: [{ kind: 'user', id: 'ada' }, { kind: 'party', id: 'p-lead' }] },
    ],
    gates: [
      { id: 'g1', name: 'Client to Firm', fromLaneId: 'client', toLaneIds: ['firm'], itemKinds: ['comment', 'status'], requiresCheck: false },
      { id: 'g2', name: 'Firm to Client', fromLaneId: 'firm', toLaneIds: ['client'], itemKinds: ['response', 'status'], requiresCheck: false },
    ],
    closing: { allowedClosers: [{ kind: 'lane', id: 'client' }, { kind: 'role', role: 'project_admin' }] },
  };
}

describe('the words for the presets', () => {
  it('names the three presets for people, not for the policy engine', () => {
    assert.equal(presetLabel('one_side'), 'Everyone sees everything');
    assert.equal(presetLabel('two_sides'), 'Firm and client (2 sides)');
    assert.equal(presetLabel('three_sides'), 'Certified review (3 sides)');
    assert.equal(presetLabel('custom'), 'Custom');
    assert.match(presetSummary('one_side'), /no checking or releasing/);
  });

  it('detects Everyone sees everything strictly and hides Register workflow controls only for it', () => {
    const ada = person('ada', { role: 'project_admin' });
    const rey = person('rey', { role: 'reviewer' });
    const open: ProcessSettings = {
      defaultDraftVisibility: 'lane',
      tickClosesIssue: false,
      allowAmendmentWhileOpen: true,
      lanes: [{ id: 'team', name: 'Team', members: [{ kind: 'user', id: 'ada' }, { kind: 'user', id: 'rey' }] }],
      gates: [],
      closing: { allowedClosers: [{ kind: 'role', role: 'project_admin' }] },
    };
    assert.equal(isOpenProcess(open, [ada, rey]), true);
    assert.equal(detectPreset(open, [ada, rey]), 'one_side');
    assert.equal(detectPreset(twoSides(), [ada, rey]), 'two_sides');

    // Separated firms, private drafts, or a missing active member must show as Custom.
    assert.equal(
      detectPreset({ ...open, lanes: [{ ...open.lanes[0]!, partyVisibility: { mode: 'separated', leadPartyId: 'p-1' } }] }, [ada, rey]),
      'custom',
    );
    assert.equal(detectPreset({ ...open, defaultDraftVisibility: 'private' }, [ada, rey]), 'custom');
    assert.equal(
      detectPreset({ ...open, lanes: [{ ...open.lanes[0]!, members: [{ kind: 'user', id: 'ada' }] }] }, [ada, rey]),
      'custom',
    );

    assert.equal(showsRegisterWorkflow({ preset: 'one_side', lanes: [{}], gates: [] }), false);
    assert.equal(showsRegisterWorkflow({ preset: 'custom', lanes: [{}], gates: [] }), true);
    assert.equal(showsRegisterWorkflow({ preset: 'two_sides', lanes: [{}, {}], gates: [{}, {}] }), true);
    assert.equal(showsRegisterWorkflow({ lanes: [{}], gates: [] }), false);
    assert.equal(showsRegisterWorkflow(null), false);

    // One-click open-up helper opens both closing and editing others' comments and keeps preset === 'one_side'.
    assert.equal(allowsEveryReviewerToClose(open), false);
    assert.equal(isFullyOpenRules(open), false);
    const widened = openUpProjectRules(open);
    assert.equal(allowsEveryReviewerToClose(widened), true);
    assert.equal(widened.reviewersMayEditAny, true);
    assert.equal(isFullyOpenRules(widened), true);
    assert.equal(detectPreset(widened, [ada, rey]), 'one_side');
    assert.equal(detectPreset(setReviewersMayEditAny(widened, false), [ada, rey]), 'one_side');

    // "Only the author" excludes letting reviewers edit, and either other answer takes it back.
    const strict = setOnlyAuthorMayEdit(widened);
    assert.deepEqual([strict.onlyAuthorMayEdit, strict.reviewersMayEditAny], [true, false]);
    assert.equal(isFullyOpenRules(strict), false);
    assert.equal(setReviewersMayEditAny(strict, false).onlyAuthorMayEdit, false);
    assert.equal(setReviewersMayEditAny(strict, true).onlyAuthorMayEdit, false);
  });
});

describe('problems', () => {
  const nameOf = (id: string | undefined) => (id === 'firm' ? 'Firm' : id === 'g1' ? 'Client to Firm' : null);

  it('blocks saving on an error and not on a warning', () => {
    assert.equal(blocksSaving(null), false);
    assert.equal(blocksSaving({ issues: [{ severity: 'warning', code: 'member_without_side', message: 'x' }] }), false);
    assert.equal(
      blocksSaving({ issues: [{ severity: 'warning', code: 'member_without_side', message: 'x' }, { severity: 'error', code: 'empty_lane', message: 'x' }] }),
      true,
    );
  });

  it('says what is wrong with the side or route it is about', () => {
    assert.equal(issueText({ severity: 'error', code: 'empty_lane', message: 'x', targetId: 'firm' }, nameOf), 'Nobody is on “Firm”. Put at least one person on every side.');
    assert.equal(
      issueText({ severity: 'error', code: 'no_checker_for_gate', message: 'x', targetId: 'g1' }, nameOf),
      'The route “Client to Firm” needs a check, but nobody can do it. Add a checker, or turn checking off.',
    );
  });

  it('falls back to the server’s own words for a problem it does not know', () => {
    assert.equal(issueText({ severity: 'error', code: 'something_new', message: 'A new kind of problem.' }, nameOf), 'A new kind of problem.');
  });

  it('explains a save the server refused, naming the sides that have work on them', () => {
    assert.equal(saveFailureText('lane_in_use', ['Firm', 'Certifier']), 'You cannot remove Firm, Certifier: there is already work on it.');
    assert.equal(saveFailureText('lane_in_use'), 'You cannot remove a side that already has work on it.');
    assert.match(saveFailureText('gate_in_use'), /route/);
    assert.match(saveFailureText('session_not_open'), /no longer open/);
    assert.match(saveFailureText('stale_settings'), /Someone else changed the process/);
    assert.equal(saveFailureText('http_500'), 'Request failed (http_500).');
    assert.match(
      issueText({ severity: 'warning', code: 'widens_existing_shared_items', message: 'x', targetId: 'firm' }, nameOf),
      /Existing items shared within “Firm”/,
    );
  });
});

describe('sides and people', () => {
  it('finds the side a person is on, by name or through their firm', () => {
    const s = twoSides();
    assert.equal(sideOfPerson(s, person('rey'))?.id, 'client');
    assert.equal(sideOfPerson(s, person('lee', { partyId: 'p-lead' }))?.id, 'firm');
    assert.equal(sideOfPerson(s, person('nobody')), undefined);
  });

  it('moves a person to one side only', () => {
    const moved = movePerson(movePerson(twoSides(), 'rey', 'firm'), 'rey', 'firm');
    assert.deepEqual(moved.lanes[0]!.members, []);
    assert.deepEqual(moved.lanes[1]!.members.filter((m) => m.id === 'rey'), [{ kind: 'user', id: 'rey' }]);
    const off = movePerson(twoSides(), 'rey', null);
    assert.deepEqual(off.lanes[0]!.members, []);
  });

  it('adds a side up to the limit, and renames one', () => {
    const added = addSide(twoSides(), 'new-1', 'Certifier');
    assert.deepEqual(added.lanes.map((l) => l.name), ['Client', 'Firm', 'Certifier']);
    assert.equal(renameSide(added, 'new-1', 'Independent checker').lanes[2]!.name, 'Independent checker');
    let many = twoSides();
    for (let i = 0; i < 20; i += 1) many = addSide(many, `n${i}`, `Side ${i}`);
    assert.equal(many.lanes.length, 12);
  });

  it('removes a side with its routes and the closing rules that name it, and never the last side', () => {
    const removed = removeSide(twoSides(), 'client');
    assert.deepEqual(removed.lanes.map((l) => l.id), ['firm']);
    assert.deepEqual(removed.gates, []);
    assert.deepEqual(removed.closing.allowedClosers, [{ kind: 'role', role: 'project_admin' }]);
    assert.equal(removeSide(removed, 'firm').lanes.length, 1);
  });

  it('keeps a route that still has somewhere to go when one of its sides is removed', () => {
    const s = addSide(twoSides(), 'cert', 'Certifier');
    const fan: ProcessSettings = { ...s, gates: [{ id: 'g3', name: 'Firm out', fromLaneId: 'firm', toLaneIds: ['client', 'cert'], itemKinds: ['comment'], requiresCheck: false }] };
    assert.deepEqual(removeSide(fan, 'cert').gates.map((g) => g.toLaneIds), [['client']]);
  });

  it('sets how drafts are seen on one side without touching the others', () => {
    const s = setSideDraftVisibility(twoSides(), 'client', 'lane');
    assert.equal(s.lanes[0]!.defaultDraftVisibility, 'lane');
    assert.equal(s.lanes[1]!.defaultDraftVisibility, undefined);
  });

  it('separates the firms on a side, and opens them again', () => {
    const sep = setSidePartyVisibility(twoSides(), 'firm', 'separated', 'p-lead');
    assert.deepEqual(sep.lanes[1]!.partyVisibility, { mode: 'separated', leadPartyId: 'p-lead' });
    assert.equal(sidePartyVisibilityMode(sep.lanes[1]!), 'separated');
    assert.equal('partyVisibility' in setSidePartyVisibility(sep, 'firm', 'open', null).lanes[1]!, false);
    assert.equal(sidePartyVisibilityMode(twoSides().lanes[1]!), 'open');
  });

  it('detects when a person inherits their side from a firm or group', () => {
    const base = twoSides();
    const withGroup: ProcessSettings = {
      ...base,
      lanes: base.lanes.map((l) => (l.id === 'client' ? { ...l, members: [...l.members, { kind: 'group', id: 'g-reviewers' }] } : l)),
    };
    const direct = personSideMembership(withGroup, person('rey'));
    assert.equal(direct.side?.id, 'client');
    assert.equal(direct.source, 'user');

    const viaParty = personSideMembership(withGroup, person('lee', { partyId: 'p-lead' }));
    assert.equal(viaParty.side?.id, 'firm');
    assert.equal(viaParty.source, 'party');

    const viaGroup = personSideMembership(withGroup, person('sam', { groupIds: ['g-reviewers'] }));
    assert.equal(viaGroup.side?.id, 'client');
    assert.equal(viaGroup.source, 'group');

    const none = personSideMembership(withGroup, person('nobody'));
    assert.equal(none.side, undefined);
    assert.equal(none.source, 'none');
  });

  it('preserves custom firm visibility unless explicitly replaced with open or separated', () => {
    const customPv = { mode: 'custom' as const, pairs: [{ viewerPartyId: 'p-lead', ownerPartyId: 'p-sub' }] };
    const s: ProcessSettings = {
      ...twoSides(),
      lanes: twoSides().lanes.map((l) => (l.id === 'firm' ? { ...l, partyVisibility: customPv } : l)),
    };
    assert.equal(sidePartyVisibilityMode(s.lanes[1]!), 'custom');
    const kept = setSidePartyVisibility(s, 'firm', 'custom', null);
    assert.deepEqual(kept.lanes[1]!.partyVisibility, customPv);
    const opened = setSidePartyVisibility(s, 'firm', 'open', null);
    assert.equal(sidePartyVisibilityMode(opened.lanes[1]!), 'open');
  });
});

describe('routes', () => {
  it('adds a route for comments and responses, once per way', () => {
    const s = addSide(twoSides(), 'cert', 'Certifier');
    const added = addRoute(s, 'g9', 'cert', 'client');
    const route = added.gates.find((g) => g.id === 'g9')!;
    assert.deepEqual([route.fromLaneId, route.toLaneIds, route.itemKinds, route.requiresCheck], ['cert', ['client'], ['comment', 'response'], false]);
    assert.equal(routeTitle(added, route), 'Certifier to Client');
    assert.equal(addRoute(added, 'g10', 'cert', 'client').gates.length, added.gates.length);
    assert.equal(addRoute(added, 'g11', 'client', 'client').gates.length, added.gates.length);
  });

  it('removes a route', () => {
    assert.deepEqual(removeRoute(twoSides(), 'g1').gates.map((g) => g.id), ['g2']);
  });

  it('turns what a route carries on and off, keeping the usual order', () => {
    const withResponses = setRouteKind(twoSides(), 'g1', 'response', true);
    assert.deepEqual(withResponses.gates[0]!.itemKinds, ['comment', 'response', 'status']);
    assert.deepEqual(setRouteKind(withResponses, 'g1', 'comment', false).gates[0]!.itemKinds, ['response', 'status']);
  });

  it('requires a check on a route', () => {
    assert.equal(setRouteRequiresCheck(twoSides(), 'g1', true).gates[0]!.requiresCheck, true);
    assert.equal(twoSides().gates[0]!.requiresCheck, false);
  });

  it('names a checker for a route and takes them off again', () => {
    const named = setRouteChecker(setRouteChecker(twoSides(), 'g1', 'cal', true), 'g1', 'cal', true);
    assert.deepEqual(named.gates[0]!.checkers, [{ kind: 'user', id: 'cal' }]);
    assert.equal('checkers' in setRouteChecker(named, 'g1', 'cal', false).gates[0]!, false);
  });

  it('sets what a checker may do, starting from the usual powers', () => {
    const s = twoSides();
    assert.equal(powerOn(s.gates[0]!.checkerPowers, 'approve'), true);
    assert.equal(powerOn(s.gates[0]!.checkerPowers, 'editWording'), false);
    const edited = setCheckerPower(s, 'g1', 'editWording', true);
    assert.equal(powerOn(edited.gates[0]!.checkerPowers, 'editWording'), true);
    assert.equal(powerOn(edited.gates[0]!.checkerPowers, 'approve'), DEFAULT_CHECKER_POWERS.approve);
    assert.equal(s.gates[0]!.checkerPowers, undefined);
  });

  it('lets the sender override a checker only when all three overrides are on', () => {
    const on = setCheckerPower(twoSides(), 'g1', 'originatorOverride', true);
    assert.deepEqual(on.gates[0]!.checkerPowers!.originatorMayOverride, { return: true, edit: true, delete: true });
    assert.equal(powerOn(on.gates[0]!.checkerPowers, 'originatorOverride'), true);
    const partly: ProcessSettings = {
      ...on,
      gates: on.gates.map((g) => (g.id === 'g1' ? { ...g, checkerPowers: { ...g.checkerPowers!, originatorMayOverride: { return: true, edit: false, delete: true } } } : g)),
    };
    assert.equal(powerOn(partly.gates[0]!.checkerPowers, 'originatorOverride'), false);
  });
});

describe('closing', () => {
  it('adds a closing rule once and removes it', () => {
    const s = setCloser(setCloser(twoSides(), { kind: 'author' }, true), { kind: 'author' }, true);
    assert.equal(s.closing.allowedClosers.filter((r) => r.kind === 'author').length, 1);
    assert.equal(hasCloser(s, { kind: 'author' }), true);
    assert.equal(hasCloser(setCloser(s, { kind: 'author' }, false), { kind: 'author' }), false);
  });

  it('tells one side’s rule from another’s', () => {
    const s = setCloser(twoSides(), { kind: 'lane', id: 'firm' }, true);
    assert.equal(hasCloser(s, { kind: 'lane', id: 'firm' }), true);
    assert.equal(hasCloser(s, { kind: 'lane', id: 'client' }), true);
    assert.equal(hasCloser(setCloser(s, { kind: 'lane', id: 'firm' }, false), { kind: 'lane', id: 'client' }), true);
    assert.equal(hasCloser(setCloser(s, { kind: 'lane', id: 'firm' }, false), { kind: 'lane', id: 'firm' }), false);
  });

  it('forbids someone who replied from closing, and leaves no trace when it is off', () => {
    const on = setCloserNotResponder(twoSides(), true);
    assert.equal(on.closing.closerNotResponder, true);
    assert.equal('closerNotResponder' in setCloserNotResponder(on, false).closing, false);
  });
});

describe('comparing settings', () => {
  it('treats settings as the same whatever order their keys came in', () => {
    const a = twoSides();
    const b = JSON.parse(JSON.stringify(a), (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)) as ProcessSettings;
    assert.equal(sameSettings(a, b), true);
    assert.equal(sameSettings(a, renameSide(a, 'client', 'Owner')), false);
  });
});

it('warnings name no side or firm to a project that is shown no sides', () => {
  const words = (code: string) => issueText({ code, targetId: 'lane-1', message: '' } as Parameters<typeof issueText>[0], () => 'Team', false);
  for (const code of ['widens_existing_shared_items', 'invalid_party_matrix']) assert.doesNotMatch(words(code), /Team|firm|side/i, code);
});
