import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { resolveProjectAccess, statusRules } from './documentAccess.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-pass-246810';

interface Person {
  user: UserProfile;
  cookie: string;
}

const actor = (userId: string, partyId: string | null = null) => ({ userId, partyId, groupId: null });

describe('open process ("Everyone sees everything") (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-open-process-blobs-');
  });

  after(async () => {
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions, parties CASCADE',
    );
    config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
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

  async function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        origin: baseUrl,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function createMarkupAndIssue(args: {
    projectId: string;
    documentId: string;
    scopeId: string;
    revisionId: string;
    pageId: string;
    by: ReturnType<typeof actor>;
    comment: string;
    title: string;
  }): Promise<{ markupId: string; issueId: string }> {
    const markupId = randomUUID();
    const placementId = randomUUID();
    const issueId = randomUUID();
    const batchId = `b-${randomUUID()}`;

    const docRes = await server.pipeline.submitBatch(
      [
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: args.documentId,
          type: 'markup.create',
          entityId: markupId,
          payload: {
            scopeId: args.scopeId,
            type: 'cloud',
            content: { subject: 'Review', comment: args.comment, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
          },
        },
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: args.documentId,
          type: 'placement.create',
          entityId: placementId,
          payload: {
            markupId,
            revisionId: args.revisionId,
            pageId: args.pageId,
            geometry: { points: [[10, 10], [80, 60]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
        },
      ],
      args.by,
    );
    assert.equal(docRes.ok, true);

    const issueRes = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: args.projectId,
        type: 'issue.create',
        entityId: issueId,
        payload: {
          scopeId: args.scopeId,
          title: args.title,
          markupIds: [markupId],
          status: 'open',
        },
      },
      args.by,
    );
    assert.equal(issueRes.ok, true);

    return { markupId, issueId };
  }

  it('defaults new projects to Everyone sees everything and shares every markup, issue, reply and status across all roles, firms, and later joiners', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const vic = await person('Vic Viewer');
    const nia = await person('Nia Newcomer');

    // Verify POST /api/projects creates a project with preset one_side.
    const createRes = await call(ada, 'POST', '/api/projects', { name: 'Harbour Bridge' });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { project: { id: string } };
    const createdProc = (await (await call(ada, 'GET', `/api/projects/${created.project.id}/process`)).json()) as {
      preset: string;
      derived: { autoReleaseOnCreate: boolean; numberingMode: string };
    };
    assert.equal(createdProc.preset, 'one_side');
    assert.equal(createdProc.derived.autoReleaseOnCreate, true);
    assert.equal(createdProc.derived.numberingMode, 'on_create');

    // Set up a project with a document, 3 initial members (admin, reviewer, viewer) in 3 different firms.
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);

    const partyA = randomUUID();
    const partyB = randomUUID();
    const partyC = randomUUID();
    const partyD = randomUUID();
    await dbHandle.db
      .insertInto('parties')
      .values([
        { id: partyA, project_id: fixture.projectId, name: 'Firm Alpha', contract_role: 'lead' },
        { id: partyB, project_id: fixture.projectId, name: 'Firm Beta', contract_role: 'sub' },
        { id: partyC, project_id: fixture.projectId, name: 'Firm Gamma', contract_role: 'sub' },
        { id: partyD, project_id: fixture.projectId, name: 'Firm Delta', contract_role: 'sub' },
      ])
      .execute();
    await dbHandle.db
      .updateTable('project_members')
      .set({ party_id: partyA })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', '=', ada.user.id)
      .execute();
    await dbHandle.db
      .updateTable('project_members')
      .set({ party_id: partyB })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', '=', rey.user.id)
      .execute();
    await dbHandle.db
      .updateTable('project_members')
      .set({ party_id: partyC })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', '=', vic.user.id)
      .execute();

    // Invite Nia after creation; she should automatically land on the single side.
    const inviteRes = await call(ada, 'POST', `/api/projects/${fixture.projectId}/invites`, {
      email: nia.user.email,
      role: 'reviewer',
    });
    assert.equal(inviteRes.status, 201);
    const { token } = (await inviteRes.json()) as { token: string };
    const acceptRes = await call(nia, 'POST', `/api/invites/${token}/accept`);
    assert.equal(acceptRes.status, 200);
    await dbHandle.db
      .updateTable('project_members')
      .set({ party_id: partyD })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', '=', nia.user.id)
      .execute();

    // Process and workflow overview both report preset: 'one_side'.
    const proc = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as {
      preset: string;
      settings: { lanes: { id: string; members: { kind: string; id: string }[] }[] };
    };
    assert.equal(proc.preset, 'one_side');
    assert.equal(proc.settings.lanes.length, 1);
    assert.ok(proc.settings.lanes[0]!.members.some((m) => m.id === nia.user.id), 'new joiner must be on the single side');

    const workflow = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/workflow/items`)).json()) as {
      preset: string;
    };
    assert.equal(workflow.preset, 'one_side');

    // Ada (Firm A, admin) raises markup + issue #1.
    const item1 = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(ada.user.id, partyA),
      comment: 'Check foundation depth',
      title: 'Foundation depth',
    });

    // Rey (Firm B, reviewer) raises markup + issue #2, replies to #1, and changes #1's status to answered.
    const item2 = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id, partyB),
      comment: 'Verify beam splice',
      title: 'Beam splice',
    });

    const replyId = randomUUID();
    const statusEventId = randomUUID();
    const replyRes = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'response.create',
        entityId: replyId,
        payload: {
          parent: { kind: 'issue', id: item1.issueId },
          inReplyTo: null,
          kind: 'reply',
          body: 'Updated to 1800mm in structural notes',
          answersRev: 1,
        },
      },
      actor(rey.user.id, partyB),
    );
    assert.equal(replyRes.ok, true);

    const statusRes = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: statusEventId,
        payload: {
          issueId: item1.issueId,
          from: 'open',
          to: 'answered',
          note: 'Ready for check',
          revisionSeenId: fixture.revisionId,
        },
      },
      actor(rey.user.id, partyB),
    );
    assert.equal(statusRes.ok, true);

    // Every active member (admin, reviewer, viewer, later joiner — each in a different firm) sees everything at once.
    for (const member of [ada, rey, vic, nia]) {
      const regRes = await call(member, 'GET', `/api/projects/${fixture.projectId}/register`);
      assert.equal(regRes.status, 200, `${member.user.name} should read register`);
      const reg = (await regRes.json()) as {
        entries: { markupId: string; issueId: string; issueNumber: number | null; statusId: string; replies: { id: string }[] }[];
      };
      assert.equal(reg.entries.length, 2, `${member.user.name} should see both entries`);
      const e1 = reg.entries.find((e) => e.issueId === item1.issueId);
      const e2 = reg.entries.find((e) => e.issueId === item2.issueId);
      assert.ok(e1 && e2, `${member.user.name} should see both issues`);
      assert.equal(typeof e1.issueNumber, 'number');
      assert.equal(typeof e2.issueNumber, 'number');
      assert.equal(e1.statusId, 'answered', `${member.user.name} should see status change`);
      assert.deepEqual(
        e1.replies.map((r) => r.id),
        [replyId],
        `${member.user.name} should see reply`,
      );

      const snapRes = await call(
        member,
        'GET',
        `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`,
      );
      assert.equal(snapRes.status, 200);
      const snap = (await snapRes.json()) as { state: { markups: Record<string, unknown> } };
      assert.deepEqual(
        Object.keys(snap.state.markups).sort(),
        [item1.markupId, item2.markupId].sort(),
        `${member.user.name} should see both markups in snapshot`,
      );
    }
  });

  it('reports preset custom for a 1-side project with separated firms or private drafts', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: rey.user.id, role: 'reviewer' }]);

    const partyA = randomUUID();
    const partyB = randomUUID();
    await dbHandle.db
      .insertInto('parties')
      .values([
        { id: partyA, project_id: fixture.projectId, name: 'Lead Co', contract_role: 'lead' },
        { id: partyB, project_id: fixture.projectId, name: 'Sub Co', contract_role: 'sub' },
      ])
      .execute();

    const current = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as {
      version: string;
      settings: { lanes: Record<string, unknown>[]; gates: unknown[]; defaultDraftVisibility: string; closing: unknown; tickClosesIssue: boolean; allowAmendmentWhileOpen: boolean };
    };

    // Separate firms on the single side -> must report 'custom', not 'one_side'.
    const separatedSettings = {
      ...current.settings,
      lanes: [{ ...current.settings.lanes[0]!, partyVisibility: { mode: 'separated', leadPartyId: partyA } }],
    };
    const saveSep = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: separatedSettings,
      baseVersion: current.version,
    });
    assert.equal(saveSep.status, 200);
    const afterSep = (await saveSep.json()) as { preset: string; version: string };
    assert.equal(afterSep.preset, 'custom');

    const wfSep = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/workflow/items`)).json()) as { preset: string };
    assert.equal(wfSep.preset, 'custom');

    // Switch back to open firms, but keep drafts private -> still 'custom'.
    const privateSettings = {
      ...current.settings,
      defaultDraftVisibility: 'private',
      lanes: [{ ...current.settings.lanes[0]!, defaultDraftVisibility: 'private', partyVisibility: { mode: 'open' } }],
    };
    const savePriv = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: privateSettings,
      baseVersion: afterSep.version,
    });
    assert.equal(savePriv.status, 200);
    const afterPriv = (await savePriv.json()) as { preset: string };
    assert.equal(afterPriv.preset, 'custom');
  });

  it('warns before switching a 2-side project with private drafts and submitted items to one_side, and does not silently reveal existing private drafts', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const cal = await person('Cal Client');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: cal.user.id, role: 'reviewer' },
    ]);

    // Configure 2 sides: Client (Ada + Rey, index 0 — kept by one_side), Firm (Cal, index 1 — empty),
    // with Client -> Firm requiring a check by Ada.
    const initial = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as { version: string };
    const twoPreset = (await (await call(ada, 'POST', `/api/projects/${fixture.projectId}/process/validate`, { preset: 'two_sides' })).json()) as {
      settings: {
        lanes: { id: string; name: string; members: { kind: string; id: string }[] }[];
        gates: { id: string; fromLaneId: string; toLaneIds: string[]; requiresCheck: boolean; checkers?: { kind: string; id: string }[] }[];
      };
    };
    const client = twoPreset.settings.lanes.find((l) => l.name === 'Client')!;
    const firm = twoPreset.settings.lanes.find((l) => l.name === 'Firm')!;
    client.members = [
      { kind: 'user', id: ada.user.id },
      { kind: 'user', id: rey.user.id },
    ];
    firm.members = [{ kind: 'user', id: cal.user.id }];
    const clientOutGate = twoPreset.settings.gates.find((g) => g.fromLaneId === client.id)!;
    clientOutGate.requiresCheck = true;
    clientOutGate.checkers = [{ kind: 'user', id: ada.user.id }];

    const saveTwo = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: twoPreset.settings,
      baseVersion: initial.version,
    });
    assert.equal(saveTwo.status, 200);
    const twoSaved = (await saveTwo.json()) as { version: string; preset: string };
    assert.equal(twoSaved.preset, 'two_sides');

    // Rey creates two private drafts on Firm and submits the second one for checking.
    const privateDraft = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id),
      comment: 'Private draft note',
      title: 'Private draft issue',
    });
    const submittedDraft = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id),
      comment: 'Submitted draft note',
      title: 'Submitted draft issue',
    });

    const submitRes = await call(rey, 'POST', `/api/projects/${fixture.projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: submittedDraft.issueId }],
    });
    assert.equal(submitRes.status, 200);

    // Cal (Client) cannot see Rey's private drafts before the switch.
    const calBefore = (await (await call(cal, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { issueId: string }[];
    };
    assert.equal(calBefore.entries.length, 0);

    // Validating a switch to one_side must warn about both existing private drafts and submitted items.
    const valOne = await call(ada, 'POST', `/api/projects/${fixture.projectId}/process/validate`, { preset: 'one_side' });
    assert.equal(valOne.status, 200);
    const valBody = (await valOne.json()) as {
      ok: boolean;
      preset: string;
      settings: unknown;
      issues: { severity: string; code: string }[];
    };
    assert.equal(valBody.ok, true);
    assert.equal(valBody.preset, 'one_side');
    const warnCodes = valBody.issues.filter((i) => i.severity === 'warning').map((i) => i.code);
    assert.ok(warnCodes.includes('existing_private_drafts_stay_hidden'), `expected private drafts warning, got ${warnCodes.join(', ')}`);
    assert.ok(warnCodes.includes('existing_items_waiting_for_check'), `expected waiting-for-check warning, got ${warnCodes.join(', ')}`);

    // Save the switch to one_side.
    const saveOne = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: valBody.settings,
      baseVersion: twoSaved.version,
    });
    assert.equal(saveOne.status, 200);
    const oneSaved = (await saveOne.json()) as { preset: string };
    assert.equal(oneSaved.preset, 'one_side');

    // Existing private drafts must NOT be silently revealed to Cal.
    const calAfterSwitch = (await (await call(cal, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { issueId: string }[];
    };
    assert.equal(
      calAfterSwitch.entries.some((e) => e.issueId === privateDraft.issueId),
      false,
      'existing private draft must stay hidden from Cal',
    );

    // New items created after switching to one_side are immediately visible to everyone, including Cal.
    const newItem = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id),
      comment: 'New shared comment after switch',
      title: 'Shared after switch',
    });
    const calAfterNew = (await (await call(cal, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { issueId: string }[];
    };
    assert.ok(
      calAfterNew.entries.some((e) => e.issueId === newItem.issueId),
      'new item created after switching to one_side must be immediately visible to Cal',
    );
  });

  it('lets every admin and reviewer close and reopen on Everyone sees everything, never a viewer even if named on the side or closer list, and keeps preset one_side when closing changes', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const vic = await person('Vic Viewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);

    const item = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(ada.user.id),
      comment: 'Confirm stair nosing detail',
      title: 'Stair nosing',
    });

    // Reviewer can close an issue raised by Admin, and reopen it.
    const reyClose = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: randomUUID(),
        payload: { issueId: item.issueId, from: 'open', to: 'closed', note: 'Resolved', revisionSeenId: fixture.revisionId },
      },
      actor(rey.user.id),
    );
    assert.equal(reyClose.ok, true, 'reviewer must be able to close on a new one_side project');

    const reyReopen = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: randomUUID(),
        payload: { issueId: item.issueId, from: 'closed', to: 'open', note: 'Needs re-check', revisionSeenId: fixture.revisionId },
      },
      actor(rey.user.id),
    );
    assert.equal(reyReopen.ok, true, 'reviewer must be able to reopen on a new one_side project');

    // Viewer cannot close under the default rule.
    const vicCloseDefault = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: randomUUID(),
        payload: { issueId: item.issueId, from: 'open', to: 'closed', note: 'Viewer attempt', revisionSeenId: fixture.revisionId },
      },
      actor(vic.user.id),
    );
    assert.equal(vicCloseDefault.ok, false, 'viewer must not close under default one_side closing rule');

    // Even if an admin changes closing to "Anyone on Team" (lane) OR explicitly names the viewer,
    // the server must still refuse the viewer. And changing closing must keep preset === 'one_side'.
    const proc = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as {
      version: string;
      settings: { lanes: { id: string }[]; gates: unknown[]; defaultDraftVisibility: string; tickClosesIssue: boolean; allowAmendmentWhileOpen: boolean; closing: { allowedClosers: unknown[] } };
    };
    const laneId = proc.settings.lanes[0]!.id;
    const laneCloserSave = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: {
        ...proc.settings,
        closing: { allowedClosers: [{ kind: 'lane', id: laneId }, { kind: 'user', id: vic.user.id }] },
      },
      baseVersion: proc.version,
    });
    assert.equal(laneCloserSave.status, 200);
    const afterLaneCloser = (await laneCloserSave.json()) as { preset: string; version: string };
    assert.equal(afterLaneCloser.preset, 'one_side', 'changing closing rules must not turn one_side into custom');

    const vicCloseNamed = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: randomUUID(),
        payload: { issueId: item.issueId, from: 'open', to: 'closed', note: 'Viewer attempt 2', revisionSeenId: fixture.revisionId },
      },
      actor(vic.user.id),
    );
    assert.equal(vicCloseNamed.ok, false, 'viewer must not close even when their side or user id is in allowedClosers');

    // Restricting closing to project_admin only (as on an older project) still keeps preset === 'one_side'.
    const adminOnlySave = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: {
        ...proc.settings,
        closing: { allowedClosers: [{ kind: 'role', role: 'project_admin' }] },
      },
      baseVersion: afterLaneCloser.version,
    });
    assert.equal(adminOnlySave.status, 200);
    const afterAdminOnly = (await adminOnlySave.json()) as { preset: string };
    assert.equal(afterAdminOnly.preset, 'one_side');
  });

  it('enforces reviewersMayEditAny across roles for markups, moves, replies, deletes, history wording, and lock-down', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const sam = await person('Sam Second');
    const vic = await person('Vic Viewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: sam.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);

    // New project starts with reviewersMayEditAny: true.
    const proc0 = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as {
      preset: string;
      version: string;
      settings: Record<string, unknown>;
    };
    assert.equal(proc0.preset, 'one_side');
    assert.equal(proc0.settings.reviewersMayEditAny, true);

    // Rey creates a markup, placement, issue, and reply.
    const markupId = randomUUID();
    const placementId = randomUUID();
    const issueId = randomUUID();
    const replyId = randomUUID();
    const batchId = `b-${randomUUID()}`;
    const mk = await server.pipeline.submitBatch(
      [
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'markup.create',
          entityId: markupId,
          payload: {
            scopeId: fixture.scopeId,
            type: 'cloud',
            content: { subject: 'Drainage', comment: 'Original wording from Rey', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
          },
        },
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'placement.create',
          entityId: placementId,
          payload: {
            markupId,
            revisionId: fixture.revisionId,
            pageId: fixture.pageIds[0]!,
            geometry: { points: [[10, 10], [80, 60]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
        },
      ],
      actor(rey.user.id),
    );
    assert.equal(mk.ok, true);
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.projectId,
            type: 'issue.create',
            entityId: issueId,
            payload: { scopeId: fixture.scopeId, title: 'Drainage', markupIds: [markupId], status: 'open' },
          },
          actor(rey.user.id),
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.projectId,
            type: 'response.create',
            entityId: replyId,
            payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Rey reply', answersRev: 1 },
          },
          actor(rey.user.id),
        )
      ).ok,
      true,
    );

    // Viewer cannot edit, move, or delete under open settings.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 0 },
            payload: { set: { comment: 'Viewer edit' } },
          },
          actor(vic.user.id),
        )
      ).ok,
      false,
    );

    // Second reviewer (Sam) CAN reword, move, edit reply, delete, and restore Rey's items!
    const samEdit = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.documentId,
        type: 'markup.patch',
        entityId: markupId,
        basedOn: { comment: 0 },
        payload: { set: { comment: 'Reworded by Sam' } },
      },
      actor(sam.user.id),
    );
    assert.equal(samEdit.ok, true, 'reviewer must be able to reword another reviewer markup when open');

    const samMove = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.documentId,
        type: 'placement.patch',
        entityId: placementId,
        basedOn: { geometry: 0 },
        payload: { geometry: { points: [[20, 20], [90, 70]] } },
      },
      actor(sam.user.id),
    );
    assert.equal(samMove.ok, true, 'reviewer must be able to move another reviewer markup when open');

    const samReplyEdit = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'response.patch',
        entityId: replyId,
        basedOn: { body: 0 },
        payload: { body: 'Rey reply edited by Sam' },
      },
      actor(sam.user.id),
    );
    assert.equal(samReplyEdit.ok, true, 'reviewer must be able to edit another reviewer reply when open');

    // Original author stays Rey; register shows modifiedByName: Sam Second; history shows before/after wording.
    const reg = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { markupId: string; authorName: string; modifiedByName?: string | null; comment: string }[];
    };
    const entry = reg.entries.find((e) => e.markupId === markupId)!;
    assert.equal(entry.authorName, 'Rey Reviewer');
    assert.equal(entry.modifiedByName, 'Sam Second');
    assert.equal(entry.comment, 'Reworded by Sam');

    // Sam deletes and restores Rey's markup; history captures earlier wording on both patch and delete.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          { schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, type: 'markup.delete', entityId: markupId, payload: {} },
          actor(sam.user.id),
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          { schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, type: 'markup.restore', entityId: markupId, payload: {} },
          actor(sam.user.id),
        )
      ).ok,
      true,
    );

    const hist = (await (
      await call(ada, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history?markupId=${markupId}`)
    ).json()) as { entries: { type: string; actor: { name: string | null }; detail: { before?: string; after?: string } }[] };
    const patchEntry = hist.entries.find((e) => e.type === 'markup.patch');
    assert.equal(patchEntry?.actor.name, 'Sam Second');
    assert.equal(patchEntry?.detail.before, 'Original wording from Rey');
    assert.equal(patchEntry?.detail.after, 'Reworded by Sam');
    const delEntry = hist.entries.find((e) => e.type === 'markup.delete');
    assert.equal(delEntry?.actor.name, 'Sam Second');
    assert.equal(delEntry?.detail.before, 'Reworded by Sam');

    // Admin locks down reviewersMayEditAny: false -> preset stays 'one_side', and Sam is now refused!
    const lockRes = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: { ...proc0.settings, reviewersMayEditAny: false },
      baseVersion: proc0.version,
    });
    assert.equal(lockRes.status, 200);
    const locked = (await lockRes.json()) as { preset: string; settings: { reviewersMayEditAny: boolean } };
    assert.equal(locked.preset, 'one_side');
    assert.equal(locked.settings.reviewersMayEditAny, false);

    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 1 },
            payload: { set: { comment: 'Blocked edit' } },
          },
          actor(sam.user.id),
        )
      ).ok,
      false,
      'reviewer must be refused after admin locks down reviewersMayEditAny',
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          { schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, type: 'markup.delete', entityId: markupId, payload: {} },
          actor(sam.user.id),
        )
      ).ok,
      false,
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.projectId,
            type: 'response.patch',
            entityId: replyId,
            basedOn: { body: 1 },
            payload: { body: 'Blocked reply edit' },
          },
          actor(sam.user.id),
        )
      ).ok,
      false,
    );

    // Admin can still edit anyone's, and Rey can still edit their own.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 1 },
            payload: { set: { comment: 'Admin edit after lockdown' } },
          },
          actor(ada.user.id),
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 2 },
            payload: { set: { comment: 'Author own edit after lockdown' } },
          },
          actor(rey.user.id),
        )
      ).ok,
      true,
    );
  });

  it('with "Only the author", nobody else rewords, moves, restyles or deletes, admins included', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const sam = await person('Sam Second');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: sam.user.id, role: 'reviewer' },
    ]);
    const path = `/api/projects/${fixture.projectId}/process`;
    const read = async () => (await (await call(ada, 'GET', path)).json()) as { version: string; settings: Record<string, unknown> };
    const save = async (change: Record<string, unknown>) => {
      const view = await read();
      const res = await call(ada, 'PUT', path, { settings: { ...view.settings, ...change }, baseVersion: view.version });
      assert.equal(res.status, 200);
      return ((await res.json()) as { settings: { reviewersMayEditAny: boolean; onlyAuthorMayEdit: boolean } }).settings;
    };

    const markupId = randomUUID();
    const placementId = randomUUID();
    const issueId = randomUUID();
    const replyId = randomUUID();
    const batchId = `b-${randomUUID()}`;
    const send = (op: Record<string, unknown>, who: Person) =>
      server.pipeline.submitOperation({ schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), ...op } as unknown as Operation, actor(who.user.id));
    const made = await server.pipeline.submitBatch(
      [
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'markup.create',
          entityId: markupId,
          payload: { scopeId: fixture.scopeId, type: 'cloud', content: { comment: 'As Rey wrote it', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } } },
        },
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'placement.create',
          entityId: placementId,
          payload: {
            markupId,
            revisionId: fixture.revisionId,
            pageId: fixture.pageIds[0]!,
            geometry: { points: [[10, 10], [80, 60]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
        },
      ],
      actor(rey.user.id),
    );
    assert.equal(made.ok, true, JSON.stringify(made));
    const issue = { streamId: fixture.projectId, type: 'issue.create', entityId: issueId, payload: { scopeId: fixture.scopeId, title: 'Drainage', markupIds: [markupId], status: 'open' } };
    assert.equal((await send(issue, rey)).ok, true);
    const reply = { streamId: fixture.projectId, type: 'response.create', entityId: replyId, payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Rey reply', answersRev: 1 } };
    assert.equal((await send(reply, rey)).ok, true);

    const saved = await save({ onlyAuthorMayEdit: true, reviewersMayEditAny: true });
    assert.equal(saved.onlyAuthorMayEdit, true);
    assert.equal(saved.reviewersMayEditAny, false, 'the two choices exclude each other');
    assert.equal((await read()).settings.onlyAuthorMayEdit, true);
    for (const who of [ada, sam]) {
      const access = await resolveProjectAccess(dbHandle.db, who.user.id, fixture.projectId);
      assert.equal(statusRules(access!).editAny, false);
      assert.equal(statusRules(access!).changeStatus, true);
    }

    const changes = [
      { streamId: fixture.documentId, type: 'markup.patch', entityId: markupId, basedOn: { comment: 0 }, payload: { set: { comment: 'Reworded' } } },
      { streamId: fixture.documentId, type: 'markup.patch', entityId: markupId, basedOn: { style: 0 }, payload: { set: { style: { stroke: '#000000', fill: null, width: 3, opacity: 1 } } } },
      { streamId: fixture.documentId, type: 'placement.patch', entityId: placementId, basedOn: { geometry: 0 }, payload: { geometry: { points: [[20, 20], [90, 70]] } } },
      { streamId: fixture.projectId, type: 'response.patch', entityId: replyId, basedOn: { body: 0 }, payload: { body: 'Reworded reply' } },
      { streamId: fixture.projectId, type: 'response.delete', entityId: replyId, payload: {} },
      { streamId: fixture.documentId, type: 'markup.delete', entityId: markupId, payload: {} },
    ];
    for (const who of [ada, sam]) {
      for (const change of changes) {
        const ack = await send(change, who);
        assert.equal(ack.ok ? 'accepted' : ack.rejection.code, 'forbidden', `${who.user.name} ${change.type} ${JSON.stringify(ack)}`);
      }
      // Replying, ticking and statuses keep their own rules.
      const answer = { streamId: fixture.projectId, type: 'response.create', entityId: randomUUID(), payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Noted', answersRev: 1 } };
      assert.equal((await send(answer, who)).ok, true, `${who.user.name} reply`);
    }
    const tick = { streamId: fixture.projectId, type: 'issue.patch', entityId: issueId, basedOn: { checked: 0 }, payload: { checked: true } };
    const ticked = await send(tick, ada);
    assert.equal(ticked.ok, true, JSON.stringify(ticked));

    // The author still can.
    for (const change of changes) {
      const ack = await send(change, rey);
      assert.equal(ack.ok, true, `author ${change.type} ${JSON.stringify(ack)}`);
    }

    // Admins can still change the setting itself.
    const back = await save({ onlyAuthorMayEdit: false, reviewersMayEditAny: true });
    assert.deepEqual([back.onlyAuthorMayEdit, back.reviewersMayEditAny], [false, true]);
    assert.equal(statusRules((await resolveProjectAccess(dbHandle.db, sam.user.id, fixture.projectId))!).editAny, true);
  });

  it('lets reviewers change each other’s comments only while the project has one side', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const sam = await person('Sam Second');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: sam.user.id, role: 'reviewer' },
    ]);
    const markupId = randomUUID();
    const made = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: { subject: 'Drainage', comment: 'As Rey wrote it', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
        },
      },
      actor(rey.user.id),
    );
    assert.equal(made.ok, true);
    const reword = (comment: string, basedOn: number) =>
      server.pipeline.submitOperation(
        {
          schemaVersion: PROTOCOL_VERSION,
          opId: randomUUID(),
          streamId: fixture.documentId,
          type: 'markup.patch',
          entityId: markupId,
          basedOn: { comment: basedOn },
          payload: { set: { comment } },
        },
        actor(sam.user.id),
      );
    const first = await reword('Reworded with one side', 0);
    assert.equal(first.ok, true, JSON.stringify(first));

    // A second side, with the stored setting left on as an older save could leave it.
    await dbHandle.db
      .insertInto('lanes')
      .values({
        id: randomUUID(),
        project_id: fixture.projectId,
        scope_id: fixture.scopeId,
        name: 'Client',
        position: 1,
        default_draft_visibility: 'lane',
        party_visibility_mode: 'open',
        lead_party_id: null,
      })
      .execute();
    await dbHandle.db.updateTable('scopes').set({ reviewers_may_edit_any: true }).where('id', '=', fixture.scopeId).execute();
    assert.equal((await reword('Reworded with two sides', 1)).ok, false);
  });

  it('counts the sides of the review the access is for, not of every review in the project', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const uma = await person('Uma Session');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: rey.user.id, role: 'reviewer' }]);
    await dbHandle.db.insertInto('project_members').values({ project_id: fixture.projectId, user_id: uma.user.id, role: 'reviewer', state: 'active' }).execute();
    const sessionId = randomUUID();
    await dbHandle.db
      .insertInto('scopes')
      .values({
        id: sessionId,
        project_id: fixture.projectId,
        kind: 'session',
        parent_review_id: null,
        document_set_id: null,
        name: 'Site walk',
        default_draft_visibility: 'lane',
        auto_release_on_create: true,
        numbering_mode: 'on_create',
        tick_closes_issue: false,
        allow_amendment_while_open: true,
        reviewers_may_edit_any: true,
        closing_json: JSON.stringify({ allowedClosers: [] }),
        session_state: 'open',
        created_at: new Date(Date.now() + 60_000),
      })
      .execute();
    const addSide = async (name: string, position: number) => {
      const id = randomUUID();
      await dbHandle.db
        .insertInto('lanes')
        .values({ id, project_id: fixture.projectId, scope_id: sessionId, name, position, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
        .execute();
      return id;
    };
    const team = await addSide('Team', 0);
    await dbHandle.db.insertInto('lane_members').values({ lane_id: team, subject_kind: 'user', subject_id: uma.user.id }).execute();
    const mayEditAny = async (who: Person) => {
      const access = await resolveProjectAccess(dbHandle.db, who.user.id, fixture.projectId);
      return [access!.scopeId, access!.reviewersMayEditAny];
    };
    // One side in the project's review, one in the session: each has one.
    assert.deepEqual(await mayEditAny(rey), [fixture.scopeId, true]);
    assert.deepEqual(await mayEditAny(uma), [sessionId, true]);
    // The session gets a second side; the review still has one.
    await addSide('Visitors', 1);
    assert.deepEqual(await mayEditAny(rey), [fixture.scopeId, true]);
    assert.deepEqual(await mayEditAny(uma), [sessionId, false]);
  });

  it('never leaks earlier draft/checker wording in History or wordingModifiedBy across sides or separated firms, and only sets wordingModifiedBy on wording edits', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const nia = await person('Nia SeparateFirm');
    const cal = await person('Cal Client');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: nia.user.id, role: 'reviewer' },
      { userId: cal.user.id, role: 'reviewer' },
    ]);

    // Put Rey and Nia in different sub firms on Firm (separated party visibility), Ada in Lead firm, Cal on Client.
    const leadParty = randomUUID();
    const subParty1 = randomUUID();
    const subParty2 = randomUUID();
    await dbHandle.db
      .insertInto('parties')
      .values([
        { id: leadParty, project_id: fixture.projectId, name: 'Lead Firm', contract_role: 'lead' },
        { id: subParty1, project_id: fixture.projectId, name: 'Sub Firm One', contract_role: 'sub' },
        { id: subParty2, project_id: fixture.projectId, name: 'Sub Firm Two', contract_role: 'sub' },
      ])
      .execute();
    await dbHandle.db.updateTable('project_members').set({ party_id: leadParty }).where('project_id', '=', fixture.projectId).where('user_id', '=', ada.user.id).execute();
    await dbHandle.db.updateTable('project_members').set({ party_id: subParty1 }).where('project_id', '=', fixture.projectId).where('user_id', '=', rey.user.id).execute();
    await dbHandle.db.updateTable('project_members').set({ party_id: subParty2 }).where('project_id', '=', fixture.projectId).where('user_id', '=', nia.user.id).execute();

    // Configure 2 sides: Client (Ada + Rey + Nia, separated firms) -> Firm (Cal), with checking by Ada.
    const initial = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as { version: string };
    const twoPreset = (await (await call(ada, 'POST', `/api/projects/${fixture.projectId}/process/validate`, { preset: 'two_sides' })).json()) as {
      settings: {
        lanes: { id: string; name: string; members: { kind: string; id: string }[]; partyVisibility?: unknown }[];
        gates: { id: string; fromLaneId: string; toLaneIds: string[]; requiresCheck: boolean; checkers?: { kind: string; id: string }[] }[];
      };
    };
    const client = twoPreset.settings.lanes.find((l) => l.name === 'Client')!;
    const firm = twoPreset.settings.lanes.find((l) => l.name === 'Firm')!;
    client.members = [
      { kind: 'user', id: ada.user.id },
      { kind: 'user', id: rey.user.id },
      { kind: 'user', id: nia.user.id },
    ];
    client.partyVisibility = { mode: 'separated', leadPartyId: leadParty };
    firm.members = [{ kind: 'user', id: cal.user.id }];
    const clientToFirm = twoPreset.settings.gates.find((g) => g.fromLaneId === client.id)!;
    clientToFirm.requiresCheck = true;
    clientToFirm.checkers = [{ kind: 'user', id: ada.user.id }];
    (clientToFirm as Record<string, unknown>).checkerPowers = {
      approve: true,
      addNotes: true,
      return: true,
      editWording: true,
      delete: true,
      originatorSeesEdits: false,
      originatorMayOverride: { return: false, edit: false, delete: false },
    };

    const saveTwo = await call(ada, 'PUT', `/api/projects/${fixture.projectId}/process`, {
      settings: twoPreset.settings,
      baseVersion: initial.version,
    });
    assert.equal(saveTwo.status, 200);
    const savedTwo = (await saveTwo.json()) as {
      settings: {
        lanes: { id: string; name: string }[];
        gates: { id: string; fromLaneId: string }[];
      };
    };
    const savedClient = savedTwo.settings.lanes.find((l) => l.name === 'Client')!;
    const savedFirm = savedTwo.settings.lanes.find((l) => l.name === 'Firm')!;
    const savedClientToFirm = savedTwo.settings.gates.find((g) => g.fromLaneId === savedClient.id)!;

    // Rey creates a private draft (rev 1), rewords it (rev 2), submits; checker (Ada) rewords (rev 3) before release.
    const markupId = randomUUID();
    const placementId = randomUUID();
    const issueId = randomUUID();
    const draftBatchId = `b-${randomUUID()}`;
    assert.equal(
      (
        await server.pipeline.submitBatch(
          [
            {
              schemaVersion: PROTOCOL_VERSION,
              opId: randomUUID(),
              batchId: draftBatchId,
              batchSize: 2,
              streamId: fixture.documentId,
              type: 'markup.create',
              entityId: markupId,
              payload: {
                scopeId: fixture.scopeId,
                type: 'cloud',
                content: { subject: 'Secret', comment: 'CANARY_PRIVATE_DRAFT_V1', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
              },
            },
            {
              schemaVersion: PROTOCOL_VERSION,
              opId: randomUUID(),
              batchId: draftBatchId,
              batchSize: 2,
              streamId: fixture.documentId,
              type: 'placement.create',
              entityId: placementId,
              payload: {
                markupId,
                revisionId: fixture.revisionId,
                pageId: fixture.pageIds[0]!,
                geometry: { points: [[10, 10], [80, 60]] },
                method: 'original',
                state: 'confirmed',
                confidence: 1,
              },
            },
          ],
          actor(rey.user.id, subParty1),
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.projectId,
            type: 'issue.create',
            entityId: issueId,
            payload: { scopeId: fixture.scopeId, title: 'Issue', markupIds: [markupId], status: 'open' },
          },
          actor(rey.user.id, subParty1),
        )
      ).ok,
      true,
    );

    // Rev 2: Rey rewords draft.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 0 },
            payload: { set: { comment: 'CANARY_AUTHOR_REWORD_V2' } },
          },
          actor(rey.user.id, subParty1),
        )
      ).ok,
      true,
    );

    // Submit; checker (Ada) rewords markup (rev 3) via /checking/edit, approves, and releases to Firm.
    assert.equal(
      (await call(rey, 'POST', `/api/projects/${fixture.projectId}/checking/submit`, { items: [{ kind: 'issue', id: issueId }, { kind: 'markup', id: markupId }] })).status,
      200,
    );
    const checkerEditRes = await call(ada, 'POST', `/api/projects/${fixture.projectId}/checking/edit`, {
      itemKind: 'markup',
      itemId: markupId,
      patch: { text: 'CANARY_CHECKER_EDIT_V3' },
      note: 'CANARY_CHECKER_NOTE',
      expectedRev: 2,
    });
    assert.equal(checkerEditRes.status, 200, await checkerEditRes.clone().text());

    // Also create a second unreleased draft by Rey (subParty1) to verify separated firm (Nia, subParty2) sees nothing of it.
    const sub1Draft = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id, subParty1),
      comment: 'CANARY_SUB1_ONLY_V1',
      title: 'Sub1 only',
    });
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: sub1Draft.markupId,
            basedOn: { comment: 0 },
            payload: { set: { comment: 'CANARY_SUB1_ONLY_V2' } },
          },
          actor(rey.user.id, subParty1),
        )
      ).ok,
      true,
    );
    assert.equal(
      (await call(ada, 'POST', `/api/projects/${fixture.projectId}/checking/approve`, { items: [{ kind: 'issue', id: issueId }, { kind: 'markup', id: markupId }] })).status,
      200,
    );
    const relBatch1 = `rel_${randomUUID().replace(/-/g, '')}`;
    const relRes = await call(ada, 'POST', `/api/projects/${fixture.projectId}/releases`, {
      gateId: savedClientToFirm.id,
      targetLaneIds: [savedFirm.id],
      items: [
        { kind: 'issue', id: issueId, expectedRev: 1 },
        { kind: 'markup', id: markupId, expectedRev: 3 },
      ],
      batchId: relBatch1,
    });
    assert.equal(relRes.status, 202, await relRes.clone().text());
    await server.jobRunner.drain();

    // Rev 4: Ada (admin) amends after release, then submits/approves/releases rev 4 to Firm.
    const amendRes = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.documentId,
        type: 'markup.patch',
        entityId: markupId,
        basedOn: { comment: 2 },
        payload: { set: { comment: 'RELEASED_AMENDED_V4' } },
      },
      actor(ada.user.id, leadParty),
    );
    assert.equal(amendRes.ok, true, JSON.stringify(amendRes));
    assert.equal(
      (await call(ada, 'POST', `/api/projects/${fixture.projectId}/checking/submit`, { items: [{ kind: 'markup', id: markupId }] })).status,
      200,
    );
    assert.equal(
      (await call(ada, 'POST', `/api/projects/${fixture.projectId}/checking/approve`, { items: [{ kind: 'markup', id: markupId }] })).status,
      200,
    );
    const relBatch2 = `rel_${randomUUID().replace(/-/g, '')}`;
    const relRes2 = await call(ada, 'POST', `/api/projects/${fixture.projectId}/releases`, {
      gateId: savedClientToFirm.id,
      targetLaneIds: [savedFirm.id],
      items: [{ kind: 'markup', id: markupId, expectedRev: 4 }],
      batchId: relBatch2,
    });
    assert.equal(relRes2.status, 202, await relRes2.clone().text());
    await server.jobRunner.drain();

    // Receiving side (Cal) checks raw JSON of /history, /register, and /snapshot:
    // MUST NOT see CANARY_PRIVATE_DRAFT_V1 or CANARY_AUTHOR_REWORD_V2, and MUST NOT see wordingModifiedBy / modifiedByName from Firm!
    const calHistText = await (await call(cal, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.equal(calHistText.includes('CANARY_PRIVATE_DRAFT_V1'), false, 'receiving side must never see pre-release draft wording in raw history');
    assert.equal(calHistText.includes('CANARY_AUTHOR_REWORD_V2'), false, 'receiving side must never see pre-release author reword in raw history');

    const calSnapText = await (
      await call(cal, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`)
    ).text();
    assert.equal(calSnapText.includes('CANARY_PRIVATE_DRAFT_V1'), false);
    assert.equal(calSnapText.includes('CANARY_AUTHOR_REWORD_V2'), false);
    assert.equal(calSnapText.includes('wordingModifiedBy'), false, 'receiving side must not receive wordingModifiedBy in snapshot');

    const calRegRes = await call(cal, 'GET', `/api/projects/${fixture.projectId}/register`);
    const calRegText = await calRegRes.text();
    assert.equal(calRegText.includes('CANARY_PRIVATE_DRAFT_V1'), false);
    assert.equal(calRegText.includes('CANARY_AUTHOR_REWORD_V2'), false);
    assert.equal(calRegText.includes('modifiedByName'), false, 'receiving side must not receive modifiedByName in register');

    // Author's side (Rey) sees their own history entries; Lead (Ada) sees full Firm-side history.
    const adaHistText = await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.ok(adaHistText.includes('RELEASED_AMENDED_V4'), 'lead on author side sees amended wording in history');
    const reyHistText = await (await call(rey, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.ok(reyHistText.includes('CANARY_AUTHOR_REWORD_V2'), 'author sees their own wording in history');

    // Separated firm (Nia, subParty2) on Client must NEVER see Rey's pre-release drafts or unreleased subParty1 drafts.
    const niaHistText = await (await call(nia, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.equal(niaHistText.includes('CANARY_PRIVATE_DRAFT_V1'), false, niaHistText);
    assert.equal(niaHistText.includes('CANARY_AUTHOR_REWORD_V2'), false, niaHistText);
    assert.equal(niaHistText.includes('CANARY_SUB1_ONLY_V1'), false, niaHistText);
    assert.equal(niaHistText.includes('CANARY_SUB1_ONLY_V2'), false, niaHistText);

    // After a delete by Ada on Client: receiving side (Cal) and separated firm (Nia) still see no pre-release wording in raw history.
    // What has been sent cannot be deleted until it is withdrawn from the other side.
    const deleteByAda = async () =>
      (
        await server.pipeline.submitOperation(
          { schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, type: 'markup.delete', entityId: markupId, payload: {} },
          actor(ada.user.id, leadParty),
        )
      ).ok;
    assert.equal(await deleteByAda(), false);
    await dbHandle.db.updateTable('releases').set({ withdrawn_at: new Date() }).where('item_id', '=', markupId).execute();
    assert.equal(await deleteByAda(), true);
    const calHistAfterDel = await (await call(cal, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.equal(calHistAfterDel.includes('CANARY_PRIVATE_DRAFT_V1'), false, 'receiving side must not see draft wording after delete');
    assert.equal(calHistAfterDel.includes('CANARY_AUTHOR_REWORD_V2'), false, 'receiving side must not see author reword after delete');
    const niaHistAfterDel = await (await call(nia, 'GET', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`)).text();
    assert.equal(niaHistAfterDel.includes('CANARY_PRIVATE_DRAFT_V1'), false);
    assert.equal(niaHistAfterDel.includes('CANARY_AUTHOR_REWORD_V2'), false);
    assert.equal(niaHistAfterDel.includes('CANARY_SUB1_ONLY_V1'), false);
    assert.equal(niaHistAfterDel.includes('CANARY_SUB1_ONLY_V2'), false);

    // Point 6: validating switch to one_side when Firm (removed side) has released items & route has releases returns lane_in_use and gate_in_use errors BEFORE Save!
    const valSwitch = await call(ada, 'POST', `/api/projects/${fixture.projectId}/process/validate`, { preset: 'one_side' });
    assert.equal(valSwitch.status, 200);
    const valBody = (await valSwitch.json()) as { ok: boolean; issues: { severity: string; code: string }[] };
    assert.equal(valBody.ok, false);
    assert.ok(valBody.issues.some((i) => i.severity === 'error' && i.code === 'lane_in_use'));
    assert.ok(valBody.issues.some((i) => i.severity === 'error' && i.code === 'gate_in_use'));
  });

  it('sets wordingModifiedBy only on wording edits (not colour/style), clears it when author later edits, and opens legacy base/host-complete-6 one-side projects as one_side', async () => {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const nia = await person('Nia LinkJoiner');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: rey.user.id, role: 'reviewer' }]);

    // Simulate a legacy trial build 7 (base/host-complete-6) one-side project: admin-only closing, reviewers_may_edit_any = false.
    await dbHandle.db
      .updateTable('scopes')
      .set({
        closing_json: JSON.stringify({ allowedClosers: [{ kind: 'role', role: 'project_admin' }] }),
        reviewers_may_edit_any: false,
      })
      .where('id', '=', fixture.scopeId)
      .execute();

    // 1. Legacy project opens as preset: 'one_side' (not 'custom').
    const p1 = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as { preset: string };
    assert.equal(p1.preset, 'one_side');

    // 2. With a pending invited member -> still 'one_side'.
    const emailInv = await call(ada, 'POST', `/api/projects/${fixture.projectId}/invites`, {
      email: 'pending.invite@example.test',
      role: 'reviewer',
    });
    assert.equal(emailInv.status, 201);
    const p2 = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as { preset: string };
    assert.equal(p2.preset, 'one_side');

    // 3. With a member who joined by invite link -> still 'one_side'.
    const linkInv = await call(ada, 'POST', `/api/projects/${fixture.projectId}/invites`, { role: 'reviewer' });
    assert.equal(linkInv.status, 201);
    const { token } = (await linkInv.json()) as { token: string };
    assert.equal((await call(nia, 'POST', `/api/invites/${token}/accept`)).status, 200);
    const p3 = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/process`)).json()) as { preset: string };
    assert.equal(p3.preset, 'one_side');

    // Point 3: colour-only edit by Ada on Rey's markup must NOT set modifiedByName.
    const { markupId } = await createMarkupAndIssue({
      projectId: fixture.projectId,
      documentId: fixture.documentId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pageId: fixture.pageIds[0]!,
      by: actor(rey.user.id),
      comment: 'Initial wording',
      title: 'Initial',
    });
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { style: 0 },
            payload: { set: { style: { stroke: '#2563eb', fill: null, width: 3, opacity: 1 } } },
          },
          actor(ada.user.id),
        )
      ).ok,
      true,
    );
    const regAfterColour = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { markupId: string; modifiedByName?: string | null }[];
    };
    assert.equal(regAfterColour.entries.find((e) => e.markupId === markupId)?.modifiedByName, undefined, 'colour change must not set modifiedByName');

    // Wording edit by Ada DOES set modifiedByName.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 0 },
            payload: { set: { comment: 'Wording edited by Ada' } },
          },
          actor(ada.user.id),
        )
      ).ok,
      true,
    );
    const regAfterWording = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { markupId: string; modifiedByName?: string | null }[];
    };
    assert.equal(regAfterWording.entries.find((e) => e.markupId === markupId)?.modifiedByName, 'Ada Admin');

    // Author (Rey) later edits wording themselves -> clears modifiedByName.
    assert.equal(
      (
        await server.pipeline.submitOperation(
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: fixture.documentId,
            type: 'markup.patch',
            entityId: markupId,
            basedOn: { comment: 1 },
            payload: { set: { comment: 'Wording reclaimed by Rey' } },
          },
          actor(rey.user.id),
        )
      ).ok,
      true,
    );
    const regAfterAuthor = (await (await call(ada, 'GET', `/api/projects/${fixture.projectId}/register`)).json()) as {
      entries: { markupId: string; modifiedByName?: string | null }[];
    };
    assert.equal(regAfterAuthor.entries.find((e) => e.markupId === markupId)?.modifiedByName, undefined, 'author own later wording edit must clear modifiedByName');
  });
});
