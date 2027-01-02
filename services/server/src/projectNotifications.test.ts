import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { DEFAULT_MIGRATIONS_DIR, listMigrationFiles, runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';
import {
  encodeNotificationCursor,
  insertUserNotificationsInTx,
  listUserNotifications,
  markNotificationRead,
  parseNotificationCursor,
  pruneOldReadNotifications,
  runNotificationInSavepoint,
  type NotificationRecipient,
} from './notificationStore.ts';
import { InMemoryEmailTransport } from './smtpMailer.ts';
import { buildDocumentAddedNotification } from './projectNotifications.ts';
import { createProject, createProjectInvite, removeProjectMember, updateProjectMemberRole } from './projects.ts';
import { acceptInvite } from './invites.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
  'utf8',
);

describe('project notification helpers (unit)', () => {
  it('encodes and parses keyset cursors and rejects malformed ones', () => {
    const now = new Date('2026-05-01T10:15:30.123Z');
    const encoded = encodeNotificationCursor(now, 'notif-42');
    const parsed = parseNotificationCursor(encoded);
    assert.ok(parsed);
    assert.equal(parsed.createdAt.toISOString(), now.toISOString());
    assert.equal(parsed.id, 'notif-42');

    assert.equal(parseNotificationCursor(''), null);
    assert.equal(parseNotificationCursor('no-separator'), null);
    assert.equal(parseNotificationCursor('not-a-date|id-1'), null);
    assert.equal(parseNotificationCursor('2026-05-01T10:15:30.123Z|'), null);
    assert.equal(parseNotificationCursor('2026-05-01T10:15:30.123Z|a|b'), null);
  });

  it('builds grouped document_added notification with mergeGrouped payload', () => {
    const built = buildDocumentAddedNotification({
      projectId: 'p-1',
      projectName: 'Kestrel Bridge',
      actorUserId: 'u-1',
      actorName: 'Alex Example',
      documentId: 'd-1',
      documentNumber: 'S-101',
      documentTitle: 'Plan.pdf',
      revisionId: 'r-1',
      revisionLabel: '1',
    });
    assert.equal(built.kind, 'document_added');
    assert.equal(built.groupKey, 'document_added:u-1');
    assert.equal(built.itemKind, 'document');
    assert.equal(built.itemId, 'd-1');
    assert.ok(built.mergeGrouped);
    const merged = built.mergeGrouped(built.payload ?? {}, 4);
    assert.equal(merged.title, 'Alex Example added 4 documents');
    assert.equal(merged.itemKind, 'project');
    assert.equal(merged.itemId, 'p-1');
    assert.equal(merged.payload.count, 4);
  });
});

describe('project notifications (PostgreSQL integration)', { skip: !DATABASE_URL }, () => {
  let handle: DbHandle;
  let server: ServerInstance;
  let sink: InMemoryNotificationSink;
  let emailTransport: InMemoryEmailTransport;
  let blobDir: string;
  let sessionCookieName: string;

  async function uploadDocument(
    cookie: string,
    projectId: string,
    options: {
      filename: string;
      documentId?: string;
      documentNumber?: string;
      documentTitle?: string;
      revisionLabel?: string;
      derivedFromRevisionId?: string;
      bytes?: Buffer;
    },
  ) {
    const bytes = options.bytes ?? MINIMAL_PDF;
    const createRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/uploads`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: {
        filename: options.filename,
        totalBytes: bytes.length,
        expectedSha256: sha256Hex(bytes),
        ...(options.documentId ? { documentId: options.documentId } : {}),
        ...(options.documentNumber ? { documentNumber: options.documentNumber } : {}),
        ...(options.documentTitle ? { documentTitle: options.documentTitle } : {}),
        ...(options.revisionLabel ? { revisionLabel: options.revisionLabel } : {}),
        ...(options.derivedFromRevisionId ? { derivedFromRevisionId: options.derivedFromRevisionId } : {}),
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const { uploadId } = createRes.json() as { uploadId: string };

    const chunkRes = await server.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/uploads/${uploadId}/chunks`,
      headers: {
        cookie,
        'content-type': 'application/octet-stream',
        'x-upload-offset': '0',
      },
      payload: bytes,
    });
    assert.equal(chunkRes.statusCode, 200, chunkRes.body);

    const completeRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/uploads/${uploadId}/complete`,
      headers: { cookie },
    });
    return completeRes;
  }

  async function getNotifications(cookie: string, qs = '') {
    const res = await server.app.inject({
      method: 'GET',
      url: qs ? `/api/notifications?${qs}` : '/api/notifications',
      headers: { cookie },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as {
      notifications: Array<{
        id: string;
        projectId: string;
        projectName: string;
        kind: string;
        itemKind: string | null;
        itemId: string | null;
        title: string;
        body: string;
        payload: Record<string, unknown>;
        groupCount: number;
        readAt: string | null;
        createdAt: string;
      }>;
      unreadCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  }

  before(async () => {
    blobDir = makeTempDir('rc-proj-notif-');
    handle = createDb(DATABASE_URL!);
    await runMigrations(handle.pool);
    sink = new InMemoryNotificationSink();
    emailTransport = new InMemoryEmailTransport();
    const config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      BLOB_DIR: blobDir,
      COOKIE_SECRET: randomBytes(32).toString('hex'),
      LOG_LEVEL: 'silent',
    });
    sessionCookieName = config.sessionCookieName;
    server = buildServer({
      config,
      db: handle.db,
      pool: handle.pool,
      logger: createLogger('silent'),
      notifications: sink,
      emailTransport,
    });
    await server.app.ready();
  });

  after(async () => {
    await server?.app.close();
    await handle?.close();
    removeTempDir(blobDir);
  });

  it('upgrades a database at 0014 with data through 0015 and 0016', async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 8);
    const dbName = `rc_mig0015_${suffix}`;
    const adminPool = createPool(DATABASE_URL!);
    const earlierDir = makeTempDir('rc-mig0014-');
    let tempPool: ReturnType<typeof createPool> | null = null;
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(DATABASE_URL!);
      url.pathname = `/${dbName}`;
      tempPool = createPool(url.toString());

      for (const file of listMigrationFiles().filter((f) => f.version <= '0014')) {
        await copyFile(join(DEFAULT_MIGRATIONS_DIR, file.filename), join(earlierDir, file.filename));
      }
      await runMigrations(tempPool, earlierDir);

      // Seed an existing 0014 notification row.
      await tempPool.query(`
        INSERT INTO users (id, email, email_lower, name, password_hash, role, is_admin)
        VALUES ('u-old', 'old@northbridge.example', 'old@northbridge.example', 'Old User', 'x', 'user', FALSE)
      `);
      await tempPool.query(`INSERT INTO workspaces (id, name) VALUES ('ws-old', 'Northbridge')`);
      await tempPool.query(`INSERT INTO projects (id, workspace_id, name) VALUES ('p-old', 'ws-old', 'Legacy Project')`);
      await tempPool.query(`INSERT INTO scopes (id, project_id, kind, name) VALUES ('s-old', 'p-old', 'review', 'Legacy review')`);
      const oldCreated = '2026-01-15T08:00:00.000Z';
      await tempPool.query(
        `INSERT INTO user_notifications (id, recipient_user_id, project_id, kind, title, body, created_at)
         VALUES ('n-old', 'u-old', 'p-old', 'project_admin_assigned', 'Legacy title', 'Legacy body', $1)`,
        [oldCreated],
      );

      // Run the migrations after 0014.
      const res = await runMigrations(tempPool);
      assert.deepEqual(res.appliedNow, ['0015_project_notifications.sql', '0016_open_edit_any.sql', '0017_only_author_may_edit.sql']);
      // A project that was there before is not opened up to reviewers on its own.
      assert.deepEqual((await tempPool.query(`SELECT name, reviewers_may_edit_any FROM scopes`)).rows, [
        { name: 'Legacy review', reviewers_may_edit_any: false },
      ]);

      const row = (
        await tempPool.query<{
          group_count: number;
          payload_json: Record<string, unknown>;
          created_at: Date;
          updated_at: Date;
          actor_user_id: string | null;
        }>(`SELECT group_count, payload_json, created_at, updated_at, actor_user_id FROM user_notifications WHERE id = 'n-old'`)
      ).rows[0]!;

      assert.equal(row.group_count, 1);
      assert.deepEqual(row.payload_json, {});
      assert.equal(row.updated_at.toISOString(), row.created_at.toISOString());
      assert.equal(row.actor_user_id, null);

      // New kind is accepted; invalid kind is rejected by CHECK constraint.
      await tempPool.query(
        `INSERT INTO user_notifications (id, recipient_user_id, project_id, kind, title, body)
         VALUES ('n-new', 'u-old', 'p-old', 'document_added', 'Added doc', 'Legacy Project')`,
      );
      await assert.rejects(
        tempPool.query(
          `INSERT INTO user_notifications (id, recipient_user_id, project_id, kind, title, body)
           VALUES ('n-bad', 'u-old', 'p-old', 'not_a_real_kind', 'Bad', 'Bad')`,
        ),
      );
    } finally {
      await tempPool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await adminPool.end();
      removeTempDir(earlierDir);
    }
  });

  it('notifies every project-level action, excludes actor, avoids duplicates, and respects visibility', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const sam = await createLocalUser(handle.db, {
      email: `sam.${tag}@northbridge.example`,
      name: 'Sam Example',
      password: 'fictional-password-1234',
    });
    const pat = await createLocalUser(handle.db, {
      email: `pat.${tag}@northbridge.example`,
      name: 'Pat Example',
      password: 'fictional-password-1234',
    });

    const [alexSess, samSess, patSess] = await Promise.all([
      createSession(handle.db, alex.id, 3600_000),
      createSession(handle.db, sam.id, 3600_000),
      createSession(handle.db, pat.id, 3600_000),
    ]);
    const alexCookie = `${sessionCookieName}=${alexSess.token}`;
    const samCookie = `${sessionCookieName}=${samSess.token}`;
    const patCookie = `${sessionCookieName}=${patSess.token}`;

    const created = await createProject(handle.db, alex, { name: `Bridge ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const projectId = created.project.id;
    const scopeId = created.scope.id;

    // Invite Sam & Pat and accept.
    const invSam = await createProjectInvite(handle.db, projectId, alex.id, { email: sam.email, role: 'reviewer' });
    assert.equal(invSam.ok, true);
    if (!invSam.ok) return;
    const accSam = await acceptInvite(handle.db, invSam.token, { signedInUser: sam, sessionTtlMs: 3600_000 });
    assert.equal(accSam.ok, true);

    const invPat = await createProjectInvite(handle.db, projectId, alex.id, { email: pat.email, role: 'reviewer' });
    assert.equal(invPat.ok, true);
    if (!invPat.ok) return;
    const accPat = await acceptInvite(handle.db, invPat.token, { signedInUser: pat, sessionTtlMs: 3600_000 });
    assert.equal(accPat.ok, true);

    // 1. Single document added -> Sam & Pat get document_added; Alex (actor) does NOT.
    const doc1Res = await uploadDocument(alexCookie, projectId, {
      filename: 'S-101.pdf',
      documentNumber: `S-101-${tag}`,
      documentTitle: 'Deck Plan',
      revisionLabel: 'A',
    });
    assert.equal(doc1Res.statusCode, 201);
    const doc1 = doc1Res.json() as { documentId: string; revisionId: string };
    // Mark rev A ready so we can issue a derived revision from it.
    await handle.db
      .updateTable('revisions')
      .set({ processing_status: 'ready', page_count: 1 })
      .where('id', '=', doc1.revisionId)
      .execute();
    const page1Id = randomUUID();
    await handle.db
      .insertInto('pages')
      .values({ id: page1Id, revision_id: doc1.revisionId, position: 0, width: 612, height: 792, rotation: 0 })
      .execute();

    const samAfterDoc1 = await getNotifications(samCookie);
    assert.ok(samAfterDoc1.notifications.some((n) => n.kind === 'document_added' && n.itemId === doc1.documentId && n.groupCount === 1));
    const alexAfterDoc1 = await getNotifications(alexCookie);
    assert.equal(alexAfterDoc1.notifications.some((n) => n.kind === 'document_added'), false);

    // 2. New revision added -> revision_added.
    const revBRes = await uploadDocument(alexCookie, projectId, {
      filename: 'S-101-B.pdf',
      documentId: doc1.documentId,
      revisionLabel: 'B',
    });
    assert.equal(revBRes.statusCode, 201);
    const revB = revBRes.json() as { revisionId: string };
    await handle.db
      .updateTable('revisions')
      .set({ processing_status: 'ready', page_count: 1 })
      .where('id', '=', revB.revisionId)
      .execute();
    const pageBId = randomUUID();
    await handle.db
      .insertInto('pages')
      .values({ id: pageBId, revision_id: revB.revisionId, position: 0, width: 612, height: 792, rotation: 0 })
      .execute();

    // 3. Derived revision issued -> derived_revision_issued.
    const revCRes = await uploadDocument(alexCookie, projectId, {
      filename: 'S-101-C.pdf',
      documentId: doc1.documentId,
      revisionLabel: 'C',
      derivedFromRevisionId: doc1.revisionId,
    });
    assert.equal(revCRes.statusCode, 201);

    // 4. Failing upload (duplicate revision label 'B') -> leaves NO notification.
    const beforeFailCount = (await getNotifications(samCookie)).notifications.length;
    const dupRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/uploads`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        filename: 'dup.pdf',
        totalBytes: MINIMAL_PDF.length,
        expectedSha256: sha256Hex(MINIMAL_PDF),
        documentId: doc1.documentId,
        revisionLabel: 'B',
      },
    });
    assert.equal(dupRes.statusCode, 409);
    assert.equal((await getNotifications(samCookie)).notifications.length, beforeFailCount);

    // 5. Sheet match confirmed -> sheet_match_confirmed.
    await handle.db
      .insertInto('revision_sheet_matches')
      .values({
        revision_id: revB.revisionId,
        document_id: doc1.documentId,
        detected_json: JSON.stringify([]),
        state: 'proposed',
      })
      .execute();
    const confirmRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/documents/${doc1.documentId}/revisions/${revB.revisionId}/sheet-match`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: { rows: [{ pageId: pageBId, choice: { kind: 'new', sheetNumber: 'S-101', title: 'Deck' } }] },
    });
    assert.equal(confirmRes.statusCode, 200, confirmRes.body);

    // 6. Scope revision added -> scope_revision_added.
    const scopeRevRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/scopes/${scopeId}/revisions`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: { revisionId: revB.revisionId },
    });
    assert.equal(scopeRevRes.statusCode, 201, scopeRevRes.body);

    // 7. Review session lifecycle:
    // Create session assigning ONLY Sam -> Sam gets review_session_assigned (NOT review_session_created),
    // Pat gets review_session_created (NOT review_session_assigned), Alex gets NONE.
    const createSessRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        name: 'Structural Check',
        documents: [{ documentId: doc1.documentId, revisionId: doc1.revisionId }],
        reviewerIds: [sam.id],
      },
    });
    assert.equal(createSessRes.statusCode, 201, createSessRes.body);
    const { session: rs } = createSessRes.json() as { session: { id: string; version: number } };

    const samSessNotifs = (await getNotifications(samCookie)).notifications.filter((n) => n.itemId === rs.id);
    assert.deepEqual(
      samSessNotifs.map((n) => n.kind),
      ['review_session_assigned'],
    );
    const patSessNotifs = (await getNotifications(patCookie)).notifications.filter((n) => n.itemId === rs.id);
    assert.deepEqual(
      patSessNotifs.map((n) => n.kind),
      ['review_session_created'],
    );
    const alexSessNotifs = (await getNotifications(alexCookie)).notifications.filter((n) => n.itemId === rs.id);
    assert.equal(alexSessNotifs.length, 0);

    // Update name/note ONLY -> NO new notification.
    const noteOnlyRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${rs.id}`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        version: rs.version,
        name: 'Structural Check Renamed',
        note: 'Minor note',
        dueDate: null,
        documents: [{ documentId: doc1.documentId, revisionId: doc1.revisionId }],
        reviewerIds: [sam.id],
      },
    });
    assert.equal(noteOnlyRes.statusCode, 200, noteOnlyRes.body);
    const rsV2 = (noteOnlyRes.json() as { session: { version: number } }).session;
    assert.equal((await getNotifications(patCookie)).notifications.filter((n) => n.itemId === rs.id).length, 1);

    // Update due date -> Sam gets personal review_session_due_date_changed; Pat gets review_session_updated.
    const dueRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/review-sessions/${rs.id}`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        version: rsV2.version,
        name: 'Structural Check Renamed',
        note: 'Minor note',
        dueDate: '2027-06-15',
        documents: [{ documentId: doc1.documentId, revisionId: doc1.revisionId }],
        reviewerIds: [sam.id],
      },
    });
    assert.equal(dueRes.statusCode, 200, dueRes.body);
    const rsV3 = (dueRes.json() as { session: { version: number } }).session;

    const samAfterDue = (await getNotifications(samCookie)).notifications.filter((n) => n.itemId === rs.id);
    assert.deepEqual(
      samAfterDue.map((n) => n.kind).sort(),
      ['review_session_assigned', 'review_session_due_date_changed'],
    );
    const patAfterDue = (await getNotifications(patCookie)).notifications.filter((n) => n.itemId === rs.id);
    assert.deepEqual(
      patAfterDue.map((n) => n.kind).sort(),
      ['review_session_created', 'review_session_updated'],
    );

    // Sam marks finished -> Alex and Pat get review_session_reviewer_finished; Sam does not.
    const finishRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${rs.id}/finish`,
      headers: { cookie: samCookie, 'content-type': 'application/json' },
      payload: { finished: true },
    });
    assert.equal(finishRes.statusCode, 200, finishRes.body);
    assert.ok((await getNotifications(alexCookie)).notifications.some((n) => n.kind === 'review_session_reviewer_finished'));

    // Close & reopen session -> review_session_closed & review_session_reopened.
    const closeRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${rs.id}/close`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: { version: rsV3.version },
    });
    assert.equal(closeRes.statusCode, 200, closeRes.body);
    const rsV4 = (closeRes.json() as { session: { version: number } }).session;
    const reopenRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions/${rs.id}/reopen`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: { version: rsV4.version },
    });
    assert.equal(reopenRes.statusCode, 200, reopenRes.body);

    // 8. Process settings updated -> process_updated.
    const procGet = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/process`,
      headers: { cookie: alexCookie },
    });
    assert.equal(procGet.statusCode, 200);
    const procView = procGet.json() as { version: string; settings: Record<string, unknown> };
    const procPut = await server.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/process`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        baseVersion: procView.version,
        settings: { ...procView.settings, tickClosesIssue: true },
      },
    });
    assert.equal(procPut.statusCode, 200, procPut.body);

    // 8b. A save that changes only who can close, or only who can change other people's comments.
    const processNotices = async () =>
      (await getNotifications(samCookie, 'limit=100')).notifications.filter((n) => n.kind === 'process_updated').length;
    const saveOnly = async (change: (settings: Record<string, unknown>) => Record<string, unknown>) => {
      const get = await server.app.inject({ method: 'GET', url: `/api/projects/${projectId}/process`, headers: { cookie: alexCookie } });
      const view = get.json() as { version: string; settings: Record<string, unknown> };
      const before = await processNotices();
      const put = await server.app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/process`,
        headers: { cookie: alexCookie, 'content-type': 'application/json' },
        payload: { baseVersion: view.version, settings: change(view.settings) },
      });
      assert.equal(put.statusCode, 200, put.body);
      const saved = put.json() as { version: string };
      assert.notEqual(saved.version, view.version, 'the save must change the settings for this check to mean anything');
      assert.equal((await processNotices()) - before, 1);
    };
    await saveOnly((s) => ({ ...s, closing: { allowedClosers: [{ kind: 'role', role: 'project_admin' }] } }));
    await saveOnly((s) => ({ ...s, reviewersMayEditAny: !s.reviewersMayEditAny }));

    // 9. Role changed -> member_role_changed.
    const roleChanged = await updateProjectMemberRole(handle.db, projectId, alex.id, pat.id, 'viewer');
    assert.equal(roleChanged.ok, true);

    // Verify Sam received all expected kinds.
    const samKinds = new Set((await getNotifications(samCookie, 'limit=100')).notifications.map((n) => n.kind));
    for (const expected of [
      'document_added',
      'revision_added',
      'derived_revision_issued',
      'sheet_match_confirmed',
      'scope_revision_added',
      'review_session_assigned',
      'review_session_due_date_changed',
      'review_session_closed',
      'review_session_reopened',
      'process_updated',
      'member_role_changed',
    ]) {
      assert.ok(samKinds.has(expected), `expected Sam to have kind=${expected}, got ${[...samKinds].join(', ')}`);
    }

    // 10. Document set restriction: hide doc1 from Pat -> Pat loses visibility of doc1 notifications on read!
    const dsId = randomUUID();
    await handle.db
      .insertInto('document_sets')
      .values({ id: dsId, project_id: projectId, name: 'Restricted', members_restricted: true })
      .execute();
    await handle.db
      .insertInto('document_set_documents')
      .values({ document_set_id: dsId, document_id: doc1.documentId })
      .execute();
    await handle.db
      .insertInto('document_set_members')
      .values({ document_set_id: dsId, subject_kind: 'user', subject_id: sam.id })
      .execute();

    // On read: Pat no longer sees any notification pointing to doc1; Sam still does.
    const patAfterRestrict = await getNotifications(patCookie, 'limit=100');
    assert.equal(
      patAfterRestrict.notifications.some((n) => n.itemKind === 'document' && n.itemId === doc1.documentId),
      false,
    );
    const samAfterRestrict = await getNotifications(samCookie, 'limit=100');
    assert.equal(
      samAfterRestrict.notifications.some((n) => n.itemKind === 'document' && n.itemId === doc1.documentId),
      true,
    );

    // On write: uploading rev D to restricted doc1 notifies Sam and does NOT write a row for Pat.
    const revDRes = await uploadDocument(alexCookie, projectId, {
      filename: 'S-101-D.pdf',
      documentId: doc1.documentId,
      revisionLabel: 'D',
    });
    assert.equal(revDRes.statusCode, 201);
    const patDbRowsForRevD = await handle.db
      .selectFrom('user_notifications')
      .select('id')
      .where('recipient_user_id', '=', pat.id)
      .where('kind', '=', 'revision_added')
      .where('item_id', '=', doc1.documentId)
      .execute();
    // Only the earlier rev B row existed before restriction; rev D was not written for Pat.
    assert.equal(patDbRowsForRevD.length, 1);

    // 11. Remove Pat -> Sam gets member_removed; Pat immediately loses access to all project notifications.
    const removed = await removeProjectMember(handle.db, projectId, alex.id, pat.id);
    assert.equal(removed.ok, true);
    const samAfterRemove = await getNotifications(samCookie, 'limit=100');
    assert.ok(samAfterRemove.notifications.some((n) => n.kind === 'member_removed'));
    const patAfterRemove = await getNotifications(patCookie, 'limit=100');
    assert.equal(
      patAfterRemove.notifications.filter((n) => n.projectId === projectId).length,
      0,
    );
  });

  it('groups concurrent uploads safely into one notification and starts a new one after read', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.grp.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const sam = await createLocalUser(handle.db, {
      email: `sam.grp.${tag}@northbridge.example`,
      name: 'Sam Example',
      password: 'fictional-password-1234',
    });
    const [alexSess, samSess] = await Promise.all([
      createSession(handle.db, alex.id, 3600_000),
      createSession(handle.db, sam.id, 3600_000),
    ]);
    const alexCookie = `${sessionCookieName}=${alexSess.token}`;
    const samCookie = `${sessionCookieName}=${samSess.token}`;

    const created = await createProject(handle.db, alex, { name: `Concurrent ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const projectId = created.project.id;

    const inv = await createProjectInvite(handle.db, projectId, alex.id, { email: sam.email, role: 'reviewer' });
    assert.equal(inv.ok, true);
    if (!inv.ok) return;
    await acceptInvite(handle.db, inv.token, { signedInUser: sam, sessionTtlMs: 3600_000 });

    // Upload 5 documents concurrently so their completions race on PostgreSQL.
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        uploadDocument(alexCookie, projectId, {
          filename: `Plan-${i + 1}.pdf`,
          documentNumber: `D-${tag}-${i + 1}`,
          documentTitle: `Plan ${i + 1}`,
        }),
      ),
    );
    for (const r of results) assert.equal(r.statusCode, 201, r.body);

    const samList = await getNotifications(samCookie);
    const docNotifs = samList.notifications.filter((n) => n.kind === 'document_added' && n.projectId === projectId);
    assert.equal(docNotifs.length, 1, 'concurrent uploads must coalesce into a single notification');
    assert.equal(docNotifs[0]!.groupCount, 5);
    assert.equal(docNotifs[0]!.payload.count, 5);
    assert.equal(docNotifs[0]!.itemKind, 'project');
    // Grouped rows must never retain any individual document identifier or title.
    assert.equal('documentId' in docNotifs[0]!.payload, false);
    assert.equal('documentNumber' in docNotifs[0]!.payload, false);
    assert.equal('documentTitle' in docNotifs[0]!.payload, false);
    assert.equal('latestDocumentNumber' in docNotifs[0]!.payload, false);
    assert.equal('latestDocumentTitle' in docNotifs[0]!.payload, false);
    assert.equal(docNotifs[0]!.title.includes('Plan '), false);

    // Mark that grouped notification as read.
    const markRes = await server.app.inject({
      method: 'POST',
      url: `/api/notifications/${docNotifs[0]!.id}/read`,
      headers: { cookie: samCookie },
    });
    assert.equal(markRes.statusCode, 200);

    // Upload one more document -> must NOT modify the read notification; must create a new unread one.
    const extraRes = await uploadDocument(alexCookie, projectId, {
      filename: 'Plan-6.pdf',
      documentNumber: `D-${tag}-6`,
      documentTitle: 'Plan 6',
    });
    assert.equal(extraRes.statusCode, 201);

    const samAfter = await getNotifications(samCookie);
    const docNotifsAfter = samAfter.notifications.filter((n) => n.kind === 'document_added' && n.projectId === projectId);
    assert.equal(docNotifsAfter.length, 2);
    const newest = docNotifsAfter[0]!;
    const earlier = docNotifsAfter[1]!;
    assert.equal(newest.readAt, null);
    assert.equal(newest.groupCount, 1);
    assert.equal(earlier.id, docNotifs[0]!.id);
    assert.notEqual(earlier.readAt, null);
    assert.equal(earlier.groupCount, 5);
  });

  it('paginates notifications with keyset cursor and prunes old read notifications', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.pag.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const created = await createProject(handle.db, alex, { name: `Paginate ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const projectId = created.project.id;

    const baseTime = new Date('2026-06-01T12:00:00.000Z').getTime();
    for (let i = 0; i < 5; i++) {
      const t = new Date(baseTime + i * 1000);
      await handle.db
        .insertInto('user_notifications')
        .values({
          id: `pag-${tag}-${i}`,
          recipient_user_id: alex.id,
          project_id: projectId,
          kind: 'process_updated',
          title: `Notice ${i}`,
          body: `Paginate ${tag}`,
          read_at: i < 2 ? new Date(baseTime - 100 * 24 * 60 * 60 * 1000) : null, // 2 old read, 3 unread
          created_at: t,
          updated_at: t,
        })
        .execute();
    }

    const page1 = await listUserNotifications(handle.db, alex.id, { limit: 2 });
    assert.equal(page1.notifications.length, 2);
    assert.equal(page1.unreadCount, 3);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = await listUserNotifications(handle.db, alex.id, {
      limit: 2,
      before: parseNotificationCursor(page1.nextCursor!)!,
    });
    assert.equal(page2.notifications.length, 2);
    assert.equal(page2.unreadCount, 3);
    assert.equal(page2.hasMore, true);

    const page3 = await listUserNotifications(handle.db, alex.id, {
      limit: 2,
      before: parseNotificationCursor(page2.nextCursor!)!,
    });
    assert.equal(page3.notifications.length, 1);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.nextCursor, null);

    const allIds = [...page1.notifications, ...page2.notifications, ...page3.notifications].map((n) => n.id);
    assert.equal(new Set(allIds).size, 5);

    // Prune read notifications older than 90 days: deletes the 2 old read rows, keeps all 3 unread rows.
    const pruned = await pruneOldReadNotifications(handle.db, 90, new Date(baseTime));
    assert.ok(pruned >= 2);
    const afterPrune = await listUserNotifications(handle.db, alex.id, { limit: 10 });
    assert.equal(afterPrune.notifications.length, 3);
    assert.equal(afterPrune.unreadCount, 3);
  });

  it('does not email for new project-level kinds while preserving emails for existing kinds', async () => {
    emailTransport.clear();
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.mail.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const sam = await createLocalUser(handle.db, {
      email: `sam.mail.${tag}@northbridge.example`,
      name: 'Sam Example',
      password: 'fictional-password-1234',
    });
    const [alexSess] = await Promise.all([createSession(handle.db, alex.id, 3600_000)]);
    const alexCookie = `${sessionCookieName}=${alexSess.token}`;
    const created = await createProject(handle.db, alex, { name: `Mail ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const projectId = created.project.id;
    const inv = await createProjectInvite(handle.db, projectId, alex.id, { email: sam.email, role: 'reviewer' });
    assert.equal(inv.ok, true);
    if (!inv.ok) return;
    await acceptInvite(handle.db, inv.token, { signedInUser: sam, sessionTtlMs: 3600_000 });
    emailTransport.clear();

    // Upload 3 documents -> 0 emails sent.
    let docId = '';
    let revId = '';
    for (let i = 0; i < 3; i++) {
      const res = await uploadDocument(alexCookie, projectId, {
        filename: `M-${i}.pdf`,
        documentNumber: `M-${tag}-${i}`,
        documentTitle: `Mail Doc ${i}`,
      });
      assert.equal(res.statusCode, 201);
      if (i === 0) {
        const body = res.json() as { documentId: string; revisionId: string };
        docId = body.documentId;
        revId = body.revisionId;
      }
    }
    assert.equal(emailTransport.all().length, 0, 'document_added must not send emails');

    // Role change -> 0 emails sent.
    await updateProjectMemberRole(handle.db, projectId, alex.id, sam.id, 'project_admin', { emailTransport });
    assert.equal(emailTransport.all().length, 0, 'member_role_changed must not send emails');

    // Existing kind: review_session_assigned STILL sends email to assigned reviewer.
    await handle.db.updateTable('revisions').set({ processing_status: 'ready', page_count: 1 }).where('id', '=', revId).execute();
    const sessRes = await server.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/review-sessions`,
      headers: { cookie: alexCookie, 'content-type': 'application/json' },
      payload: {
        name: 'Email Check',
        documents: [{ documentId: docId, revisionId: revId }],
        reviewerIds: [sam.id],
      },
    });
    assert.equal(sessRes.statusCode, 201);
    assert.equal(emailTransport.all().length, 1, 'review_session_assigned must still send email');
  });

  it('does not hold up upload completion when a notification sink is slow', async () => {
    const tag = randomUUID().slice(0, 6);
    const slowDir = makeTempDir('rc-slow-sink-');
    let slowServer: ServerInstance | null = null;
    try {
      const slowSink = {
        send: async () => {
          await new Promise((r) => setTimeout(r, 1500));
        },
      };
      const cfg = loadConfig({
        DATABASE_URL: DATABASE_URL!,
        BLOB_DIR: slowDir,
        COOKIE_SECRET: randomBytes(32).toString('hex'),
        LOG_LEVEL: 'silent',
      });
      slowServer = buildServer({
        config: cfg,
        db: handle.db,
        pool: handle.pool,
        logger: createLogger('silent'),
        notifications: slowSink,
      });
      await slowServer.app.ready();

      const alex = await createLocalUser(handle.db, {
        email: `alex.slow.${tag}@northbridge.example`,
        name: 'Alex Example',
        password: 'fictional-password-1234',
      });
      const sam = await createLocalUser(handle.db, {
        email: `sam.slow.${tag}@northbridge.example`,
        name: 'Sam Example',
        password: 'fictional-password-1234',
      });
      const alexSess = await createSession(handle.db, alex.id, 3600_000);
      const cookie = `${cfg.sessionCookieName}=${alexSess.token}`;
      const created = await createProject(handle.db, alex, { name: `Slow ${tag}` });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const inv = await createProjectInvite(handle.db, created.project.id, alex.id, { email: sam.email, role: 'reviewer' });
      assert.equal(inv.ok, true);
      if (!inv.ok) return;
      await acceptInvite(handle.db, inv.token, { signedInUser: sam, sessionTtlMs: 3600_000 });

      const createRes = await slowServer.app.inject({
        method: 'POST',
        url: `/api/projects/${created.project.id}/uploads`,
        headers: { cookie, 'content-type': 'application/json' },
        payload: {
          filename: 'fast.pdf',
          totalBytes: MINIMAL_PDF.length,
          expectedSha256: sha256Hex(MINIMAL_PDF),
        },
      });
      assert.equal(createRes.statusCode, 201);
      const { uploadId } = createRes.json() as { uploadId: string };
      await slowServer.app.inject({
        method: 'PUT',
        url: `/api/projects/${created.project.id}/uploads/${uploadId}/chunks`,
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
        payload: MINIMAL_PDF,
      });

      const t0 = Date.now();
      const completeRes = await slowServer.app.inject({
        method: 'POST',
        url: `/api/projects/${created.project.id}/uploads/${uploadId}/complete`,
        headers: { cookie },
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(completeRes.statusCode, 201);
      assert.ok(elapsedMs < 800, `upload completion waited ${elapsedMs}ms for slow sink`);
    } finally {
      await slowServer?.app.close();
      removeTempDir(slowDir);
    }
  });

  it('background notification polls do not touch sessions.last_seen_at', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.poll.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const sess = await createSession(handle.db, alex.id, 3600_000);
    const cookie = `${sessionCookieName}=${sess.token}`;

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await handle.db
      .updateTable('sessions')
      .set({ last_seen_at: oneHourAgo })
      .where('id', '=', sess.sessionId)
      .execute();

    const bgRes = await server.app.inject({
      method: 'GET',
      url: '/api/notifications?limit=25&background=1',
      headers: { cookie },
    });
    assert.equal(bgRes.statusCode, 200);
    const afterBg = await handle.db
      .selectFrom('sessions')
      .select('last_seen_at')
      .where('id', '=', sess.sessionId)
      .executeTakeFirstOrThrow();
    assert.equal(afterBg.last_seen_at.getTime(), oneHourAgo.getTime(), 'background poll must not bump last_seen_at');

    const fgRes = await server.app.inject({
      method: 'GET',
      url: '/api/notifications?limit=25',
      headers: { cookie },
    });
    assert.equal(fgRes.statusCode, 200);
    const afterFg = await handle.db
      .selectFrom('sessions')
      .select('last_seen_at')
      .where('id', '=', sess.sessionId)
      .executeTakeFirstOrThrow();
    assert.ok(afterFg.last_seen_at.getTime() > oneHourAgo.getTime(), 'foreground request should update last_seen_at');
  });

  it('marks single-side lane-join notices with singleSide=true', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.side.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const sam = await createLocalUser(handle.db, {
      email: `sam.side.${tag}@northbridge.example`,
      name: 'Sam Example',
      password: 'fictional-password-1234',
    });
    const alexSess = await createSession(handle.db, alex.id, 3600_000);
    const alexCookie = `${sessionCookieName}=${alexSess.token}`;
    const created = await createProject(handle.db, alex, { name: `SingleSide ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const inv = await createProjectInvite(handle.db, created.project.id, alex.id, { email: sam.email, role: 'reviewer' });
    assert.equal(inv.ok, true);
    if (!inv.ok) return;
    await acceptInvite(handle.db, inv.token, { signedInUser: sam, sessionTtlMs: 3600_000 });

    const noticesRes = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${created.project.id}/lane-notices`,
      headers: { cookie: alexCookie },
    });
    assert.equal(noticesRes.statusCode, 200);
    const { notices } = noticesRes.json() as { notices: Array<{ singleSide?: boolean; displayName: string }> };
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.singleSide, true);

    const alexNotifs = await getNotifications(alexCookie);
    const laneJoin = alexNotifs.notifications.find((n) => n.kind === 'lane_join' && n.projectId === created.project.id);
    assert.ok(laneJoin);
    assert.equal(laneJoin.payload.singleSide, true);
  });

  it('allows a limited non-superuser role to write, group-update, read, mark read and prune user_notifications', async () => {
    const tag = randomUUID().replaceAll('-', '').slice(0, 8);
    const roleName = `rc_limited_${tag}`;
    const rolePass = 'fictional-limited-pass-99';
    const url = new URL(DATABASE_URL!);
    let limitedHandle: DbHandle | null = null;
    try {
      await handle.pool.query(
        `CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS PASSWORD '${rolePass}'`,
      );
      await handle.pool.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
      await handle.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roleName}`);

      url.username = roleName;
      url.password = rolePass;
      limitedHandle = createDb(url.toString());

      const alex = await createLocalUser(limitedHandle.db, {
        email: `alex.lim.${tag}@northbridge.example`,
        name: 'Alex Example',
        password: 'fictional-password-1234',
      });
      const sam = await createLocalUser(limitedHandle.db, {
        email: `sam.lim.${tag}@northbridge.example`,
        name: 'Sam Example',
        password: 'fictional-password-1234',
      });
      const created = await createProject(limitedHandle.db, alex, { name: `Limited ${tag}` });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const inv = await createProjectInvite(limitedHandle.db, created.project.id, alex.id, { email: sam.email, role: 'reviewer' });
      assert.equal(inv.ok, true);
      if (!inv.ok) return;
      await acceptInvite(limitedHandle.db, inv.token, { signedInUser: sam, sessionTtlMs: 3600_000 });

      const recipient: NotificationRecipient[] = [{ userId: sam.id, email: sam.email }];
      const input = buildDocumentAddedNotification({
        projectId: created.project.id,
        projectName: `Limited ${tag}`,
        actorUserId: alex.id,
        actorName: alex.name,
        documentId: randomUUID(),
        documentNumber: 'L-1',
        documentTitle: 'Limited Plan',
        revisionId: randomUUID(),
        revisionLabel: '1',
      });

      // Insert + grouped update inside transaction as limited role.
      await limitedHandle.db.transaction().execute(async (trx) => {
        await insertUserNotificationsInTx(trx, recipient, input);
        await insertUserNotificationsInTx(trx, recipient, input);
      });

      const list = await listUserNotifications(limitedHandle.db, sam.id);
      const grouped = list.notifications.find((n) => n.kind === 'document_added' && n.projectId === created.project.id);
      assert.ok(grouped);
      assert.equal(grouped.groupCount, 2);

      const marked = await markNotificationRead(limitedHandle.db, sam.id, grouped.id);
      assert.equal(marked, true);

      // Backdate read_at and prune as limited role.
      await limitedHandle.db
        .updateTable('user_notifications')
        .set({ read_at: new Date(Date.now() - 100 * 24 * 60 * 60 * 1000) })
        .where('id', '=', grouped.id)
        .execute();
      const pruned = await pruneOldReadNotifications(limitedHandle.db, 90);
      assert.ok(pruned >= 1);
    } finally {
      await limitedHandle?.close();
      await handle.pool.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
      await handle.pool.query(`DROP OWNED BY ${roleName}`).catch(() => {});
      await handle.pool.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    }
  });

  it('runNotificationInSavepoint isolates a failing notification query so the outer write commits', async () => {
    const tag = randomUUID().slice(0, 6);
    const alex = await createLocalUser(handle.db, {
      email: `alex.sp.${tag}@northbridge.example`,
      name: 'Alex Example',
      password: 'fictional-password-1234',
    });
    const created = await createProject(handle.db, alex, { name: `Savepoint ${tag}` });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const docId = randomUUID();

    await handle.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('documents')
        .values({ id: docId, project_id: created.project.id, number: `SP-${tag}`, title: 'Safe Doc' })
        .execute();

      const res = await runNotificationInSavepoint(trx, undefined, async () => {
        // Simulate a failing SQL query inside the notification lookup/insert path.
        await trx
          .insertInto('user_notifications')
          .values({
            id: randomUUID(),
            recipient_user_id: 'nonexistent-user-id',
            project_id: created.project.id,
            kind: 'document_added',
            title: 'Broken',
            body: 'Broken',
          })
          .execute();
        return 'ok';
      });
      assert.equal(res, null);
    });

    // The outer document insert must still be committed!
    const doc = await handle.db.selectFrom('documents').select('id').where('id', '=', docId).executeTakeFirst();
    assert.ok(doc, 'outer write must commit even when notification savepoint rolls back');
  });
});
