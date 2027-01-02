import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';
import { listUserNotifications } from './notificationStore.ts';
import { createProject, removeProjectMember, updateProjectMemberRole } from './projects.ts';
import {
  MAX_REVIEW_SESSION_DOCUMENTS,
  MAX_REVIEW_SESSION_NAME_LENGTH,
  MAX_REVIEW_SESSION_NOTE_LENGTH,
  MAX_REVIEW_SESSION_REVIEWERS,
  parseCalendarDate,
  type ReviewSessionRecord,
} from './reviewSessions.ts';
import { addMember } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const execFileAsync = promisify(execFile);
const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-review-pass-13579';

describe('parseCalendarDate', () => {
  it('accepts null, empty, and valid YYYY-MM-DD dates including leap days', () => {
    assert.deepEqual(parseCalendarDate(null), { ok: true, value: null });
    assert.deepEqual(parseCalendarDate(undefined), { ok: true, value: null });
    assert.deepEqual(parseCalendarDate('   '), { ok: true, value: null });
    assert.deepEqual(parseCalendarDate('2026-06-15'), { ok: true, value: '2026-06-15' });
    assert.deepEqual(parseCalendarDate('2028-02-29'), { ok: true, value: '2028-02-29' });
    assert.deepEqual(parseCalendarDate('2020-01-01'), { ok: true, value: '2020-01-01' });
  });

  it('rejects invalid calendar dates and timestamps', () => {
    for (const bad of ['2026-02-29', '2026-13-01', '2026-04-31', '2026-06-15T00:00:00Z', '15/06/2026', 'nope', 12345]) {
      assert.deepEqual(parseCalendarDate(bad), { ok: false }, String(bad));
    }
  });
});

describe('review sessions (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_rs_${randomBytes(4).toString('hex')}`;
  let adminPool: pg.Pool;
  let dbUrl: string;
  let dbHandle: DbHandle;
  let server: ServerInstance;
  let sink: InMemoryNotificationSink;
  let blobDir: string;

  let adminUser: UserProfile;
  let reviewerA: UserProfile;
  let reviewerB: UserProfile;
  let viewerUser: UserProfile;
  let outsider: UserProfile;
  let disabledUser: UserProfile;

  let projectId: string;
  let laneId: string;
  let doc1Id: string;
  let doc1Rev1Id: string;
  let doc1Rev2Id: string;
  let doc2Id: string;
  let doc2Rev1Id: string;
  let docPendingId: string;
  let otherProjectId: string;
  let otherDocId: string;
  let otherRevId: string;

  const cookies = new Map<string, string>();

  async function signIn(email: string): Promise<string> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    assert.equal(res.statusCode, 200, res.body);
    const cookie = res.cookies.find((c) => c.name === 'rc_session');
    assert.ok(cookie, 'session cookie returned');
    return `${cookie.name}=${cookie.value}`;
  }

  async function insertDoc(
    targetProjectId: string,
    number: string,
    title: string,
    revisions: Array<{ label: string; status: 'pending' | 'ready'; issuedAt: Date }>,
  ): Promise<{ documentId: string; revisionIds: string[] }> {
    const documentId = randomUUID();
    await dbHandle.db
      .insertInto('documents')
      .values({ id: documentId, project_id: targetProjectId, number, title, discipline: null })
      .execute();
    const revisionIds: string[] = [];
    for (const rev of revisions) {
      const revisionId = randomUUID();
      revisionIds.push(revisionId);
      await dbHandle.db
        .insertInto('revisions')
        .values({
          id: revisionId,
          document_id: documentId,
          label: rev.label,
          file_sha256: 'a'.repeat(64),
          file_size: 100,
          page_count: 1,
          processing_status: rev.status,
          processing_error: null,
          issued_by: adminUser.id,
          issued_at: rev.issuedAt,
        })
        .execute();
    }
    return { documentId, revisionIds };
  }

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    dbUrl = url.toString();
    dbHandle = createDb(dbUrl);
    await runMigrations(dbHandle.pool);

    blobDir = makeTempDir('rc-rs-blobs-');
    sink = new InMemoryNotificationSink();
    const config = loadConfig({
      DATABASE_URL: dbUrl,
      BLOB_DIR: blobDir,
      LOG_LEVEL: 'silent',
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, notifications: sink });

    adminUser = await createLocalUser(dbHandle.db, { email: 'mira.admin@kestrel.example', name: 'Mira Admin', password: PASSWORD, role: 'admin' });
    reviewerA = await createLocalUser(dbHandle.db, { email: 'owen.rev@kestrel.example', name: 'Owen Reviewer', password: PASSWORD });
    reviewerB = await createLocalUser(dbHandle.db, { email: 'priya.rev@kestrel.example', name: 'Priya Reviewer', password: PASSWORD });
    viewerUser = await createLocalUser(dbHandle.db, { email: 'quinn.view@kestrel.example', name: 'Quinn Viewer', password: PASSWORD });
    outsider = await createLocalUser(dbHandle.db, { email: 'rory.out@kestrel.example', name: 'Rory Outsider', password: PASSWORD });
    disabledUser = await createLocalUser(dbHandle.db, { email: 'sage.dis@kestrel.example', name: 'Sage Disabled', password: PASSWORD });

    const proj = await createProject(dbHandle.db, adminUser, { name: 'Kestrel Station' });
    assert.ok(proj.ok);
    projectId = proj.project.id;
    laneId = proj.lane.id;

    await addMember(dbHandle.db, { projectId, laneId }, reviewerA.id, 'reviewer');
    await addMember(dbHandle.db, { projectId, laneId }, reviewerB.id, 'reviewer');
    await addMember(dbHandle.db, { projectId, laneId }, viewerUser.id, 'viewer');
    await addMember(dbHandle.db, { projectId, laneId }, disabledUser.id, 'reviewer');
    await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabledUser.id).execute();

    const d1 = await insertDoc(projectId, 'A-101', 'Ground Floor Plan', [
      { label: '1', status: 'ready', issuedAt: new Date('2026-01-01T00:00:00Z') },
      { label: '2', status: 'ready', issuedAt: new Date('2026-02-01T00:00:00Z') },
    ]);
    doc1Id = d1.documentId;
    doc1Rev1Id = d1.revisionIds[0]!;
    doc1Rev2Id = d1.revisionIds[1]!;

    const d2 = await insertDoc(projectId, 'S-201', 'Roof Framing', [
      { label: 'A', status: 'ready', issuedAt: new Date('2026-01-15T00:00:00Z') },
    ]);
    doc2Id = d2.documentId;
    doc2Rev1Id = d2.revisionIds[0]!;

    const dPending = await insertDoc(projectId, 'M-301', 'Pending HVAC', [
      { label: '1', status: 'pending', issuedAt: new Date('2026-02-10T00:00:00Z') },
    ]);
    docPendingId = dPending.documentId;

    const otherProj = await createProject(dbHandle.db, outsider, { name: 'Other Depot' });
    assert.ok(otherProj.ok);
    otherProjectId = otherProj.project.id;
    const od = await insertDoc(otherProjectId, 'X-999', 'Secret Plan', [
      { label: '1', status: 'ready', issuedAt: new Date('2026-01-01T00:00:00Z') },
    ]);
    otherDocId = od.documentId;
    otherRevId = od.revisionIds[0]!;

    for (const u of [adminUser, reviewerA, reviewerB, viewerUser, outsider]) {
      cookies.set(u.id, await signIn(u.email));
    }
  });

  after(async () => {
    await server?.app.close();
    await dbHandle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
    if (blobDir) removeTempDir(blobDir);
  });

  it('enforces authentication, CSRF origin, and role/membership permissions', async () => {
    // Unauthenticated
    const unauth = await server.app.inject({ method: 'GET', url: `/api/projects/${projectId}/review-sessions` });
    assert.equal(unauth.statusCode, 401);

    // Disallowed origin
    const badOrigin = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)!, origin: 'https://evil.example' },
      payload: { name: 'Bad', documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] },
    });
    assert.equal(badOrigin.statusCode, 403);

    // Non-member gets identical 404 for existing and missing project
    const outExisting = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(outsider.id)! },
    });
    const outMissing = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${randomUUID()}/review-sessions`,
      headers: { cookie: cookies.get(outsider.id)! },
    });
    assert.equal(outExisting.statusCode, 404);
    assert.equal(outMissing.statusCode, 404);
    assert.equal(outExisting.body, outMissing.body);

    // Viewer can list, cannot create
    const viewerList = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(viewerUser.id)! },
    });
    assert.equal(viewerList.statusCode, 200);
    assert.equal(viewerList.json().role, 'viewer');

    const viewerCreate = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(viewerUser.id)! },
      payload: { name: 'Viewer attempt', documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] },
    });
    assert.equal(viewerCreate.statusCode, 403);
  });

  it('validates cross-project ids, non-ready docs, viewer/disabled/outsider reviewers, and limits', async () => {
    const post = (payload: Record<string, unknown>) =>
      server.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/review-sessions`,
        headers: { cookie: cookies.get(adminUser.id)! },
        payload,
      });

    // Cross-project document
    assert.equal((await post({ name: 'Cross doc', documents: [{ documentId: otherDocId }], reviewerIds: [reviewerA.id] })).statusCode, 400);
    // Cross-project revision on valid doc
    assert.equal((await post({ name: 'Cross rev', documents: [{ documentId: doc1Id, revisionId: otherRevId }], reviewerIds: [reviewerA.id] })).statusCode, 400);
    // Document with no ready revision when revisionId omitted
    const notReady = await post({ name: 'Pending', documents: [{ documentId: docPendingId }], reviewerIds: [reviewerA.id] });
    assert.equal(notReady.statusCode, 400);
    assert.equal(notReady.json().error, 'document_not_ready');
    // Viewer as reviewer
    const asViewer = await post({ name: 'Viewer rev', documents: [{ documentId: doc1Id }], reviewerIds: [viewerUser.id] });
    assert.equal(asViewer.statusCode, 400);
    assert.equal(asViewer.json().error, 'reviewer_is_viewer');
    // Outsider as reviewer
    const asOutsider = await post({ name: 'Out rev', documents: [{ documentId: doc1Id }], reviewerIds: [outsider.id] });
    assert.equal(asOutsider.statusCode, 400);
    assert.equal(asOutsider.json().error, 'invalid_reviewer');
    // Disabled account as reviewer
    const asDisabled = await post({ name: 'Dis rev', documents: [{ documentId: doc1Id }], reviewerIds: [disabledUser.id] });
    assert.equal(asDisabled.statusCode, 400);
    assert.equal(asDisabled.json().error, 'invalid_reviewer');
    // Invalid due date
    assert.equal((await post({ name: 'Bad date', dueDate: '2026-02-29', documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] })).statusCode, 400);
    // Limits
    assert.equal((await post({ name: 'a'.repeat(MAX_REVIEW_SESSION_NAME_LENGTH + 1), documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] })).statusCode, 400);
    assert.equal((await post({ name: 'Long note', note: 'n'.repeat(MAX_REVIEW_SESSION_NOTE_LENGTH + 1), documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] })).statusCode, 400);
    assert.equal((await post({ name: 'Too many docs', documents: Array.from({ length: MAX_REVIEW_SESSION_DOCUMENTS + 1 }, () => ({ documentId: doc1Id })), reviewerIds: [reviewerA.id] })).statusCode, 400);
    assert.equal((await post({ name: 'Too many revs', documents: [{ documentId: doc1Id }], reviewerIds: Array.from({ length: MAX_REVIEW_SESSION_REVIEWERS + 1 }, () => reviewerA.id) })).statusCode, 400);
  });

  it('creates, notifies, edits with version check, handles due date notices, and enforces reviewer ownership', async () => {
    sink.clear();

    // Reviewer A creates a session with default latest ready rev for doc1 and explicit rev for doc2, due date set
    const createdRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(reviewerA.id)! },
      payload: {
        name: 'Structural Check',
        note: 'Focus on roof framing connections',
        dueDate: '2026-08-20',
        documents: [{ documentId: doc1Id }, { documentId: doc2Id, revisionId: doc2Rev1Id }],
        reviewerIds: [reviewerA.id, reviewerB.id],
      },
    });
    assert.equal(createdRes.statusCode, 201, createdRes.body);
    const created: ReviewSessionRecord = createdRes.json().session;
    assert.equal(created.name, 'Structural Check');
    assert.equal(created.dueDate, '2026-08-20');
    assert.equal(created.version, 1);
    assert.equal(created.state, 'open');
    assert.equal(created.documents.length, 2);
    // Default revision for doc1 is latest ready (rev2)
    assert.equal(created.documents[0]!.revisionId, doc1Rev2Id);
    assert.equal(created.documents[1]!.revisionId, doc2Rev1Id);

    // Notification: sent to reviewerB (with due date), NOT to creator reviewerA
    const bNotifs = await listUserNotifications(dbHandle.db, reviewerB.id);
    const assignedNotif = bNotifs.notifications.find((n) => n.itemId === created.id && n.kind === 'review_session_assigned');
    assert.ok(assignedNotif, 'reviewerB notified');
    assert.ok(assignedNotif.body.includes('2026-08-20'), `due date named in body: ${assignedNotif.body}`);
    const aNotifs = await listUserNotifications(dbHandle.db, reviewerA.id);
    assert.equal(aNotifs.notifications.some((n) => n.itemId === created.id), false, 'creator not notified');

    // Reviewer B cannot edit Reviewer A's session
    const bEdit = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${created.id}`,
      headers: { cookie: cookies.get(reviewerB.id)! },
      payload: {
        version: created.version,
        name: 'Hijack',
        documents: [{ documentId: doc1Id }],
        reviewerIds: [reviewerB.id],
      },
    });
    assert.equal(bEdit.statusCode, 403);

    // Reviewer B marks finished
    const finRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${created.id}/finish`,
      headers: { cookie: cookies.get(reviewerB.id)! },
      payload: { finished: true },
    });
    assert.equal(finRes.statusCode, 200);
    assert.ok(finRes.json().session.reviewers.find((r: { userId: string; finishedAt: string | null }) => r.userId === reviewerB.id)?.finishedAt);

    // Non-reviewer admin cannot mark finished on a session they are not reviewing
    const adminFin = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${created.id}/finish`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: { finished: true },
    });
    assert.equal(adminFin.statusCode, 403);
    assert.equal(adminFin.json().error, 'not_a_reviewer');

    // Project admin CAN edit Reviewer A's session: removes doc2, adds adminUser, changes due date (keeping doc1 rev unchanged)
    const editRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${created.id}`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {
        version: 1,
        name: 'Structural Check v2',
        note: 'Updated scope',
        dueDate: '2026-08-25',
        documents: [{ documentId: doc1Id, revisionId: doc1Rev2Id }],
        reviewerIds: [reviewerA.id, reviewerB.id, adminUser.id],
      },
    });
    assert.equal(editRes.statusCode, 200, editRes.body);
    const edited: ReviewSessionRecord = editRes.json().session;
    assert.equal(edited.version, 2);
    assert.equal(edited.dueDate, '2026-08-25');
    assert.equal(edited.documents[0]!.revisionId, doc1Rev2Id);
    // Removing a document and changing name/note/due date does NOT reset reviewerB's finishedAt
    assert.ok(edited.reviewers.find((r) => r.userId === reviewerB.id)?.finishedAt);

    // Due date change notification:
    // - reviewerA (unfinished, existing, not editor) gets due_date_changed
    // - reviewerB (finished!) does NOT get due_date_changed
    // - adminUser (editor) does NOT get notified
    const aAfter = await listUserNotifications(dbHandle.db, reviewerA.id);
    const aDueNotif = aAfter.notifications.find((n) => n.itemId === created.id && n.kind === 'review_session_due_date_changed');
    assert.ok(aDueNotif, 'unfinished reviewerA notified of due date change');
    assert.ok(aDueNotif.body.includes('2026-08-25'));

    const bAfter = await listUserNotifications(dbHandle.db, reviewerB.id);
    assert.equal(
      bAfter.notifications.some((n) => n.itemId === created.id && n.kind === 'review_session_due_date_changed'),
      false,
      'finished reviewerB not notified of due date change',
    );
    // reviewerB was NOT re-notified as assigned
    assert.equal(
      bAfter.notifications.filter((n) => n.itemId === created.id && n.kind === 'review_session_assigned').length,
      1,
    );

    // Concurrent edit with stale version 1 fails with 409 version_conflict
    const staleRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${created.id}`,
      headers: { cookie: cookies.get(reviewerA.id)! },
      payload: {
        version: 1,
        name: 'Stale overwrite',
        dueDate: '2026-09-01',
        documents: [{ documentId: doc1Id }],
        reviewerIds: [reviewerA.id],
      },
    });
    assert.equal(staleRes.statusCode, 409);
    assert.equal(staleRes.json().error, 'version_conflict');
    assert.equal(staleRes.json().currentVersion, 2);

    // Close and verify editing/finishing closed session is rejected
    const closeRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${created.id}/close`,
      headers: { cookie: cookies.get(reviewerA.id)! },
      payload: { version: 2 },
    });
    assert.equal(closeRes.statusCode, 200);
    assert.equal(closeRes.json().session.state, 'closed');

    const editClosed = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${created.id}`,
      headers: { cookie: cookies.get(reviewerA.id)! },
      payload: { version: 3, name: 'After close', documents: [{ documentId: doc1Id }], reviewerIds: [reviewerA.id] },
    });
    assert.equal(editClosed.statusCode, 409);
    assert.equal(editClosed.json().error, 'session_closed');
  });

  it('resets finished reviewers and notifies without duplicates when documents are added or revisions change', async () => {
    // Create session with doc1 rev1 and reviewers A, B
    const createRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {
        name: 'Doc Reset Check',
        dueDate: '2026-09-10',
        documents: [{ documentId: doc1Id, revisionId: doc1Rev1Id }],
        reviewerIds: [reviewerA.id, reviewerB.id],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const session: ReviewSessionRecord = createRes.json().session;

    // Reviewer B marks finished; Reviewer A stays unfinished
    const finRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${session.id}/finish`,
      headers: { cookie: cookies.get(reviewerB.id)! },
      payload: { finished: true },
    });
    assert.equal(finRes.statusCode, 200);

    // 1) Admin adds doc2 -> resets reviewerB to unfinished, notifies both A and B once, NOT admin
    const addDocRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${session.id}`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {
        version: session.version,
        name: 'Doc Reset Check',
        dueDate: '2026-09-10',
        documents: [
          { documentId: doc1Id, revisionId: doc1Rev1Id },
          { documentId: doc2Id, revisionId: doc2Rev1Id },
        ],
        reviewerIds: [reviewerA.id, reviewerB.id],
      },
    });
    assert.equal(addDocRes.statusCode, 200);
    const afterAdd: ReviewSessionRecord = addDocRes.json().session;
    assert.equal(afterAdd.reviewers.find((r) => r.userId === reviewerB.id)?.finishedAt, null, 'finished reviewerB reset');

    const aNotifs1 = (await listUserNotifications(dbHandle.db, reviewerA.id)).notifications.filter((n) => n.itemId === session.id);
    const bNotifs1 = (await listUserNotifications(dbHandle.db, reviewerB.id)).notifications.filter((n) => n.itemId === session.id);
    assert.equal(aNotifs1.filter((n) => n.kind === 'review_session_documents_changed').length, 1);
    assert.equal(bNotifs1.filter((n) => n.kind === 'review_session_documents_changed').length, 1);

    // Reviewer B marks finished again
    await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${session.id}/finish`,
      headers: { cookie: cookies.get(reviewerB.id)! },
      payload: { finished: true },
    });

    // 2) Admin changes doc1 revision from rev1 -> rev2 AND changes dueDate in the same edit:
    //    resets reviewerB, sends ONLY ONE review_session_documents_changed (mentioning new due date), NO duplicate due_date_changed
    const revAndDueRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${session.id}`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {
        version: afterAdd.version,
        name: 'Doc Reset Check',
        dueDate: '2026-09-20',
        documents: [
          { documentId: doc1Id, revisionId: doc1Rev2Id },
          { documentId: doc2Id, revisionId: doc2Rev1Id },
        ],
        reviewerIds: [reviewerA.id, reviewerB.id],
      },
    });
    assert.equal(revAndDueRes.statusCode, 200);
    const afterRev: ReviewSessionRecord = revAndDueRes.json().session;
    assert.equal(afterRev.reviewers.find((r) => r.userId === reviewerB.id)?.finishedAt, null, 'revision change resets reviewerB');

    const aNotifs2 = (await listUserNotifications(dbHandle.db, reviewerA.id)).notifications.filter((n) => n.itemId === session.id);
    const bNotifs2 = (await listUserNotifications(dbHandle.db, reviewerB.id)).notifications.filter((n) => n.itemId === session.id);
    assert.equal(aNotifs2.filter((n) => n.kind === 'review_session_documents_changed').length, 2);
    assert.equal(bNotifs2.filter((n) => n.kind === 'review_session_documents_changed').length, 2);
    assert.equal(aNotifs2.filter((n) => n.kind === 'review_session_due_date_changed').length, 0, 'no duplicate due date notice');
    assert.equal(bNotifs2.filter((n) => n.kind === 'review_session_due_date_changed').length, 0, 'no duplicate due date notice');
    assert.ok(bNotifs2[0]!.body.includes('2026-09-20'), `combined notice names new due date: ${bNotifs2[0]!.body}`);
  });

  it('removes reviewers from open sessions on project removal or demotion to viewer, keeping closed sessions intact', async () => {
    const tempA = await createLocalUser(dbHandle.db, { email: 'tara.temp@kestrel.example', name: 'Tara Temp', password: PASSWORD });
    const tempB = await createLocalUser(dbHandle.db, { email: 'umar.temp@kestrel.example', name: 'Umar Temp', password: PASSWORD });
    await addMember(dbHandle.db, { projectId, laneId }, tempA.id, 'reviewer');
    await addMember(dbHandle.db, { projectId, laneId }, tempB.id, 'reviewer');

    const openRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: { name: 'Open Membership Check', documents: [{ documentId: doc1Id }], reviewerIds: [adminUser.id, tempA.id, tempB.id] },
    });
    assert.equal(openRes.statusCode, 201);
    const openId: string = openRes.json().session.id;

    const closedRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: { name: 'Closed Membership Record', documents: [{ documentId: doc1Id }], reviewerIds: [adminUser.id, tempA.id, tempB.id] },
    });
    assert.equal(closedRes.statusCode, 201);
    const closedId: string = closedRes.json().session.id;

    await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${closedId}/close`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {},
    });

    // Demote tempA to viewer; remove tempB from project
    const demote = await updateProjectMemberRole(dbHandle.db, projectId, adminUser.id, tempA.id, 'viewer');
    assert.equal(demote.ok, true);
    const remove = await removeProjectMember(dbHandle.db, projectId, adminUser.id, tempB.id);
    assert.equal(remove.ok, true);

    const listRes = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)! },
    });
    const sessions: ReviewSessionRecord[] = listRes.json().sessions;
    const openSession = sessions.find((s) => s.id === openId)!;
    const closedSession = sessions.find((s) => s.id === closedId)!;

    // Open session dropped both tempA and tempB
    assert.deepEqual(openSession.reviewers.map((r) => r.userId), [adminUser.id]);
    // Closed session kept both by name
    assert.deepEqual(
      closedSession.reviewers.map((r) => r.name).sort(),
      ['Mira Admin', 'Tara Temp', 'Umar Temp'],
    );

    // Reopening the closed session drops ineligible reviewers (tempA is viewer, tempB is removed)
    const reopenRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${closedId}/reopen`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {},
    });
    assert.equal(reopenRes.statusCode, 200);
    assert.deepEqual(
      reopenRes.json().session.reviewers.map((r: { userId: string }) => r.userId),
      [adminUser.id],
    );
  });

  it('preserves dueDate as YYYY-MM-DD without day shift in time zones ahead of and behind UTC', async () => {
    const targetDate = '2026-07-04';
    const createdRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: cookies.get(adminUser.id)! },
      payload: {
        name: 'Timezone Check',
        dueDate: targetDate,
        documents: [{ documentId: doc1Id }],
        reviewerIds: [adminUser.id],
      },
    });
    assert.equal(createdRes.statusCode, 201);
    const sessionId: string = createdRes.json().session.id;

    const serverDir = join(import.meta.dirname, '..');
    const script = `
      import { createDb } from './src/db.ts';
      import { listReviewSessions } from './src/reviewSessions.ts';
      const handle = createDb(process.env.TEST_DB_URL);
      try {
        const res = await listReviewSessions(handle.db, process.env.TEST_PROJECT_ID, process.env.TEST_USER_ID);
        if (!res.ok) throw new Error('failed');
        const found = res.sessions.find((s) => s.id === process.env.TEST_SESSION_ID);
        process.stdout.write(JSON.stringify({ dueDate: found?.dueDate ?? null }));
      } finally {
        await handle.close();
      }
    `;

    for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
      const { stdout } = await execFileAsync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
        cwd: serverDir,
        env: {
          ...process.env,
          TZ: tz,
          TEST_DB_URL: dbUrl,
          TEST_PROJECT_ID: projectId,
          TEST_USER_ID: adminUser.id,
          TEST_SESSION_ID: sessionId,
        },
      });
      assert.deepEqual(JSON.parse(stdout), { dueDate: targetDate }, `TZ=${tz}`);
    }
  });
});
