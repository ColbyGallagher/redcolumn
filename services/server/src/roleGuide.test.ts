/**
 * The help page's table of what each project role may do, and the notes under it, held against the
 * server's own checks under the Process presets. A cell says "Yes" when the role may however the
 * settings are set, "No" when it never may, and "Only …" when that depends on them.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { emptyState } from '@nb/ops';
import {
  authorizeAction,
  DEFAULT_STATUSES,
  expandRoleAssignment,
  itemKey,
  type ActionKind,
  type Grant,
  type ItemMeta,
  type ProjectConfig,
} from '@nb/policy';
import { DEFAULT_CLOSING, policyConfig, statusRules, type ProjectAccess } from './documentAccess.ts';
import { buildPreset, processConfigFor, projectConfigFor, type ProcessDirectory, type ProcessSettings } from './processSettings.ts';
import { mayCreateProjects } from './projectCreation.ts';
import { canManageProcess } from './processStore.ts';
import { PROJECT_ROLES } from './projects.ts';
import { REVIEW_SESSION_CREATOR_ROLES } from './reviewSessions.ts';
import type { ProjectRole } from './schema.ts';
import { REVISION_MANAGER_ROLES } from './scopeRevisions.ts';
import { DOCUMENT_CONTROL_ROLES as SHEET_CONTROL_ROLES } from './sheetMatchRoutes.ts';
import { DOCUMENT_CONTROL_ROLES, UPLOADER_ROLES } from './uploadRoutes.ts';

const page = await readFile(new URL('../../../apps/web/public/help/pages/review-projects.md', import.meta.url), 'utf8');

/** The rows of the table headed "What you can do", by their first cell. */
function roleTable(): Map<string, Record<ProjectRole, string>> {
  const lines = page.split(/\r?\n/);
  const head = lines.findIndex((line) => line.startsWith('| What you can do |'));
  assert.notEqual(head, -1, 'the help page has no table of what each role may do');
  assert.deepEqual(cells(lines[head]!), ['What you can do', 'Admin', 'Reviewer', 'Viewer']);
  const rows = new Map<string, Record<ProjectRole, string>>();
  for (let i = head + 2; lines[i]?.startsWith('|'); i++) {
    const [what, project_admin, reviewer, viewer] = cells(lines[i]!) as [string, string, string, string];
    rows.set(what, { project_admin, reviewer, viewer });
  }
  return rows;
}

function cells(line: string): string[] {
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

const access = (role: ProjectRole): ProjectAccess => ({
  userId: 'u1',
  projectId: 'p1',
  role,
  scopeId: 's1',
  scopeKind: 'review',
  scopeName: 'Review',
  laneId: 'l1',
  laneName: 'Team',
  partyId: null,
  partyVisibility: 'open',
  visibleParties: [],
  draftVisibility: 'lane',
  autoRelease: true,
  numberingMode: 'on_create',
  tickClosesIssue: false,
  allowAmendmentWhileOpen: false,
  sessionState: null,
  closing: DEFAULT_CLOSING,
});

/** Every grant a configuration gives the one member `u1`. */
function grantsOf(config: ProjectConfig): Grant[] {
  return [...config.roles!.flatMap(expandRoleAssignment), ...(config.grants ?? [])];
}

/** On a document: what `POST …/streams/:streamId/ops` asks `@nb/policy` with. */
const onDocument = (role: ProjectRole) => grantsOf(policyConfig(access(role), DEFAULT_STATUSES).project);

const has = (grants: Grant[], action: ActionKind) => grants.some((g) => g.action === action);

const directory = (role: ProjectRole): ProcessDirectory => ({
  people: [{ userId: 'u1', name: 'A', email: 'a@example.test', role, state: 'active', partyId: null, groupIds: [] }],
  parties: [],
  groups: [],
  statuses: DEFAULT_STATUSES,
});

/** Process settings, and the side of them the member `u1` is on. */
interface Place {
  name: string;
  settings: ProcessSettings;
  laneId: string;
  /** The member is in the same group as the author of the comment being checked. */
  sameGroup?: boolean;
}

type Preset = 'one_side' | 'two_sides' | 'three_sides';

/** A preset as the Process panel applies it to a new project. */
function preset(id: Preset): ProcessSettings {
  let next = 0;
  const empty: ProcessSettings = {
    defaultDraftVisibility: 'lane',
    tickClosesIssue: false,
    allowAmendmentWhileOpen: false,
    lanes: [],
    gates: [],
    closing: DEFAULT_CLOSING,
  };
  return buildPreset(id, empty, directory('reviewer'), () => `n${next++}`);
}

function on(name: string, settings: ProcessSettings, laneName: string): Place {
  const lane = settings.lanes.find((l) => l.name === laneName);
  assert.ok(lane, `no side "${laneName}" in ${name}`);
  const lanes = settings.lanes.map((l) => ({ ...l, members: l === lane ? [{ kind: 'user' as const, id: 'u1' }] : [] }));
  return { name: `${name}, ${laneName}`, settings: { ...settings, lanes }, laneId: lane.id };
}

const oneSide = preset('one_side');
const oneSideLocked = { ...oneSide, reviewersMayEditAny: false };
const twoSides = preset('two_sides');
const threeSides = preset('three_sides');
/** A list of named people in place of the preset's closers. */
const closedBy = (userId: string): ProcessSettings => ({ ...oneSide, closing: { allowedClosers: [{ kind: 'user', id: userId }] } });
/** The member named to check what every side sends. */
const checkedBy: ProcessSettings = { ...twoSides, gates: twoSides.gates.map((g) => ({ ...g, checkers: [{ kind: 'user', id: 'u1' }] })) };

const TEAM = oneSide.lanes[0]!.name;
const PLACES: Place[] = [
  on('one side', oneSide, TEAM),
  on('one side (locked edits)', oneSideLocked, TEAM),
  { ...on('one side, the same group as the author', oneSide, TEAM), sameGroup: true },
  on('one side, the member named to close', closedBy('u1'), TEAM),
  on('one side, someone else named to close', closedBy('u9'), TEAM),
  on('two sides', twoSides, 'Client'),
  on('two sides', twoSides, 'Firm'),
  on('two sides, the member named to check', checkedBy, 'Firm'),
  on('three sides', threeSides, 'Client'),
  on('three sides', threeSides, 'Certifier'),
  on('three sides', threeSides, 'Delivery Partner'),
];

/** A route out of the member's side carries comments. */
const sendsComments = (place: Place) => place.settings.gates.some((g) => g.fromLaneId === place.laneId && g.itemKinds.includes('comment'));

function mayClose(role: ProjectRole, place: Place): boolean {
  const here = { ...access(role), laneId: place.laneId, closing: place.settings.closing };
  return has(onDocument(role), 'status.change') && statusRules(here).close !== 'none';
}

/** Approving a comment a colleague on the same side submitted: what `POST …/checking/approve` asks. */
function mayApprove(role: ProjectRole, place: Place): boolean {
  const checkers = place.settings.gates.filter((g) => g.fromLaneId === place.laneId).flatMap((g) => g.checkers ?? []);
  const groupIds = place.sameGroup ? ['g1'] : [];
  const people = directory(role).people.map((p) => ({ ...p, groupIds }));
  const meta: ItemMeta = {
    kind: 'markup',
    id: 'm1',
    scopeId: 's1',
    originLaneId: place.laneId,
    owner: { userId: 'u2', partyId: null, groupId: null },
    ownerGroupIds: ['g1'],
    draftVisibility: 'lane',
    checkingState: 'submitted',
    approvedRev: null,
    returnNote: null,
    checkedByGateId: null,
    checkingLaneId: null,
    assignedCheckers: checkers,
    releasesByLane: {},
    latestRev: 1,
    history: [],
  };
  return authorizeAction(
    { type: 'check.approve', itemKind: 'markup', itemId: 'm1' },
    {
      actorUserId: 'u1',
      project: projectConfigFor('p1', { ...directory(role), people }, place.settings),
      process: processConfigFor({ id: 's1', kind: 'review', parentReviewId: null, documentSetId: null, sessionState: null }, place.settings),
      state: { ops: emptyState(), meta: { [itemKey('markup', 'm1')]: meta }, versions: {}, nextIssueNumber: 1 },
    },
  ).ok;
}

function maySend(role: ProjectRole, place: Place): boolean {
  return has(grantsOf(projectConfigFor('p1', directory(role), place.settings)), 'release') && sendsComments(place);
}

function mayEditOthers(role: ProjectRole, place: Place): boolean {
  const here: ProjectAccess = {
    ...access(role),
    laneId: place.laneId,
    closing: place.settings.closing,
    reviewersMayEditAny: place.settings.lanes.length === 1 && place.settings.reviewersMayEditAny === true,
  };
  const grants = grantsOf(policyConfig(here, DEFAULT_STATUSES).project);
  return ['comment.edit', 'comment.delete'].every((action) => grants.some((g) => g.action === action && g.scope === 'any'));
}

/** What the Process settings bear on: true or false under each of them. */
const BY_PLACE: Record<string, { places: Place[]; allowed: (role: ProjectRole, place: Place) => boolean }> = {
  "Change or delete other people's comments": { places: PLACES, allowed: mayEditOthers },
  'Close an issue': { places: PLACES, allowed: mayClose },
  "Approve or return other people's comments in a check": { places: PLACES, allowed: mayApprove },
  // A project with one side has no other side to send to.
  'Send comments to another side': { places: PLACES.filter((p) => p.settings.lanes.length > 1), allowed: maySend },
};

const RULES: Record<string, (role: ProjectRole) => boolean> = {
  'Add markups and comments': (role) => has(onDocument(role), 'comment.create'),
  'Change or delete your own comments': (role) => has(onDocument(role), 'comment.edit') && has(onDocument(role), 'comment.delete'),
  'Reply, change a status and tick': (role) =>
    ['response.create', 'status.change', 'issue.tick'].every((action) => has(onDocument(role), action as ActionKind)),
  'Add PDFs and new revisions': (role) => UPLOADER_ROLES.has(role),
  'Issue an edited copy of a revision as a new revision': (role) => DOCUMENT_CONTROL_ROLES.has(role),
  'Confirm which sheets of a new revision match the old ones': (role) => SHEET_CONTROL_ROLES.has(role),
  'Add document revisions to a review session': (role) => REVISION_MANAGER_ROLES.has(role),
  'Create review sessions': (role) => REVIEW_SESSION_CREATOR_ROLES.has(role),
  'Change the Process settings': canManageProcess,
  // The server's own setting, which no project role changes: `projectCreation.test.ts` has both values.
  'Create a new project (unless the server keeps that to server admins)': () => mayCreateProjects('everyone', { isAdmin: false }),
};

/** Checked where the request arrives, against a database: `projects.test.ts`, `register.test.ts`. */
const NOT_TIED = ['Read documents, comments, history and the register, and export them', 'Invite people, set roles and remove members'];

describe('the help table of project roles', () => {
  it('has a row for every rule and no row nothing accounts for', () => {
    assert.deepEqual([...roleTable().keys()].sort(), [...Object.keys(RULES), ...Object.keys(BY_PLACE), ...NOT_TIED].sort());
  });

  const answers: [string, (role: ProjectRole) => boolean[]][] = [
    ...Object.entries(RULES).map(([what, allowed]): [string, (role: ProjectRole) => boolean[]] => [what, (role) => [allowed(role)]]),
    ...Object.entries(BY_PLACE).map(([what, { places, allowed }]): [string, (role: ProjectRole) => boolean[]] => [
      what,
      (role) => places.map((place) => allowed(role, place)),
    ]),
  ];

  for (const [what, under] of answers) {
    it(`agrees with the server: ${what}`, () => {
      const row = roleTable().get(what);
      assert.ok(row, `no row "${what}"`);
      for (const role of PROJECT_ROLES) {
        const may = under(role);
        const expected = may.every(Boolean) ? /^Yes$/ : may.some(Boolean) ? /^Only .+$/ : /^No$/;
        assert.match(row[role], expected, `${what}, ${role}: allowed ${JSON.stringify(may)}`);
      }
    });
  }
});

/** The page as one line, so that a sentence reads the same however it is wrapped. */
const prose = page.replace(/\s+/g, ' ');

describe('the notes under the table', () => {
  it('say which side each preset lets close', () => {
    const presets: [string, ProcessSettings][] = [
      ['Firm and client (2 sides)', twoSides],
      ['Certified review (3 sides)', threeSides],
    ];
    for (const [label, settings] of presets) {
      const closers = settings.lanes.filter((lane) => mayClose('reviewer', on(label, settings, lane.name)));
      assert.equal(closers.length, 1);
      for (const lane of settings.lanes) {
        assert.equal(mayClose('project_admin', on(label, settings, lane.name)), lane === closers[0], `${label}, ${lane.name}`);
      }
      assert.ok(prose.includes(`**${label}** gives closing to the ${closers[0]!.name} side`), `${label}: ${closers[0]!.name}`);
    }
  });

  it('start with Admins and Reviewers closing on a new project', () => {
    assert.deepEqual(PROJECT_ROLES.filter((role) => mayClose(role, PLACES[0]!)), ['project_admin', 'reviewer']);
    assert.match(prose, /A new project starts with \*\*Everyone sees everything\*\*, where Admins and Reviewers close issues\./);
  });

  it('say a side that only replies is not stopped from commenting', () => {
    const replying = PLACES.find((p) => p.settings.lanes.length > 1 && !sendsComments(p));
    assert.ok(replying, 'no preset has a side that only replies');
    assert.ok(has(onDocument('reviewer'), 'comment.create'));
    assert.match(prose, /is not stopped from adding markups and raising issues, but those cannot be sent to the other side/);
  });

  it('say what a locked or closed session still takes', () => {
    for (const sessionState of ['locked', 'closed'] as const) {
      assert.equal(statusRules({ ...access('project_admin'), sessionState }).changeStatus, false);
    }
    assert.match(prose, /A locked or closed review session takes no new comments, replies or status changes\. Uploads and invitations still work\./);
  });
});
