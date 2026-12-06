import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { DEFAULT_STATUSES } from '@nb/policy';
import {
  computeMemberAccessPreview,
  computeProcessAccessPreview,
  type AccessChangePreview,
  type LaneJoinNotice,
} from './accessPreview.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';
import type { ProcessDirectory, ProcessSettings, ScopeIdentity } from './processSettings.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';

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
    blobDir = await mkdtemp(join(tmpdir(), 'rc-access-preview-blobs-'));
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
});
