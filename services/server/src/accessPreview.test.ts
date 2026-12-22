import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { DEFAULT_STATUSES } from '@nb/policy';
import {
  computeMemberAccessPreview,
  computeProcessAccessPreview,
  dispatchLaneJoinNotifications,
  type AccessChangePreview,
  type LaneJoinNotice,
} from './accessPreview.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { createInvite } from './invites.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink, type NotificationMessage, type NotificationSink } from './notifications.ts';
import type { ProcessDirectory, ProcessSettings, ScopeIdentity } from './processSettings.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-pass-246810';

describe('access preview pure logic', () => {
  const identity: ScopeIdentity = {
    id: 'scope-1',
    kind: 'review',
    parentReviewId: null,
    documentSetId: null,
    sessionState: null,
  };

  const directory: ProcessDirectory = {
    people: [
      { userId: 'u-ada', name: 'Ada Admin', email: 'ada@northbridge.example', role: 'project_admin', state: 'active', partyId: 'p-lead', groupIds: [] },
      { userId: 'u-rey', name: 'Rey Reviewer', email: 'rey@northbridge.example', role: 'reviewer', state: 'active', partyId: 'p-sub', groupIds: [] },
      { userId: 'u-vic', name: 'Vic Viewer', email: 'vic@northbridge.example', role: 'viewer', state: 'active', partyId: 'p-client', groupIds: [] },
    ],
    parties: [
      { id: 'p-lead', name: 'Northbridge Lead', contractRole: 'lead' },
      { id: 'p-sub', name: 'Southside Sub', contractRole: 'subconsultant' },
      { id: 'p-client', name: 'Harbour Client', contractRole: 'client' },
    ],
    groups: [],
    statuses: DEFAULT_STATUSES,
  };

  const baseSettings: ProcessSettings = {
    defaultDraftVisibility: 'private',
    tickClosesIssue: false,
    allowAmendmentWhileOpen: true,
    lanes: [
      {
        id: 'lane-a',
        name: 'Design Team',
        members: [{ kind: 'user', id: 'u-ada' }],
        partyVisibility: { mode: 'separated', leadPartyId: 'p-lead' },
      },
      {
        id: 'lane-b',
        name: 'Client Side',
        members: [{ kind: 'user', id: 'u-vic' }],
      },
    ],
    gates: [
      { id: 'g-1', name: 'To Client', fromLaneId: 'lane-a', toLaneIds: ['lane-b'], itemKinds: ['comment', 'response', 'status'], requiresCheck: false },
      { id: 'g-2', name: 'To Design', fromLaneId: 'lane-b', toLaneIds: ['lane-a'], itemKinds: ['comment', 'response', 'status'], requiresCheck: false },
    ],
    closing: { allowedClosers: [{ kind: 'author' }] },
  };

  it('reports no access changes when only renaming a side', () => {
    const renamed: ProcessSettings = {
      ...baseSettings,
      lanes: baseSettings.lanes.map((l) => (l.id === 'lane-a' ? { ...l, name: 'Consultants' } : l)),
    };
    const preview = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: baseSettings,
      after: renamed,
      internalItemCounts: [{ laneId: 'lane-a', ownerPartyId: 'p-lead', count: 3 }],
    });
    assert.equal(preview.hasAccessChanges, false);
    assert.deepEqual(preview.gains, []);
    assert.deepEqual(preview.losses, []);
  });

  it('detects lane additions, removals, and party visibility widening/narrowing with item counts', () => {
    const after: ProcessSettings = {
      ...baseSettings,
      lanes: [
        {
          id: 'lane-a',
          name: 'Design Team',
          members: [{ kind: 'user', id: 'u-ada' }, { kind: 'user', id: 'u-rey' }],
          partyVisibility: { mode: 'open' },
        },
        {
          id: 'lane-b',
          name: 'Client Side',
          members: [],
        },
      ],
    };

    const preview = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: baseSettings,
      after,
      internalItemCounts: [
        { laneId: 'lane-a', ownerPartyId: 'p-lead', count: 4 },
        { laneId: 'lane-a', ownerPartyId: 'p-sub', count: 2 },
      ],
    });

    assert.equal(preview.hasAccessChanges, true);
    const reyGain = preview.gains.find((g) => g.userId === 'u-rey' && g.reason === 'added_to_lane');
    assert.ok(reyGain, 'expected Rey to gain lane-a access');
    assert.equal(reyGain.laneId, 'lane-a');
    assert.equal(reyGain.existingSharedItemCount, 6);

    const vicLoss = preview.losses.find((l) => l.userId === 'u-vic' && l.reason === 'removed_from_lane');
    assert.ok(vicLoss, 'expected Vic to lose lane-b access');
    assert.equal(vicLoss.laneId, 'lane-b');
    assert.equal(preview.confirmationToken.length, 32);
  });

  it('detects party visibility widening and narrowing between firms on the same side', () => {
    const twoFirmsSeparated: ProcessSettings = {
      ...baseSettings,
      lanes: [
        {
          id: 'lane-a',
          name: 'Design Team',
          members: [
            { kind: 'user', id: 'u-ada' },
            { kind: 'user', id: 'u-rey' },
            { kind: 'user', id: 'u-vic' },
          ],
          partyVisibility: { mode: 'separated', leadPartyId: 'p-lead' },
        },
      ],
      gates: [],
    };
    const twoFirmsOpen: ProcessSettings = {
      ...twoFirmsSeparated,
      lanes: [
        {
          ...twoFirmsSeparated.lanes[0]!,
          partyVisibility: { mode: 'open' },
        },
      ],
    };

    const widened = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: twoFirmsSeparated,
      after: twoFirmsOpen,
      internalItemCounts: [
        { laneId: 'lane-a', ownerPartyId: 'p-sub', count: 2 },
        { laneId: 'lane-a', ownerPartyId: 'p-client', count: 5 },
      ],
    });
    assert.equal(widened.hasAccessChanges, true);
    const subGain = widened.gains.find((g) => g.partyId === 'p-sub' && g.reason === 'party_visibility_widened');
    assert.ok(subGain);
    assert.equal(subGain.existingSharedItemCount, 5);
    const clientGain = widened.gains.find((g) => g.partyId === 'p-client' && g.reason === 'party_visibility_widened');
    assert.ok(clientGain);
    assert.equal(clientGain.existingSharedItemCount, 2);

    const narrowed = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: twoFirmsOpen,
      after: twoFirmsSeparated,
      internalItemCounts: [],
    });
    assert.equal(narrowed.hasAccessChanges, true);
    assert.ok(narrowed.losses.some((l) => l.partyId === 'p-sub' && l.reason === 'party_visibility_narrowed'));
    assert.ok(narrowed.losses.some((l) => l.partyId === 'p-client' && l.reason === 'party_visibility_narrowed'));
  });

  it('computes member role upgrades, downgrades, and removals', () => {
    const upgrade = computeMemberAccessPreview({
      userId: 'u-vic',
      displayName: 'Vic Viewer',
      currentRole: 'viewer',
      memberLanes: [{ laneId: 'lane-b', laneName: 'Client Side' }],
      action: { action: 'update_role', role: 'reviewer' },
    });
    assert.equal(upgrade.hasAccessChanges, true);
    assert.equal(upgrade.gains.length, 1);
    assert.equal(upgrade.gains[0]!.reason, 'role_upgraded');
    assert.equal(upgrade.losses.length, 0);

    const downgrade = computeMemberAccessPreview({
      userId: 'u-rey',
      displayName: 'Rey Reviewer',
      currentRole: 'reviewer',
      memberLanes: [{ laneId: 'lane-a', laneName: 'Design Team' }],
      action: { action: 'update_role', role: 'viewer' },
    });
    assert.equal(downgrade.hasAccessChanges, true);
    assert.equal(downgrade.losses.length, 1);
    assert.equal(downgrade.losses[0]!.reason, 'role_downgraded');

    const removal = computeMemberAccessPreview({
      userId: 'u-rey',
      displayName: 'Rey Reviewer',
      currentRole: 'reviewer',
      memberLanes: [{ laneId: 'lane-a', laneName: 'Design Team' }],
      action: { action: 'remove' },
    });
    assert.equal(removal.hasAccessChanges, true);
    assert.equal(removal.losses.length, 1);
    assert.equal(removal.losses[0]!.reason, 'removed_from_lane');
    assert.equal(removal.losses[0]!.laneId, 'lane-a');
  });

  it('does not emit spurious party_visibility_widened or narrowed when adding/removing a user on an open lane', () => {
    const openOneFirm: ProcessSettings = {
      ...baseSettings,
      lanes: [
        {
          id: 'lane-a',
          name: 'Design Team',
          members: [{ kind: 'user', id: 'u-ada' }],
          partyVisibility: { mode: 'open' },
        },
      ],
      gates: [],
    };
    const openTwoFirms: ProcessSettings = {
      ...openOneFirm,
      lanes: [
        {
          ...openOneFirm.lanes[0]!,
          members: [{ kind: 'user', id: 'u-ada' }, { kind: 'user', id: 'u-rey' }],
        },
      ],
    };

    const added = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: openOneFirm,
      after: openTwoFirms,
      internalItemCounts: [
        { laneId: 'lane-a', ownerPartyId: 'p-lead', count: 3 },
        { laneId: 'lane-a', ownerPartyId: 'p-sub', count: 1 },
      ],
    });
    assert.equal(added.hasAccessChanges, true);
    assert.ok(added.gains.some((g) => g.userId === 'u-rey' && g.reason === 'added_to_lane'));
    assert.equal(
      added.gains.some((g) => g.reason === 'party_visibility_widened'),
      false,
      'adding a user to an already-open lane must not emit spurious party_visibility_widened',
    );

    const removed = computeProcessAccessPreview({
      projectId: 'proj-1',
      directory,
      identity,
      before: openTwoFirms,
      after: openOneFirm,
      internalItemCounts: [],
    });
    assert.equal(removed.hasAccessChanges, true);
    assert.ok(removed.losses.some((l) => l.userId === 'u-rey' && l.reason === 'removed_from_lane'));
    assert.equal(
      removed.losses.some((l) => l.reason === 'party_visibility_narrowed'),
      false,
      'removing a user from an open lane must not emit spurious party_visibility_narrowed',
    );
  });

  it('dispatchLaneJoinNotifications catches sink failures without skipping subsequent recipients', async () => {
    const delivered: NotificationMessage[] = [];
    const flakySink: NotificationSink = {
      async send(message) {
        if (message.recipientUserId === 'u-fail') {
          throw new Error('simulated transport outage');
        }
        delivered.push(message);
      },
    };

    await dispatchLaneJoinNotifications(flakySink, [
      {
        projectId: 'proj-1',
        scopeId: 'scope-1',
        laneId: 'lane-a',
        laneName: 'Design Team',
        joinedUserId: 'u-new',
        joinedDisplayName: 'New Member',
        recipientUsers: [
          { userId: 'u-fail', email: 'fail@northbridge.example' },
          { userId: 'u-ok', email: 'ok@northbridge.example' },
        ],
      },
    ]);

    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.recipientUserId, 'u-ok');
  });
});

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('access preview & lane notices routes (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let notifications: InMemoryNotificationSink;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-access-preview-blobs-');
  });

  after(async () => {
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions, issues CASCADE',
    );
    notifications = new InMemoryNotificationSink();
    config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, notifications });
    baseUrl = await server.app.listen({ host: config.host, port: 0 });
  });

  afterEach(async () => {
    await server.app.close();
  });

  async function person(name: string): Promise<Person> {
    const email = `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`;
    const user = await createLocalUser(dbHandle.db, { email, name, password: PASSWORD });
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    return { user, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
  }

  async function call(who: Person | null, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(who ? { cookie: who.cookie } : {}),
        origin: baseUrl,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function setupTwoSides() {
    const ada = await person('Ada Admin');
    const sam = await person('Sam SideA');
    const rey = await person('Rey SideB');
    const vic = await person('Vic Viewer');
    const outsider = await person('Cy Outsider');

    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: sam.user.id, role: 'reviewer' },
      { userId: rey.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);

    // Configure two sides: Side A (Sam) and Side B (Ada, Rey, Vic).
    // Note: Ada is admin on Side B only, NOT on Side A — great for testing wall invariants!
    const getRes = await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`);
    assert.equal(getRes.status, 200);
    const current = (await getRes.json()) as { version: string; settings: ProcessSettings };

    const laneAId = current.settings.lanes[0]!.id;
    const laneBId = 'lane-b-new';
    const twoSided: ProcessSettings = {
      defaultDraftVisibility: 'private',
      tickClosesIssue: false,
      allowAmendmentWhileOpen: true,
      lanes: [
        { id: laneAId, name: 'Side A', members: [{ kind: 'user', id: sam.user.id }] },
        {
          id: laneBId,
          name: 'Side B',
          members: [
            { kind: 'user', id: ada.user.id },
            { kind: 'user', id: rey.user.id },
            { kind: 'user', id: vic.user.id },
          ],
        },
      ],
      gates: [
        { id: 'g-ab', name: 'A to B', fromLaneId: laneAId, toLaneIds: [laneBId], itemKinds: ['comment', 'response', 'status'], requiresCheck: false },
        { id: 'g-ba', name: 'B to A', fromLaneId: laneBId, toLaneIds: [laneAId], itemKinds: ['comment', 'response', 'status'], requiresCheck: false },
      ],
      closing: { allowedClosers: [{ kind: 'author' }] },
    };

    const saveRes = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: twoSided,
      baseVersion: current.version,
    });
    assert.equal(saveRes.status, 200);
    const saved = (await saveRes.json()) as { version: string; settings: ProcessSettings };
    notifications.clear();

    const realLaneA = saved.settings.lanes.find((l) => l.name === 'Side A')!;
    const realLaneB = saved.settings.lanes.find((l) => l.name === 'Side B')!;

    return { ada, sam, rey, vic, outsider, fixture, version: saved.version, settings: saved.settings, laneA: realLaneA, laneB: realLaneB };
  }

  it('enforces authz: 401 unauthenticated, 404 non-member, 403 non-admin on preview endpoints', async () => {
    const { ada, rey, outsider, fixture, settings } = await setupTwoSides();

    const unauth = await call(null, 'POST', `/api/projects/${fixture.projectId}/process/access-preview`, { settings });
    assert.equal(unauth.status, 401);

    const nonMember = await call(outsider, 'POST', `/api/projects/${fixture.projectId}/process/access-preview`, { settings });
    assert.equal(nonMember.status, 404);

    const nonAdmin = await call(rey, 'POST', `/api/projects/${fixture.projectId}/process/access-preview`, { settings });
    assert.equal(nonAdmin.status, 403);

    const memberPreviewNonMember = await call(
      outsider,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(memberPreviewNonMember.status, 404);

    const memberPreviewNonAdmin = await call(
      rey,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(memberPreviewNonAdmin.status, 403);

    const okAdmin = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(okAdmin.status, 200);
  });

  it('counts existing internal items in process access preview without leaking canary draft text', async () => {
    const { ada, sam, rey, fixture, settings, laneA } = await setupTwoSides();

    const CANARY = 'CANARY-TOP-SECRET-SIDE-A-DRAFT-98765';
    const issueId = randomUUID();
    await dbHandle.db
      .insertInto('issues')
      .values({
        id: issueId,
        project_id: fixture.projectId,
        scope_id: fixture.scopeId,
        origin_lane_id: laneA.id,
        number: null,
        title: CANARY,
        owner_user_id: sam.user.id,
        owner_party_id: null,
        owner_group_id: null,
        rev: 1,
        deleted: false,
        ticked: false,
        record_json: JSON.stringify({ title: CANARY }),
      })
      .execute();
    await dbHandle.db
      .insertInto('item_access')
      .values([
        { item_kind: 'issue', item_id: issueId, version_rev: 1, lane_id: laneA.id, kind: 'internal', owner_party_id: null },
        { item_kind: 'issue', item_id: issueId, version_rev: 2, lane_id: laneA.id, kind: 'internal', owner_party_id: null },
      ])
      .execute();

    // Candidate adds Rey to Side A.
    const candidate: ProcessSettings = {
      ...settings,
      lanes: settings.lanes.map((l) =>
        l.id === laneA.id ? { ...l, members: [...l.members, { kind: 'user', id: rey.user.id }] } : l,
      ),
    };

    const res = await call(ada, 'POST', `/api/projects/${fixture.projectId}/process/access-preview`, { settings: candidate });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assert.equal(rawText.includes(CANARY), false, 'preview must never leak draft text');

    const preview = JSON.parse(rawText) as AccessChangePreview;
    assert.equal(preview.hasAccessChanges, true);
    const reyGain = preview.gains.find((g) => g.userId === rey.user.id && g.laneId === laneA.id);
    assert.ok(reyGain);
    assert.equal(reyGain.reason, 'added_to_lane');
    // Distinct item count is 1 even though 2 versions exist in item_access.
    assert.equal(reyGain.existingSharedItemCount, 1);
  });

  it('records lane.member_joined and restricts GET /lane-notices & notifications strictly to members of that lane', async () => {
    const { ada, sam, rey, vic, outsider, fixture, version, settings, laneA } = await setupTwoSides();

    // Ada (admin, on Side B only) adds Rey to Side A (where Sam is).
    const candidate: ProcessSettings = {
      ...settings,
      lanes: settings.lanes.map((l) =>
        l.id === laneA.id ? { ...l, members: [...l.members, { kind: 'user', id: rey.user.id }] } : l,
      ),
    };
    const saveRes = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: candidate,
      baseVersion: version,
    });
    assert.equal(saveRes.status, 200);

    // Sam (member of Side A) MUST see "Rey SideB joined Side A".
    const samNoticesRes = await call(sam, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(samNoticesRes.status, 200);
    const samBody = (await samNoticesRes.json()) as { notices: LaneJoinNotice[] };
    assert.ok(
      samBody.notices.some((n) => n.laneId === laneA.id && n.userId === rey.user.id && n.displayName === 'Rey SideB'),
      'Sam on Side A should see Rey joining Side A',
    );

    // Vic (member of Side B only) MUST NOT see Side A's join notice!
    const vicNoticesRes = await call(vic, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(vicNoticesRes.status, 200);
    const vicBody = (await vicNoticesRes.json()) as { notices: LaneJoinNotice[] };
    assert.equal(
      vicBody.notices.some((n) => n.laneId === laneA.id),
      false,
      'Vic on Side B must NEVER see notices for Side A',
    );

    // Even Ada (project_admin, on Side B only) MUST NOT see Side A's join notice!
    const adaNoticesRes = await call(ada, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(adaNoticesRes.status, 200);
    const adaBody = (await adaNoticesRes.json()) as { notices: LaneJoinNotice[] };
    assert.equal(
      adaBody.notices.some((n) => n.laneId === laneA.id),
      false,
      'Admin not on Side A must NEVER see Side A lane notices',
    );

    // Outsider gets 404.
    const outsiderRes = await call(outsider, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(outsiderRes.status, 404);

    // NotificationSink: Sam (Side A) got a lane_join notification; Vic and Ada (Side B) did NOT.
    const samNotifs = notifications.forUser(sam.user.id).filter((n) => n.kind === 'lane_join');
    assert.equal(samNotifs.length, 1);
    assert.match(samNotifs[0]!.subject, /Rey SideB joined your side/);
    assert.equal(notifications.forUser(vic.user.id).filter((n) => n.kind === 'lane_join').length, 0);
    assert.equal(notifications.forUser(ada.user.id).filter((n) => n.kind === 'lane_join').length, 0);

    // Audit stream recorded `access.changed`.
    const auditEvents = await dbHandle.db
      .selectFrom('events')
      .select(['op_type', 'payload_json'])
      .where('stream_id', '=', fixture.projectId)
      .where('op_type', '=', 'access.changed')
      .execute();
    assert.ok(auditEvents.length >= 1);
  });

  it('previews and audits member role changes and removals', async () => {
    const { ada, vic, fixture, laneB } = await setupTwoSides();

    // Preview upgrading Vic from viewer -> reviewer.
    const rolePreviewRes = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/members/${vic.user.id}/access-preview`,
      { action: 'update_role', role: 'reviewer' },
    );
    assert.equal(rolePreviewRes.status, 200);
    const rolePreview = (await rolePreviewRes.json()) as AccessChangePreview;
    assert.equal(rolePreview.hasAccessChanges, true);
    assert.equal(rolePreview.gains[0]!.reason, 'role_upgraded');

    // Execute role change and verify access.changed audit event.
    const patchRes = await call(ada, 'PATCH', `/api/projects/${fixture.projectId}/members/${vic.user.id}`, {
      role: 'reviewer',
    });
    assert.equal(patchRes.status, 200);

    // Preview removing Vic.
    const removePreviewRes = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/members/${vic.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(removePreviewRes.status, 200);
    const removePreview = (await removePreviewRes.json()) as AccessChangePreview;
    assert.equal(removePreview.hasAccessChanges, true);
    assert.ok(removePreview.losses.some((l) => l.laneId === laneB.id && l.reason === 'removed_from_lane'));

    // Execute removal and verify access.changed audit event.
    const delRes = await call(ada, 'DELETE', `/api/projects/${fixture.projectId}/members/${vic.user.id}`);
    assert.equal(delRes.status, 200);

    const events = await dbHandle.db
      .selectFrom('events')
      .select(['op_type', 'entity_id', 'payload_json'])
      .where('stream_id', '=', fixture.projectId)
      .where('op_type', '=', 'access.changed')
      .where('entity_id', '=', vic.user.id)
      .execute();
    assert.equal(events.length, 2);
  });

  it('enforces uniform 404/403 before body validation, foreign IDs, archived projects, and disabled users', async () => {
    const { ada, sam, rey, outsider, fixture, settings } = await setupTwoSides();

    // Non-member with invalid body on member access-preview MUST get 404 (not 400).
    const nonMemberBadBody = await call(
      outsider,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'not_a_real_action' },
    );
    assert.equal(nonMemberBadBody.status, 404);

    // Non-admin member with invalid body on member access-preview MUST get 403 (not 400).
    const nonAdminBadBody = await call(
      rey,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'update_role', role: 'super_admin' },
    );
    assert.equal(nonAdminBadBody.status, 403);

    // Foreign scopeId on /process/access-preview returns 404.
    const foreignProject = await createDocumentFixture(dbHandle.db, outsider.user, []);
    const foreignScopeRes = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/process/access-preview`,
      { scopeId: foreignProject.scopeId, settings },
    );
    assert.equal(foreignScopeRes.status, 404);

    // Foreign userId on /members/:userId/access-preview returns 404.
    const foreignUserRes = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/members/${outsider.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(foreignUserRes.status, 404);

    // Disabled user gets 401 on preview and lane-notices routes.
    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', sam.user.id)
      .execute();
    const disabledProcessPreview = await call(
      sam,
      'POST',
      `/api/projects/${fixture.projectId}/process/access-preview`,
      { settings },
    );
    assert.ok(disabledProcessPreview.status === 401 || disabledProcessPreview.status === 404);
    const disabledMemberPreview = await call(
      sam,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.ok(disabledMemberPreview.status === 401 || disabledMemberPreview.status === 404);
    const disabledNotices = await call(sam, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.ok(disabledNotices.status === 401 || disabledNotices.status === 404);

    // Archived project returns 404 on preview and lane-notices routes even for an active admin.
    await dbHandle.db
      .updateTable('projects')
      .set({ archived_at: new Date() })
      .where('id', '=', fixture.projectId)
      .execute();
    const archivedProcessPreview = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/process/access-preview`,
      { settings },
    );
    assert.equal(archivedProcessPreview.status, 404);
    const archivedMemberPreview = await call(
      ada,
      'POST',
      `/api/projects/${fixture.projectId}/members/${rey.user.id}/access-preview`,
      { action: 'remove' },
    );
    assert.equal(archivedMemberPreview.status, 404);
    const archivedNotices = await call(ada, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(archivedNotices.status, 404);
  });

  it('excludes self-join notices and skips lane.member_joined for invited (non-active) users', async () => {
    const { ada, sam, rey, fixture, version, settings, laneA } = await setupTwoSides();

    // Add an invited (not yet active) user to project_members.
    const invitedUser = await person('Ivy Invited');
    await dbHandle.db
      .insertInto('project_members')
      .values({
        project_id: fixture.projectId,
        user_id: invitedUser.user.id,
        party_id: null,
        role: 'reviewer',
        state: 'invited',
      })
      .execute();

    // Add both Rey (active) and Ivy (invited) to Side A.
    const candidate: ProcessSettings = {
      ...settings,
      lanes: settings.lanes.map((l) =>
        l.id === laneA.id
          ? { ...l, members: [...l.members, { kind: 'user', id: rey.user.id }, { kind: 'user', id: invitedUser.user.id }] }
          : l,
      ),
    };
    const saveRes = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: candidate,
      baseVersion: version,
    });
    assert.equal(saveRes.status, 200);

    // Rey MUST NOT see their own self-join notice on GET /lane-notices.
    const reyNoticesRes = await call(rey, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(reyNoticesRes.status, 200);
    const reyBody = (await reyNoticesRes.json()) as { notices: LaneJoinNotice[] };
    assert.equal(
      reyBody.notices.some((n) => n.userId === rey.user.id),
      false,
      'joined user must not see their own self-join notice',
    );

    // Sam DOES see Rey joining, and does NOT see Ivy (invited, non-active).
    const samNoticesRes = await call(sam, 'GET', `/api/projects/${fixture.projectId}/lane-notices`);
    assert.equal(samNoticesRes.status, 200);
    const samBody = (await samNoticesRes.json()) as { notices: LaneJoinNotice[] };
    assert.equal(samBody.notices.some((n) => n.userId === rey.user.id), true);
    assert.equal(samBody.notices.some((n) => n.userId === invitedUser.user.id), false);

    // No lane.member_joined event or notification for the invited user.
    const ivyEvents = await dbHandle.db
      .selectFrom('events')
      .select('op_id')
      .where('stream_id', '=', fixture.projectId)
      .where('op_type', '=', 'lane.member_joined')
      .where('entity_id', '=', invitedUser.user.id)
      .execute();
    assert.equal(ivyEvents.length, 0);
  });

  it('acceptInvite emits lane.member_joined and notifies direct, party, and group lane members only', async () => {
    const ada = await person('Ada Admin');
    const partyMember = await person('Pat Party');
    const groupMember = await person('Gail Group');
    const dualMember = await person('Dan Dual');
    const disabledMember = await person('Del Disabled');
    const otherLaneMember = await person('Ollie Other');

    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: partyMember.user.id, role: 'reviewer' },
      { userId: groupMember.user.id, role: 'reviewer' },
      { userId: dualMember.user.id, role: 'reviewer' },
      { userId: disabledMember.user.id, role: 'reviewer' },
      { userId: otherLaneMember.user.id, role: 'reviewer' },
    ]);

    // Default scope has 1 lane; get its ID.
    const defaultLane = await dbHandle.db
      .selectFrom('lanes')
      .select(['id', 'name'])
      .where('scope_id', '=', fixture.scopeId)
      .executeTakeFirstOrThrow();

    // Create a party and a group in this project.
    const partyId = randomUUID();
    const groupId = randomUUID();
    await dbHandle.db
      .insertInto('parties')
      .values({ id: partyId, project_id: fixture.projectId, name: 'Northbridge Firm', contract_role: 'lead' })
      .execute();
    await dbHandle.db
      .insertInto('groups')
      .values({ id: groupId, project_id: fixture.projectId, name: 'Structures Team', party_id: null })
      .execute();

    // Assign party_id to partyMember, dualMember, and disabledMember.
    await dbHandle.db
      .updateTable('project_members')
      .set({ party_id: partyId })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', 'in', [partyMember.user.id, dualMember.user.id, disabledMember.user.id])
      .execute();

    // Disable disabledMember.
    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', disabledMember.user.id)
      .execute();

    // Add groupMember to groupId.
    await dbHandle.db
      .insertInto('group_members')
      .values({ group_id: groupId, user_id: groupMember.user.id })
      .execute();

    // Clear fixture-seeded direct memberships on defaultLane except Ada so partyMember,
    // groupMember, and otherLaneMember truly test party, group, and cross-lane isolation.
    await dbHandle.db
      .deleteFrom('lane_members')
      .where('lane_id', '=', defaultLane.id)
      .where('subject_id', '!=', ada.user.id)
      .execute();

    // Configure defaultLane with direct (ada, dualMember), party (partyId), and group (groupId).
    await dbHandle.db
      .insertInto('lane_members')
      .values([
        { lane_id: defaultLane.id, subject_kind: 'user', subject_id: dualMember.user.id },
        { lane_id: defaultLane.id, subject_kind: 'party', subject_id: partyId },
        { lane_id: defaultLane.id, subject_kind: 'group', subject_id: groupId },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    // Create a second scope + lane for otherLaneMember so they are in the project but on a different lane.
    const otherScopeId = randomUUID();
    const otherLaneId = randomUUID();
    await dbHandle.db
      .insertInto('scopes')
      .values({
        id: otherScopeId,
        project_id: fixture.projectId,
        kind: 'session',
        name: 'Other Session',
        parent_review_id: null,
        document_set_id: null,
        session_state: 'open',
      })
      .execute();
    await dbHandle.db
      .insertInto('lanes')
      .values({
        id: otherLaneId,
        project_id: fixture.projectId,
        scope_id: otherScopeId,
        name: 'Other Side',
        position: 0,
      })
      .execute();
    await dbHandle.db
      .insertInto('lane_members')
      .values({ lane_id: otherLaneId, subject_kind: 'user', subject_id: otherLaneMember.user.id })
      .execute();

    // Create an invite targeting fixture.scopeId and accept it as a brand-new user.
    const created = await createInvite(dbHandle.db, {
      email: 'nora.invitee@example.test',
      name: 'Nora Invitee',
      projectId: fixture.projectId,
      scopeId: fixture.scopeId,
      projectRole: 'reviewer',
      createdBy: ada.user.id,
    });
    notifications.clear();

    const acceptRes = await call(null, 'POST', `/api/invites/${created.token}/accept`, {
      email: 'nora.invitee@example.test',
      name: 'Nora Invitee',
      password: PASSWORD,
    });
    assert.equal(acceptRes.status, 200);
    const acceptBody = (await acceptRes.json()) as { ok: true; user: UserProfile };
    const noraCookie = (acceptRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const nora: Person = { user: acceptBody.user, cookie: noraCookie };

    // Direct (ada), party (partyMember), group (groupMember), and deduplicated dualMember each get 1 notification.
    assert.equal(notifications.forUser(ada.user.id).filter((n) => n.kind === 'lane_join').length, 1);
    assert.equal(notifications.forUser(partyMember.user.id).filter((n) => n.kind === 'lane_join').length, 1);
    assert.equal(notifications.forUser(groupMember.user.id).filter((n) => n.kind === 'lane_join').length, 1);
    assert.equal(notifications.forUser(dualMember.user.id).filter((n) => n.kind === 'lane_join').length, 1);

    // Disabled user, other-lane member, and the joining user themselves get 0 notifications.
    assert.equal(notifications.forUser(disabledMember.user.id).filter((n) => n.kind === 'lane_join').length, 0);
    assert.equal(notifications.forUser(otherLaneMember.user.id).filter((n) => n.kind === 'lane_join').length, 0);
    assert.equal(notifications.forUser(nora.user.id).filter((n) => n.kind === 'lane_join').length, 0);

    // Lane notices: partyMember and groupMember see Nora; otherLaneMember and Nora do NOT.
    const partyNotices = (await (await call(partyMember, 'GET', `/api/projects/${fixture.projectId}/lane-notices`)).json()) as {
      notices: LaneJoinNotice[];
    };
    assert.ok(partyNotices.notices.some((n) => n.userId === nora.user.id && n.laneId === defaultLane.id));

    const groupNotices = (await (await call(groupMember, 'GET', `/api/projects/${fixture.projectId}/lane-notices`)).json()) as {
      notices: LaneJoinNotice[];
    };
    assert.ok(groupNotices.notices.some((n) => n.userId === nora.user.id && n.laneId === defaultLane.id));

    const otherNotices = (await (await call(otherLaneMember, 'GET', `/api/projects/${fixture.projectId}/lane-notices`)).json()) as {
      notices: LaneJoinNotice[];
    };
    assert.equal(otherNotices.notices.some((n) => n.userId === nora.user.id), false);

    const noraNotices = (await (await call(nora, 'GET', `/api/projects/${fixture.projectId}/lane-notices`)).json()) as {
      notices: LaneJoinNotice[];
    };
    assert.equal(noraNotices.notices.some((n) => n.userId === nora.user.id), false);
  });
});
