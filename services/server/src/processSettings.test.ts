import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_STATUSES, type GateConfig, type LaneConfig, type ProcessConfig } from '@nb/policy';
import {
  assignIds,
  buildPreset,
  buildViewAsPreview,
  derivedSettings,
  detectPreset,
  isOpenProcess,
  parseProcessSettings,
  processAuditDiff,
  processConfigFor,
  redactSettingsFor,
  settingsVersion,
  validateProcessSettings,
  widenedLanes,
  type ProcessDirectory,
  type ProcessIssue,
  type ProcessPerson,
  type ProcessSettings,
  type ScopeIdentity,
} from './processSettings.ts';

// Everything here is fictional.
const person = (userId: string, name: string, role: ProcessPerson['role'], extra: Partial<ProcessPerson> = {}): ProcessPerson => ({
  userId,
  name,
  email: `${userId}@example.test`,
  role,
  state: 'active',
  partyId: null,
  groupIds: [],
  ...extra,
});

const ADA = person('u-ada', 'Ada Admin', 'project_admin');
const REY = person('u-rey', 'Rey Reviewer', 'reviewer');
const CAL = person('u-cal', 'Cal Checker', 'reviewer');
const VIC = person('u-vic', 'Vic Viewer', 'viewer');

const directory = (people: ProcessPerson[] = [ADA, REY, CAL, VIC]): ProcessDirectory => ({
  people,
  parties: [
    { id: 'p-lead', name: 'Lead Firm', contractRole: 'lead' },
    { id: 'p-sub', name: 'Sub Firm', contractRole: 'sub' },
  ],
  groups: [],
  statuses: DEFAULT_STATUSES,
});

const identity: ScopeIdentity = { id: 'scope-1', kind: 'review', parentReviewId: null, documentSetId: null, sessionState: null };

/** One counter for the whole file, so ids made for different settings never collide. */
const nextId = (() => {
  let n = 0;
  return () => `n${(n += 1)}`;
})();
const counter = () => nextId;

const user = (id: string) => ({ kind: 'user', id }) as const;

/** The state a project starts in: one side that holds everyone. */
function oneSide(dir: ProcessDirectory = directory()): ProcessSettings {
  const empty: ProcessSettings = {
    defaultDraftVisibility: 'lane',
    tickClosesIssue: false,
    allowAmendmentWhileOpen: true,
    lanes: [{ id: 'lane-team', name: 'Team', members: [user(ADA.userId)] }],
    gates: [],
    closing: { allowedClosers: [{ kind: 'role', role: 'project_admin' }] },
  };
  return buildPreset('one_side', empty, dir, counter());
}

/** Two sides, with the people split between them: firm = Ada + Cal, client = Rey + Vic. */
function twoSides(dir: ProcessDirectory = directory()): ProcessSettings {
  const base = buildPreset('two_sides', oneSide(dir), dir, counter());
  return {
    ...base,
    lanes: base.lanes.map((lane) =>
      lane.name === 'Firm' ? { ...lane, members: [user(ADA.userId), user(CAL.userId)] } : { ...lane, members: [user(REY.userId), user(VIC.userId)] },
    ),
  };
}

const check = (settings: ProcessSettings, dir: ProcessDirectory = directory(), extra: { identity?: ScopeIdentity; parentReview?: ProcessConfig } = {}) =>
  validateProcessSettings({ projectId: 'proj-1', directory: dir, identity: extra.identity ?? identity, settings, ...(extra.parentReview ? { parentReview: extra.parentReview } : {}) });

const codes = (issues: readonly ProcessIssue[], severity: ProcessIssue['severity'] = 'error'): string[] =>
  issues.filter((i) => i.severity === severity).map((i) => i.code);

const laneNamed = (s: ProcessSettings, name: string): LaneConfig => s.lanes.find((l) => l.name === name)!;
const gateBetween = (s: ProcessSettings, from: string, to: string): GateConfig =>
  s.gates.find((g) => g.fromLaneId === laneNamed(s, from).id && g.toLaneIds.includes(laneNamed(s, to).id))!;

describe('presets', () => {
  it('one side puts everyone on one side that shares drafts and releases as it goes', () => {
    const s = oneSide();
    assert.equal(s.lanes.length, 1);
    assert.deepEqual(s.gates, []);
    assert.deepEqual(s.lanes[0]!.members.map((m) => m.id).sort(), ['u-ada', 'u-cal', 'u-rey', 'u-vic']);
    assert.equal(s.defaultDraftVisibility, 'lane');
    assert.deepEqual(derivedSettings(s), { autoReleaseOnCreate: true, numberingMode: 'on_create' });
    assert.equal(detectPreset(s), 'one_side');
    assert.equal(check(s).ok, true);
  });

  it('two sides keeps drafts private and has one route each way', () => {
    const s = twoSides();
    assert.deepEqual(s.lanes.map((l) => l.name), ['Client', 'Firm']);
    assert.equal(s.gates.length, 2);
    assert.ok(gateBetween(s, 'Client', 'Firm'));
    assert.ok(gateBetween(s, 'Firm', 'Client'));
    assert.equal(s.defaultDraftVisibility, 'private');
    assert.deepEqual(derivedSettings(s), { autoReleaseOnCreate: false, numberingMode: 'on_first_crossing' });
    assert.equal(detectPreset(s), 'two_sides');
    assert.deepEqual(check(s).issues.filter((i) => i.severity === 'error'), []);
  });

  it('turning one side into two sides keeps the existing side as the firm, with its people and id', () => {
    const one = oneSide();
    const two = buildPreset('two_sides', one, directory(), counter());
    const firm = laneNamed(two, 'Firm');
    assert.equal(firm.id, 'lane-team'.length ? one.lanes[0]!.id : '');
    assert.deepEqual(firm.members, one.lanes[0]!.members);
    assert.deepEqual(laneNamed(two, 'Client').members, []);
    // Nobody is on the client side yet: the validator says so rather than the preset guessing.
    assert.deepEqual(
      check(two).issues.filter((i) => i.code === 'empty_lane').map((i) => i.targetId),
      [laneNamed(two, 'Client').id],
    );
  });

  it('three sides is a hub with the certifier in the middle and a checking power set on the way in', () => {
    const dir = directory();
    const s = buildPreset('three_sides', twoSides(dir), dir, counter());
    assert.deepEqual(s.lanes.map((l) => l.name), ['Client', 'Certifier', 'Delivery Partner']);
    assert.equal(detectPreset(s), 'three_sides');
    const inbound = gateBetween(s, 'Client', 'Certifier');
    assert.equal(inbound.checkerPowers?.return, true);
    assert.equal(inbound.checkerPowers?.originatorMayOverride.edit, false);
    assert.deepEqual(s.closing.allowedClosers, [{ kind: 'lane', id: laneNamed(s, 'Certifier').id }]);
  });

  it('presets keep the ids of routes that already exist between the same sides', () => {
    const dir = directory();
    const two = twoSides(dir);
    const again = buildPreset('two_sides', two, dir, counter());
    assert.deepEqual(again.gates.map((g) => g.id).sort(), two.gates.map((g) => g.id).sort());
  });

  it('a preset that is then changed is custom', () => {
    const s = twoSides();
    assert.equal(detectPreset({ ...s, gates: s.gates.slice(0, 1) }), 'custom');
    assert.equal(detectPreset({ ...s, lanes: [...s.lanes, { id: 'x', name: 'Extra', members: [] }] }), 'custom');
  });

  it('one side is custom if firms are separated, drafts are private, or an active member is missing', () => {
    const dir = directory();
    const open = oneSide(dir);
    assert.equal(isOpenProcess(open, dir), true);
    assert.equal(detectPreset(open, dir), 'one_side');

    // Separated firms on the single side must be Custom, not Everyone sees everything.
    const separated: ProcessSettings = {
      ...open,
      lanes: [{ ...open.lanes[0]!, partyVisibility: { mode: 'separated', leadPartyId: 'p-lead' } }],
    };
    assert.equal(isOpenProcess(separated, dir), false);
    assert.equal(detectPreset(separated, dir), 'custom');

    // Custom firm matrix on the single side must also be Custom.
    const customFirms: ProcessSettings = {
      ...open,
      lanes: [{ ...open.lanes[0]!, partyVisibility: { mode: 'custom', pairs: [] } }],
    };
    assert.equal(isOpenProcess(customFirms, dir), false);
    assert.equal(detectPreset(customFirms, dir), 'custom');

    // Private default draft visibility or lane draft visibility must be Custom.
    const privateDefault: ProcessSettings = { ...open, defaultDraftVisibility: 'private' };
    assert.equal(isOpenProcess(privateDefault, dir), false);
    assert.equal(detectPreset(privateDefault, dir), 'custom');

    const privateLane: ProcessSettings = {
      ...open,
      lanes: [{ ...open.lanes[0]!, defaultDraftVisibility: 'private' }],
    };
    assert.equal(isOpenProcess(privateLane, dir), false);
    assert.equal(detectPreset(privateLane, dir), 'custom');

    // An active member missing from the single side must be Custom.
    const missingMember: ProcessSettings = {
      ...open,
      lanes: [{ ...open.lanes[0]!, members: open.lanes[0]!.members.filter((m) => m.id !== VIC.userId) }],
    };
    assert.equal(isOpenProcess(missingMember, dir), false);
    assert.equal(detectPreset(missingMember, dir), 'custom');
  });
});

describe('validation before saving', () => {
  it('refuses a route that nobody on its starting side can use', () => {
    const s = twoSides();
    // The client side now has only a viewer, who cannot release anything.
    const stuck: ProcessSettings = { ...s, lanes: s.lanes.map((l) => (l.name === 'Client' ? { ...l, members: [user(VIC.userId)] } : l)) };
    const report = check(stuck);
    assert.equal(report.ok, false);
    const unusable = report.issues.filter((i) => i.code === 'unusable_route');
    assert.deepEqual(unusable.map((i) => i.targetId), [gateBetween(stuck, 'Client', 'Firm').id]);
  });

  it('refuses a checked route that has nobody to check it, and accepts it once a checker is named', () => {
    const s = twoSides();
    const gate = gateBetween(s, 'Client', 'Firm');
    const checked: ProcessSettings = { ...s, gates: s.gates.map((g) => (g.id === gate.id ? { ...g, requiresCheck: true } : g)) };
    const refused = check(checked);
    assert.ok(codes(refused.issues).includes('no_checker_for_gate'));
    const named: ProcessSettings = { ...checked, gates: checked.gates.map((g) => (g.id === gate.id ? { ...g, checkers: [user(REY.userId)] } : g)) };
    assert.equal(codes(check(named).issues).includes('no_checker_for_gate'), false);
  });

  it('refuses a side whose comments have no route out', () => {
    const s = twoSides();
    const noRouteOut: ProcessSettings = { ...s, gates: s.gates.filter((g) => g.fromLaneId !== laneNamed(s, 'Client').id) };
    const report = check(noRouteOut);
    assert.ok(report.issues.some((i) => i.code === 'stuck_item_no_route' && i.targetId === laneNamed(s, 'Client').id));
    assert.equal(report.ok, false);
  });

  it('refuses a process nobody is allowed to close', () => {
    const s = twoSides();
    assert.ok(codes(check({ ...s, closing: { allowedClosers: [] } }).issues).includes('no_closer'));
    // A closing rule that names a side nobody is on closes nothing either.
    const empty: ProcessSettings = { ...s, lanes: s.lanes.map((l) => (l.name === 'Client' ? { ...l, members: [] } : l)) };
    assert.ok(codes(check(empty).issues).includes('no_closer'));
  });

  it('refuses a closing rule where the only closer is the only responder and may not close their own response', () => {
    const dir = directory([ADA]);
    const s: ProcessSettings = { ...oneSide(dir), closing: { allowedClosers: [{ kind: 'user', id: ADA.userId }], closerNotResponder: true } };
    assert.ok(codes(check(s, dir).issues).includes('closer_deadlock'));
  });

  it('refuses people and firms that are not on the project', () => {
    const s = twoSides();
    const withStranger: ProcessSettings = {
      ...s,
      lanes: s.lanes.map((l) => (l.name === 'Client' ? { ...l, members: [...l.members, user('u-nobody'), { kind: 'party', id: 'p-gone' }] } : l)),
      closing: { allowedClosers: [...s.closing.allowedClosers, { kind: 'lane', id: 'no-such-side' }] },
    };
    const found = codes(check(withStranger).issues);
    for (const code of ['unknown_member', 'unknown_party', 'unknown_lane']) assert.ok(found.includes(code), code);
  });

  it('warns about active people who are on no side, without refusing', () => {
    const s = twoSides();
    const left: ProcessSettings = { ...s, lanes: s.lanes.map((l) => (l.name === 'Client' ? { ...l, members: [user(REY.userId)] } : l)) };
    const warned = check(left);
    assert.deepEqual(warned.issues.filter((i) => i.code === 'member_without_side').map((i) => [i.severity, i.targetId]), [['warning', VIC.userId]]);
    assert.equal(warned.ok, true);
  });

  it('refuses a session that widens its review: more people, more routes, drafts shared, firms opened up', () => {
    const dir = directory();
    const review = twoSides(dir);
    const reviewConfig = processConfigFor({ ...identity, id: 'review-1' }, review);
    const sessionIdentity: ScopeIdentity = { id: 'session-1', kind: 'session', parentReviewId: 'review-1', documentSetId: null, sessionState: 'open' };

    const client = laneNamed(review, 'Client');
    const widened: ProcessSettings = {
      ...review,
      lanes: review.lanes.map((l) => (l.id === client.id ? { ...l, members: [...l.members, user(CAL.userId)], defaultDraftVisibility: 'lane' } : l)),
      gates: [
        ...review.gates,
        { id: 'extra', name: 'Client to Client', fromLaneId: client.id, toLaneIds: [laneNamed(review, 'Firm').id], itemKinds: ['response'], requiresCheck: false },
      ],
    };
    const found = codes(check(widened, dir, { identity: sessionIdentity, parentReview: reviewConfig }).issues);
    for (const code of ['session_widens_members', 'session_widens_drafts', 'session_widens_routes']) assert.ok(found.includes(code), code);

    // The same session with nothing widened is accepted.
    const same = check(review, dir, { identity: sessionIdentity, parentReview: reviewConfig });
    assert.deepEqual(codes(same.issues).filter((c) => c.startsWith('session_')), []);
  });

  it('puts errors before warnings', () => {
    const s = twoSides();
    const both: ProcessSettings = { ...s, closing: { allowedClosers: [] }, lanes: s.lanes.map((l) => (l.name === 'Client' ? { ...l, members: [user(REY.userId)] } : l)) };
    const severities = check(both).issues.map((i) => i.severity);
    assert.deepEqual(severities, [...severities].sort((a) => (a === 'error' ? -1 : 1)));
  });
});

describe('reading settings from a request', () => {
  it('round-trips settings through JSON unchanged', () => {
    const dir = directory();
    for (const s of [oneSide(dir), twoSides(dir), buildPreset('three_sides', twoSides(dir), dir, counter())]) {
      const parsed = parseProcessSettings(JSON.parse(JSON.stringify(s)));
      assert.ok(parsed.ok);
      assert.deepEqual(parsed.value, s);
    }
  });

  it('refuses shapes that are not settings', () => {
    const good = JSON.parse(JSON.stringify(twoSides()));
    const bad = (mutate: (s: any) => void): boolean => {
      const copy = structuredClone(good);
      mutate(copy);
      return parseProcessSettings(copy).ok;
    };
    assert.equal(bad(() => {}), true);
    assert.equal(bad((s) => (s.lanes[0].name = '   ')), false);
    assert.equal(bad((s) => (s.lanes[0].name = 'x'.repeat(500))), false);
    assert.equal(bad((s) => (s.lanes[1].id = s.lanes[0].id)), false);
    assert.equal(bad((s) => (s.defaultDraftVisibility = 'public')), false);
    assert.equal(bad((s) => (s.gates[0].itemKinds = ['everything'])), false);
    assert.equal(bad((s) => (s.gates[0].requiresCheck = 'yes')), false);
    assert.equal(bad((s) => (s.lanes[0].members = [{ kind: 'lane', id: 'x' }])), false);
    assert.equal(bad((s) => (s.closing.allowedClosers = [{ kind: 'role', role: 'god' }])), false);
    assert.equal(bad((s) => (s.lanes = Array.from({ length: 13 }, (_, i) => ({ id: `l${i}`, name: `L${i}`, members: [] })))), false);
    assert.equal(parseProcessSettings(null).ok, false);
    assert.equal(parseProcessSettings([]).ok, false);
  });

  it('drops repeated members, trims names, and treats null as absent', () => {
    const parsed = parseProcessSettings({
      defaultDraftVisibility: 'lane',
      tickClosesIssue: false,
      lanes: [{ id: 'a', name: '  Site  ', members: [user('u1'), user('u1')], defaultDraftVisibility: null, partyVisibility: null }],
      gates: [],
      closing: { allowedClosers: [{ kind: 'author' }, { kind: 'author' }], closerNotResponder: false },
    });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.lanes, [{ id: 'a', name: 'Site', members: [user('u1')] }]);
    assert.deepEqual(parsed.value.closing, { allowedClosers: [{ kind: 'author' }] });
    assert.equal(parsed.value.allowAmendmentWhileOpen, true);
  });
});

describe('ids and versions', () => {
  it('gives new sides and routes ids of their own and follows every reference to them', () => {
    const s = twoSides();
    const firm = laneNamed(s, 'Firm').id;
    const next = counter();
    const custom: ProcessSettings = {
      ...s,
      lanes: [...s.lanes, { id: 'draft-side', name: 'Checkers', members: [] }],
      gates: [...s.gates, { id: 'draft-route', name: 'Firm to Checkers', fromLaneId: firm, toLaneIds: ['draft-side'], itemKinds: ['comment'], requiresCheck: false }],
      closing: { allowedClosers: [{ kind: 'lane', id: 'draft-side' }] },
    };
    const out = assignIds(custom, new Set(s.lanes.map((l) => l.id)), new Set(s.gates.map((g) => g.id)), next);
    const side = out.lanes.find((l) => l.name === 'Checkers')!;
    assert.notEqual(side.id, 'draft-side');
    const route = out.gates.find((g) => g.name === 'Firm to Checkers')!;
    assert.notEqual(route.id, 'draft-route');
    assert.deepEqual(route.toLaneIds, [side.id]);
    assert.equal(route.fromLaneId, firm);
    assert.deepEqual(out.closing.allowedClosers, [{ kind: 'lane', id: side.id }]);
    // What was already stored keeps its id.
    assert.deepEqual(out.lanes.slice(0, 2).map((l) => l.id), s.lanes.map((l) => l.id));
  });

  it('never keeps an id a client invented for a side that is not stored', () => {
    const s = oneSide();
    const out = assignIds({ ...s, lanes: [{ id: 'someone-elses-lane', name: 'Team', members: [] }] }, new Set(['lane-team']), new Set(), () => 'fresh-id');
    assert.equal(out.lanes[0]!.id, 'fresh-id');
  });

  it('the version changes with the settings and not with the order of their keys', () => {
    const s = twoSides();
    const reordered = JSON.parse(JSON.stringify(s), (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    assert.equal(settingsVersion(s), settingsVersion(reordered));
    assert.notEqual(settingsVersion(s), settingsVersion({ ...s, tickClosesIssue: true }));
  });
});

describe('what a member who cannot edit may read', () => {
  it('shows other sides by name only, with no people and no checkers', () => {
    const s = twoSides();
    const withChecker: ProcessSettings = {
      ...s,
      gates: s.gates.map((g) => (g.requiresCheck || g.fromLaneId === laneNamed(s, 'Firm').id ? { ...g, checkers: [user(CAL.userId)] } : g)),
      closing: { allowedClosers: [{ kind: 'user', id: ADA.userId }, { kind: 'lane', id: laneNamed(s, 'Client').id }] },
    };
    const redacted = redactSettingsFor(withChecker, new Set([laneNamed(s, 'Client').id]));
    assert.deepEqual(laneNamed(redacted, 'Firm').members, []);
    assert.deepEqual(laneNamed(redacted, 'Client').members, laneNamed(s, 'Client').members);
    assert.equal(gateBetween(redacted, 'Firm', 'Client').checkers, undefined);
    assert.deepEqual(redacted.closing.allowedClosers, [{ kind: 'lane', id: laneNamed(s, 'Client').id }]);
    assert.equal(JSON.stringify(redacted).includes(CAL.userId), false);
    assert.equal(JSON.stringify(redacted).includes(ADA.userId), false);
  });
});

describe('"view as"', () => {
  const dir = directory();
  const s = twoSides(dir);
  const client = laneNamed(s, 'Client').id;
  const firm = laneNamed(s, 'Firm').id;
  const view = (settings: ProcessSettings, perspective: Parameters<typeof buildViewAsPreview>[4]) => {
    const preview = buildViewAsPreview('proj-1', dir, identity, settings, perspective);
    assert.ok(!('error' in preview), JSON.stringify(preview));
    return preview;
  };

  it('shows a side only its own drafts, and only to the author and checkers while drafts are private', () => {
    const p = view(s, { laneId: client });
    assert.deepEqual(p.sides.map((x) => [x.name, x.own, x.seesDrafts]), [
      ['Client', true, 'author_and_checkers'],
      ['Firm', false, 'none'],
    ]);
    const shared = view({ ...s, lanes: s.lanes.map((l) => ({ ...l, defaultDraftVisibility: 'lane' as const })) }, { laneId: client });
    assert.deepEqual(shared.sides.map((x) => x.seesDrafts), ['whole_side', 'none']);
  });

  it('the sample shows a side what was released to it and never the other side’s drafts', () => {
    // The client side shares drafts, so a reply to one of its comments has a comment its members can see.
    const clientShares: ProcessSettings = { ...s, lanes: s.lanes.map((l) => (l.id === client ? { ...l, defaultDraftVisibility: 'lane' as const } : l)) };
    const p = view(clientShares, { laneId: client });
    const fromFirm = p.sample.filter((i) => i.originLaneId === firm);
    assert.ok(fromFirm.length > 0);
    assert.equal(fromFirm.filter((i) => i.kind === 'draft').every((i) => !i.visible), true, 'the firm’s drafts stay hidden from the client side');
    const released = fromFirm.filter((i) => i.kind === 'released');
    assert.ok(released.length > 0);
    assert.equal(released.every((i) => i.visible && i.visibility === 'released'), true);
  });

  it('with private drafts, a member of a side who did not write a comment sees nothing of it, nor of the replies to it', () => {
    const p = view(s, { laneId: client });
    assert.ok(p.sample.length > 0);
    assert.equal(p.sample.some((i) => i.visible), false);
  });

  it('shows a side its own drafts as shared when the side shares drafts', () => {
    const shared: ProcessSettings = { ...s, lanes: s.lanes.map((l) => ({ ...l, defaultDraftVisibility: 'lane' as const })) };
    const p = view(shared, { laneId: client });
    const own = p.sample.filter((i) => i.originLaneId === client && i.kind === 'draft');
    assert.ok(own.length > 0);
    assert.equal(own.every((i) => i.visible && i.visibility === 'internal'), true);
    assert.equal(p.sample.filter((i) => i.originLaneId === firm && i.kind === 'draft').every((i) => !i.visible), true);
  });

  it('a project admin on one side sees no draft of the other', () => {
    const p = view(s, { userId: ADA.userId });
    assert.deepEqual(p.perspective.laneIds, [firm]);
    assert.equal(p.sample.filter((i) => i.originLaneId === client).every((i) => i.kind === 'draft' ? !i.visible : true), true);
    assert.equal(p.sample.some((i) => i.originLaneId === client && i.kind === 'draft' && i.visible), false);
  });

  it('a route that needs a check lets an item through only once it has been checked', () => {
    const gate = gateBetween(s, 'Firm', 'Client');
    const checked: ProcessSettings = {
      ...s,
      gates: s.gates.map((g) => (g.id === gate.id ? { ...g, requiresCheck: true, itemKinds: ['comment', 'response', 'status'] } : g)),
    };
    const p = view(checked, { laneId: client });
    assert.ok(p.sample.some((i) => i.originLaneId === firm && i.kind === 'released' && i.visible));
  });

  it('lists the routes out and in, who can release and check, and who can close', () => {
    const named: ProcessSettings = {
      ...s,
      gates: s.gates.map((g) => (g.fromLaneId === firm ? { ...g, requiresCheck: true, checkers: [user(CAL.userId)] } : g)),
    };
    const p = view(named, { laneId: firm });
    assert.deepEqual(p.routesOut.map((r) => r.name), ['Firm to Client']);
    assert.deepEqual(p.routesOut[0]!.releasers.map((r) => r.userId).sort(), [ADA.userId, CAL.userId]);
    assert.deepEqual(p.routesOut[0]!.checkers.map((r) => r.userId).sort(), [ADA.userId, CAL.userId]);
    assert.deepEqual(p.routesIn.map((r) => r.name), ['Client to Firm']);
    // Closing belongs to the client side in this preset.
    assert.deepEqual(p.closing.people.map((c) => c.userId).sort(), [REY.userId, VIC.userId].sort());
  });

  it('shows which firms inside a separated side a firm sees', () => {
    const withFirms = directory([
      ADA,
      person('u-lead', 'Lee Lead', 'reviewer', { partyId: 'p-lead' }),
      person('u-sub', 'Sam Sub', 'reviewer', { partyId: 'p-sub' }),
      person('u-cli', 'Cleo Client', 'reviewer'),
    ]);
    const base = buildPreset('two_sides', oneSide(withFirms), withFirms, counter());
    const settings: ProcessSettings = {
      ...base,
      lanes: base.lanes.map((l) =>
        l.name === 'Firm'
          ? { ...l, members: [user('u-lead'), user('u-sub'), user(ADA.userId)], partyVisibility: { mode: 'separated', leadPartyId: 'p-lead' } }
          : { ...l, members: [user('u-cli')] },
      ),
    };
    const sub = buildViewAsPreview('proj-1', withFirms, identity, settings, { partyId: 'p-sub' });
    assert.ok(!('error' in sub));
    assert.deepEqual(sub.partiesSeen.map((x) => [x.laneId === laneNamed(settings, 'Firm').id, [...x.partyIds].sort()]), [[true, ['p-lead', 'p-sub']]]);
    const lead = buildViewAsPreview('proj-1', withFirms, identity, settings, { partyId: 'p-lead' });
    assert.ok(!('error' in lead));
    assert.deepEqual([...lead.partiesSeen[0]!.partyIds].sort(), ['p-lead', 'p-sub']);
  });

  it('is made of the sample alone: no real id, name or email is in it', () => {
    const p = view(s, { laneId: client });
    const sample = JSON.stringify(p.sample);
    for (const real of dir.people) {
      for (const text of [real.userId, real.name, real.email]) assert.equal(sample.includes(text), false, text);
    }
  });

  it('answers a lane, firm or person that is not there as unknown', () => {
    assert.deepEqual(buildViewAsPreview('proj-1', dir, identity, s, { laneId: 'nope' }), { error: 'unknown_lane' });
    assert.deepEqual(buildViewAsPreview('proj-1', dir, identity, s, { partyId: 'nope' }), { error: 'unknown_party' });
    assert.deepEqual(buildViewAsPreview('proj-1', dir, identity, s, { userId: 'nope' }), { error: 'unknown_member' });
  });
});

describe('widening detection and audit diff', () => {
  it('flags lanes whose membership or party visibility widens, and ignores narrowing', () => {
    const dir = directory([
      ADA,
      person('u-lead', 'Lee Lead', 'reviewer', { partyId: 'p-lead' }),
      person('u-sub', 'Sam Sub', 'reviewer', { partyId: 'p-sub' }),
      REY,
    ]);
    const base = buildPreset('two_sides', oneSide(dir), dir, counter());
    const before: ProcessSettings = {
      ...base,
      lanes: base.lanes.map((l) =>
        l.name === 'Firm'
          ? { ...l, members: [user('u-lead'), user('u-sub')], partyVisibility: { mode: 'separated', leadPartyId: 'p-lead' } }
          : { ...l, members: [user(REY.userId)] },
      ),
    };
    const firmId = laneNamed(before, 'Firm').id;
    const clientId = laneNamed(before, 'Client').id;

    // Loosening separated -> open on Firm and adding Ada to Client.
    const after: ProcessSettings = {
      ...before,
      lanes: before.lanes.map((l) =>
        l.id === firmId
          ? { id: l.id, name: l.name, members: l.members }
          : { ...l, members: [...l.members, user(ADA.userId)] },
      ),
    };
    const widened = widenedLanes('proj-1', dir, identity, before, after);
    assert.deepEqual(
      widened.map((w) => [w.laneId, w.reason]).sort(),
      [
        [clientId, 'members'],
        [firmId, 'party_visibility'],
      ].sort(),
    );

    // Narrowing (removing a member or going open -> separated) is not flagged.
    assert.deepEqual(widenedLanes('proj-1', dir, identity, after, before), []);
  });

  it('produces structured audit diffs including actorAddedSelfToLane', () => {
    const dir = directory();
    const before = twoSides(dir);
    const clientId = laneNamed(before, 'Client').id;
    const firmId = laneNamed(before, 'Firm').id;
    const removedGate = before.gates[0]!;
    const after: ProcessSettings = {
      ...before,
      lanes: before.lanes.map((l) =>
        l.id === clientId
          ? { ...l, members: [...l.members, user(ADA.userId)], defaultDraftVisibility: 'lane' as const }
          : { ...l, partyVisibility: { mode: 'separated' as const, leadPartyId: 'p-lead' } },
      ),
      gates: [
        ...before.gates.slice(1),
        { id: 'g-new', name: 'New route', fromLaneId: clientId, toLaneIds: [firmId], itemKinds: ['comment'], requiresCheck: false },
      ],
    };

    const diffAsAda = processAuditDiff('proj-1', dir, identity, before, after, ADA.userId);
    assert.deepEqual(diffAsAda.membersChanged, [{ laneId: clientId, added: [user(ADA.userId)], removed: [] }]);
    assert.deepEqual(diffAsAda.draftVisibilityChanged, [clientId]);
    assert.deepEqual(diffAsAda.partyVisibilityChanged, [firmId]);
    assert.deepEqual(diffAsAda.gatesAdded, ['g-new']);
    assert.deepEqual(diffAsAda.gatesRemoved, [removedGate.id]);
    assert.equal(diffAsAda.actorAddedSelfToLane, true);

    const diffAsRey = processAuditDiff('proj-1', dir, identity, before, after, REY.userId);
    assert.equal(diffAsRey.actorAddedSelfToLane, false);
  });
});
