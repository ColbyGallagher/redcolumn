import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation, type OpsState } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import type { ProjectRegisterData } from './register.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'correct-horse-battery-staple';

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('POST /api/projects/:projectId/streams/:streamId/ops (Postgres)', { skip: !DATABASE_URL }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-stream-ops-blobs-');
  });

  after(async () => {
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions CASCADE',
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

  async function postOps(
    who: Person | null,
    projectId: string,
    streamId: string,
    body: unknown,
    origin = baseUrl,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      origin,
    };
    if (who) headers.cookie = who.cookie;
    return fetch(`${baseUrl}/api/projects/${projectId}/streams/${streamId}/ops`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  it('enforces auth, CSRF origin, membership, viewer refusal, and persists imported batches into /register and /snapshot', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Viewer');
    const outsider = await person('Cy Outsider');

    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: ben.user.id, role: 'viewer' }]);
    const pageId = fixture.pageIds[0]!;

    const markupId = randomUUID();
    const placementId = randomUUID();
    const docBatchId = randomUUID();
    const docOps: Operation[] = [
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        batchId: docBatchId,
        batchSize: 2,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: {
            subject: 'Drainage',
            comment: 'Raise pit lid level',
            style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
            fields: { 'Imported Author': 'External Reviewer', 'Original ID': '14' },
          },
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: placementId,
        batchId: docBatchId,
        batchSize: 2,
        payload: {
          markupId,
          revisionId: fixture.revisionId,
          pageId,
          geometry: {
            points: [
              [80, 80],
              [180, 80],
              [180, 140],
              [80, 140],
            ],
          },
          method: 'original',
          confidence: null,
          state: 'confirmed',
        },
      },
    ];

    // Unauthenticated -> 401
    assert.equal((await postOps(null, fixture.projectId, fixture.documentId, { ops: docOps })).status, 401);

    // Disallowed Origin -> 403 CSRF
    assert.equal(
      (await postOps(ada, fixture.projectId, fixture.documentId, { ops: docOps }, 'https://evil.example')).status,
      403,
    );

    // Non-member -> 404
    assert.equal((await postOps(outsider, fixture.projectId, fixture.documentId, { ops: docOps })).status, 404);

    // Wrong stream mismatch -> 400
    assert.equal((await postOps(ada, fixture.projectId, fixture.projectId, { ops: docOps })).status, 400);

    // Empty ops -> 400
    assert.equal((await postOps(ada, fixture.projectId, fixture.documentId, { ops: [] })).status, 400);

    // Viewer cannot write -> 403
    const viewerRes = await postOps(ben, fixture.projectId, fixture.documentId, { ops: docOps });
    assert.equal(viewerRes.status, 403);

    // Admin submits document-stream batch -> 200
    const docRes = await postOps(ada, fixture.projectId, fixture.documentId, { ops: docOps });
    assert.equal(docRes.status, 200);
    const docBody = (await docRes.json()) as { ok: boolean; results: unknown[] };
    assert.equal(docBody.ok, true);
    assert.equal(docBody.results.length, 2);

    // Now submit project-stream batch: issue + reply + status transition + tick
    const issueId = randomUUID();
    const issueCreateOpId = randomUUID();
    const replyId = randomUUID();
    const statusEventId = randomUUID();
    const projBatchId = randomUUID();
    const projOps: Operation[] = [
      {
        opId: issueCreateOpId,
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'issue.create',
        entityId: issueId,
        batchId: projBatchId,
        batchSize: 4,
        payload: {
          scopeId: fixture.scopeId,
          title: 'Drainage',
          status: 'open',
          markupIds: [markupId],
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'response.create',
        entityId: replyId,
        batchId: projBatchId,
        batchSize: 4,
        payload: {
          parent: { kind: 'issue', id: issueId },
          inReplyTo: null,
          kind: 'reply',
          body: '[Imported — External Designer] Pit shifted east',
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: statusEventId,
        batchId: projBatchId,
        batchSize: 4,
        payload: {
          issueId,
          from: 'open',
          to: 'closed',
          note: 'Imported status "Closed" by External Lead',
          revisionSeenId: fixture.revisionId,
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'issue.patch',
        entityId: issueId,
        basedOn: { checked: issueCreateOpId },
        batchId: projBatchId,
        batchSize: 4,
        payload: { checked: true },
      },
    ];

    const projRes = await postOps(ada, fixture.projectId, fixture.projectId, { ops: projOps });
    assert.equal(projRes.status, 200);
    const projBody = (await projRes.json()) as { ok: boolean; results: unknown[] };
    assert.equal(projBody.ok, true);
    assert.equal(projBody.results.length, 4);

    // Verify /snapshot reflects all persisted records owned by Ada (not spoofed).
    const snapRes = await fetch(
      `${baseUrl}/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`,
      { headers: { cookie: ada.cookie, origin: baseUrl } },
    );
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as { state: OpsState };
    const savedMarkup = snap.state.markups[markupId];
    assert.ok(savedMarkup);
    assert.equal(savedMarkup.owner.userId, ada.user.id);
    assert.equal(savedMarkup.content.fields?.['Imported Author'], 'External Reviewer');
    assert.equal(savedMarkup.content.fields?.['Original ID'], '14');

    const savedIssue = snap.state.issues[issueId];
    assert.ok(savedIssue);
    assert.equal(savedIssue.owner.userId, ada.user.id);
    assert.equal(savedIssue.checked, true);
    assert.equal(savedIssue.number, 1);

    const savedReply = snap.state.responses[replyId];
    assert.ok(savedReply);
    assert.equal(savedReply.owner.userId, ada.user.id);
    assert.equal(savedReply.body, '[Imported — External Designer] Pit shifted east');

    const savedEvent = snap.state.statusEvents[statusEventId];
    assert.ok(savedEvent);
    assert.equal(savedEvent.actor.userId, ada.user.id);
    assert.equal(savedEvent.to, 'closed');

    // Verify /register returns the imported row with its issue number, status, reply, and tick.
    const regRes = await fetch(`${baseUrl}/api/projects/${fixture.projectId}/register`, {
      headers: { cookie: ada.cookie, origin: baseUrl },
    });
    assert.equal(regRes.status, 200);
    const reg = (await regRes.json()) as ProjectRegisterData;
    assert.equal(reg.entries.length, 1);
    const row = reg.entries[0]!;
    assert.equal(row.markupId, markupId);
    assert.equal(row.issueNumber, 1);
    assert.equal(row.statusId, 'closed');
    assert.equal(row.checked, true);
    assert.equal(row.authorName, 'Ada Admin');
    assert.equal(row.replies.length, 1);
    assert.equal(row.replies[0]!.text, '[Imported — External Designer] Pit shifted east');
  });

  it('allows a reviewer to import closed/accepted markups without 403 when honoring /open rules, and returns 404 for archived projects', async () => {
    const ada = await person('Ada Admin');
    const rev = await person('Riley Reviewer');

    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: rev.user.id, role: 'reviewer' }]);
    const pageId = fixture.pageIds[0]!;

    // Read /open as reviewer to inspect server-computed rules.
    const openRes = await fetch(
      `${baseUrl}/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/open`,
      { headers: { cookie: rev.cookie, origin: baseUrl } },
    );
    assert.equal(openRes.status, 200);
    const openInfo = (await openRes.json()) as {
      rules: { changeStatus: boolean; tick: boolean; close: 'any' | 'own' | 'none' };
    };

    const markupId = randomUUID();
    const placementId = randomUUID();
    const docBatchId = randomUUID();
    const docOps: Operation[] = [
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        batchId: docBatchId,
        batchSize: 2,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: {
            subject: 'Grading',
            comment: 'Imported closed comment',
            style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
            fields: {
              'Imported Author': 'External Consultant',
              ...(openInfo.rules.close === 'none' ? { 'Imported Status': 'Closed' } : {}),
            },
          },
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: placementId,
        batchId: docBatchId,
        batchSize: 2,
        payload: {
          markupId,
          revisionId: fixture.revisionId,
          pageId,
          geometry: { points: [[10, 10], [90, 90]] },
          method: 'original',
          confidence: null,
          state: 'confirmed',
        },
      },
    ];
    assert.equal((await postOps(rev, fixture.projectId, fixture.documentId, { ops: docOps })).status, 200);

    const issueId = randomUUID();
    const projOps: Operation[] = [
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'issue.create',
        entityId: issueId,
        payload: {
          scopeId: fixture.scopeId,
          title: 'Grading',
          status: 'open',
          markupIds: [markupId],
        },
      },
    ];
    if (openInfo.rules.close !== 'none') {
      const projBatchId = randomUUID();
      projOps[0] = { ...projOps[0]!, batchId: projBatchId, batchSize: 2 };
      projOps.push({
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: randomUUID(),
        batchId: projBatchId,
        batchSize: 2,
        payload: {
          issueId,
          from: 'open',
          to: 'closed',
          note: 'Imported status "Closed" by External Consultant',
          revisionSeenId: fixture.revisionId,
        },
      });
    }
    const projRes = await postOps(rev, fixture.projectId, fixture.projectId, { ops: projOps });
    assert.equal(projRes.status, 200);

    // Archiving the project causes the project-stream ops pre-check to return 404 consistently.
    await dbHandle.db
      .updateTable('projects')
      .set({ archived_at: new Date() })
      .where('id', '=', fixture.projectId)
      .execute();
    const archivedRes = await postOps(ada, fixture.projectId, fixture.projectId, { ops: projOps });
    assert.equal(archivedRes.status, 404);
  });
});
