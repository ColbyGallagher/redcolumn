import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { blankPdf, createDocumentFixture, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-34';
const A1 = { width: 842, height: 595 };

interface Person {
  user: UserProfile;
  cookie: string;
}

interface View {
  kind: string;
  canAdd: boolean;
  documents: { id: string; included: { id: string }[]; newer: { id: string; blocker: string | null }[] }[];
}

describe('adding a newer revision to a review or session (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_scope_revisions_${randomBytes(4).toString('hex')}`;
  let adminPool: pg.Pool;
  let dbHandle: DbHandle;
  let blobDir: string;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    dbHandle = createDb(url.toString());
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-scope-revisions-');
    const config = loadConfig({
      DATABASE_URL: url.toString(),
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '1000',
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  });

  after(async () => {
    await server?.app.close();
    await dbHandle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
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

  const call = (who: Person | null, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        origin: baseUrl,
        ...(who ? { cookie: who.cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** Uploads a one-page PDF as a new revision through the upload routes and waits for it to be read. */
  async function uploadRevision(who: Person, projectId: string, documentId: string, label: string): Promise<string> {
    const pdf = blankPdf([A1]);
    const uploads = `/api/projects/${projectId}/uploads`;
    const created = await call(who, 'POST', uploads, {
      filename: 'S-100.pdf',
      totalBytes: pdf.byteLength,
      expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      documentId,
      revisionLabel: label,
    });
    assert.equal(created.status, 201);
    const { uploadId } = (await created.json()) as { uploadId: string };
    const chunk = await fetch(`${baseUrl}${uploads}/${uploadId}/chunks`, {
      method: 'PUT',
      headers: { origin: baseUrl, cookie: who.cookie, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
      body: new Uint8Array(pdf),
    });
    assert.equal(chunk.status, 200);
    const done = await call(who, 'POST', `${uploads}/${uploadId}/complete`);
    assert.equal(done.status, 201);
    await server.jobRunner.drain();
    return ((await done.json()) as { revisionId: string }).revisionId;
  }

  async function confirmSheets(who: Person, fixture: DocumentFixture, revisionId: string): Promise<void> {
    const pages = await dbHandle.db.selectFrom('pages').select('id').where('revision_id', '=', revisionId).execute();
    const res = await call(who, 'POST', `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${revisionId}/sheet-match`, {
      rows: pages.map((p) => ({ pageId: p.id, choice: { kind: 'none' } })),
    });
    assert.equal(res.status, 200);
  }

  const pathOf = (projectId: string, scopeId: string) => `/api/projects/${projectId}/scopes/${scopeId}/revisions`;

  async function view(who: Person, fixture: DocumentFixture, scopeId = fixture.scopeId): Promise<View> {
    const res = await call(who, 'GET', pathOf(fixture.projectId, scopeId));
    assert.equal(res.status, 200);
    return (await res.json()) as View;
  }

  /** The fixture document as a view lists it: what is included, and what is newer with why it cannot be added. */
  const listed = (v: View, documentId: string) => {
    const d = v.documents.find((doc) => doc.id === documentId)!;
    return { included: d.included.map((r) => r.id), newer: d.newer.map((r) => [r.id, r.blocker]) };
  };

  const named = async (scopeId: string) =>
    (await dbHandle.db.selectFrom('scope_revisions').select('revision_id').where('scope_id', '=', scopeId).execute())
      .map((r) => r.revision_id)
      .sort();

  const additions = (projectId: string) =>
    dbHandle.db
      .selectFrom('events')
      .select(['actor_id', 'entity_id', 'payload_json'])
      .where('stream_id', '=', projectId)
      .where('op_type', '=', 'scope.revision_added')
      .execute();

  /** An open comment on the fixture's first revision. */
  async function comment(who: Person, fixture: DocumentFixture): Promise<void> {
    const markupId = randomUUID();
    const actor = { userId: who.user.id, partyId: null, groupId: null };
    const batch: Operation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: `b-${markupId}`,
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        payload: { scopeId: fixture.scopeId, type: 'cloud', content: { subject: 'Stair', comment: 'Check the landing width', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } } },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: `b-${markupId}`,
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: randomUUID(),
        payload: { markupId, revisionId: fixture.revisionId, pageId: fixture.pageIds[0]!, geometry: { points: [[20, 20], [90, 70]] }, method: 'original', state: 'confirmed', confidence: 1 },
      },
    ];
    assert.equal((await server.pipeline.submitBatch(batch, actor)).ok, true);
    const issue = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'issue.create',
        entityId: randomUUID(),
        payload: { scopeId: fixture.scopeId, markupIds: [markupId], status: 'open', title: '' },
      },
      actor,
    );
    assert.equal(issue.ok, true);
  }

  /** Everything about the comments: their rows, who may see them, and what `reader` is shown. */
  async function comments(fixture: DocumentFixture, reader: Person): Promise<string[]> {
    const rows = async (table: string) =>
      JSON.stringify((await dbHandle.pool.query(`SELECT row_to_json(t)::text AS j FROM ${table} t ORDER BY 1`)).rows);
    const base = `/api/projects/${fixture.projectId}`;
    const snapshot = await call(reader, 'GET', `${base}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`);
    assert.equal(snapshot.status, 200);
    const register = await call(reader, 'GET', `${base}/register`);
    assert.equal(register.status, 200);
    return [
      await rows('markups'),
      await rows('placements'),
      await rows('issues'),
      await rows('item_versions'),
      await rows('item_access'),
      await rows('item_draft_access'),
      await rows('releases'),
      await snapshot.text(),
      JSON.stringify(((await register.json()) as { entries: unknown }).entries),
    ];
  }

  it('changes nothing until a project admin adds the newer revision, which joins the earlier one', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const vic = await person('Vic Viewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: ben.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    await comment(ben, fixture);
    const before = await comments(fixture, vic);
    assert.deepEqual(listed(await view(ada, fixture), fixture.documentId), { included: [fixture.revisionId], newer: [] });

    // A newer revision arrives. The scope does not switch to it, or gain it, by itself.
    const second = await uploadRevision(ben, fixture.projectId, fixture.documentId, '2');
    const unchanged = async () => {
      assert.deepEqual(await named(fixture.scopeId), []);
      assert.deepEqual(await additions(fixture.projectId), []);
    };
    await unchanged();
    assert.deepEqual(await comments(fixture, vic), before);
    assert.deepEqual(listed(await view(vic, fixture), fixture.documentId), {
      included: [fixture.revisionId],
      newer: [[second, 'sheets_not_confirmed']],
    });

    const path = pathOf(fixture.projectId, fixture.scopeId);
    const unconfirmed = await call(ada, 'POST', path, { revisionId: second });
    assert.equal(unconfirmed.status, 409);
    assert.deepEqual(await unconfirmed.json(), { error: 'sheets_not_confirmed' });
    await unchanged();
    await confirmSheets(ada, fixture, second);
    await unchanged();

    // Members who do not manage the review see the notice but cannot act on it.
    assert.equal((await view(ben, fixture)).canAdd, false);
    assert.equal((await view(vic, fixture)).canAdd, false);
    assert.equal((await view(ada, fixture)).canAdd, true);
    for (const who of [ben, vic]) {
      const res = await call(who, 'POST', path, { revisionId: second });
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { error: 'forbidden' });
    }
    await unchanged();

    const woken: string[] = [];
    const stop = server.broadcaster.subscribe(fixture.projectId, (event) => woken.push(String(event.opType)));
    const added = await call(ada, 'POST', path, { revisionId: second });
    stop();
    assert.equal(added.status, 201);
    assert.deepEqual(await added.json(), { added: true });
    assert.deepEqual(woken, ['scope.revision_added']);
    // Both: the first is not swapped out.
    assert.deepEqual(await named(fixture.scopeId), [fixture.revisionId, second].sort());
    assert.deepEqual(listed(await view(vic, fixture), fixture.documentId), { included: [fixture.revisionId, second], newer: [] });
    const [event, ...rest] = await additions(fixture.projectId);
    assert.deepEqual(rest, []);
    assert.equal(event!.actor_id, ada.user.id);
    assert.equal(event!.entity_id, fixture.scopeId);
    assert.deepEqual(event!.payload_json, {
      type: 'scope.revision_added',
      scopeId: fixture.scopeId,
      documentId: fixture.documentId,
      revisionId: second,
      label: '2',
      recordedRevisionIds: [fixture.revisionId, second],
    });

    // No markup, placement or access row moved, and the viewer is shown what they were before.
    assert.deepEqual(await comments(fixture, vic), before);

    // Asked again, it says so and records nothing more.
    const again = await call(ada, 'POST', path, { revisionId: second });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { added: false });
    assert.equal((await additions(fixture.projectId)).length, 1);
  });

  it('starts a session on the last revision whose sheets were confirmed, and stays there', async () => {
    const ada = await person('Ada Sheets');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const second = await uploadRevision(ada, fixture.projectId, fixture.documentId, '2');

    // Made while the second revision's sheets are still only proposed.
    const later = randomUUID();
    await dbHandle.db
      .insertInto('scopes')
      .values({
        id: later,
        project_id: fixture.projectId,
        kind: 'session',
        parent_review_id: null,
        document_set_id: null,
        name: 'Roof session',
        default_draft_visibility: 'lane',
        auto_release_on_create: true,
        numbering_mode: 'on_create',
        tick_closes_issue: false,
        allow_amendment_while_open: true,
        closing_json: JSON.stringify({ allowedClosers: [] }),
        session_state: 'open',
      })
      .execute();
    assert.deepEqual(listed(await view(ada, fixture, later), fixture.documentId), {
      included: [fixture.revisionId],
      newer: [[second, 'sheets_not_confirmed']],
    });

    // Confirming them afterwards makes it addable, and does not move the session onto it.
    await confirmSheets(ada, fixture, second);
    assert.deepEqual(listed(await view(ada, fixture, later), fixture.documentId), {
      included: [fixture.revisionId],
      newer: [[second, null]],
    });
    assert.deepEqual(await named(later), []);
  });

  it('tells only the people on a session’s sides about it, and nothing about an archived project', async () => {
    const ada = await person('Ada Sides');
    const cara = await person('Cara Onside');
    const ben = await person('Ben Elsewhere');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: cara.user.id, role: 'reviewer' },
      { userId: ben.user.id, role: 'reviewer' },
    ]);
    const session = randomUUID();
    const lane = randomUUID();
    await dbHandle.db
      .insertInto('scopes')
      .values({
        id: session,
        project_id: fixture.projectId,
        kind: 'session',
        parent_review_id: null,
        document_set_id: null,
        name: 'Facade session',
        default_draft_visibility: 'lane',
        auto_release_on_create: true,
        numbering_mode: 'on_create',
        tick_closes_issue: false,
        allow_amendment_while_open: true,
        closing_json: JSON.stringify({ allowedClosers: [{ kind: 'role', role: 'project_admin' }] }),
        session_state: 'open',
      })
      .execute();
    await dbHandle.db
      .insertInto('lanes')
      .values({ id: lane, project_id: fixture.projectId, scope_id: session, name: 'Facade', position: 0, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    for (const who of [ada, cara]) {
      await dbHandle.db.insertInto('lane_members').values({ lane_id: lane, subject_kind: 'user', subject_id: who.user.id }).execute();
    }
    // Issued after the session was made, so it is not in it yet.
    const second = await uploadRevision(ada, fixture.projectId, fixture.documentId, '2');
    await confirmSheets(ada, fixture, second);
    const told = async (kind: 'scope_revision_added' | 'process_updated') =>
      (await dbHandle.db.selectFrom('user_notifications').select('recipient_user_id').where('project_id', '=', fixture.projectId).where('kind', '=', kind).execute())
        .map((row) => row.recipient_user_id);

    assert.equal((await call(ada, 'POST', pathOf(fixture.projectId, session), { revisionId: second })).status, 201);
    assert.deepEqual(await told('scope_revision_added'), [cara.user.id]);

    const processPath = `/api/projects/${fixture.projectId}/process`;
    const current = (await (await call(ada, 'GET', `${processPath}?scopeId=${session}`)).json()) as { version: string; settings: Record<string, unknown> };
    const saved = await call(ada, 'PUT', processPath, { scopeId: session, settings: { ...current.settings, tickClosesIssue: true }, baseVersion: current.version });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual(await told('process_updated'), [cara.user.id]);

    const inbox = async () => (await (await call(cara, 'GET', '/api/notifications')).json()) as { notifications: { projectId: string; kind: string }[]; unreadCount: number };
    const before = await inbox();
    // The upload and its sheets are the project's; the other two are the session's.
    assert.deepEqual(before.notifications.map((n) => n.kind).sort(), ['process_updated', 'revision_added', 'scope_revision_added', 'sheet_match_confirmed']);
    assert.equal(before.unreadCount, 4);
    await dbHandle.db.updateTable('projects').set({ archived_at: new Date() }).where('id', '=', fixture.projectId).execute();
    const after = await inbox();
    assert.deepEqual([after.notifications.length, after.unreadCount], [0, 0]);
  });

  it('keeps other projects and other sides out, and refuses what cannot be added', async () => {
    const ada = await person('Ada Walls');
    const cara = await person('Cara Otherside');
    const otto = await person('Otto Outsider');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const elsewhere = await createDocumentFixture(dbHandle.db, otto.user);
    const second = await uploadRevision(ada, fixture.projectId, fixture.documentId, '2');
    await confirmSheets(ada, fixture, second);
    const theirs = await uploadRevision(otto, elsewhere.projectId, elsewhere.documentId, '2');
    await confirmSheets(otto, elsewhere, theirs);

    // Cara is on the project, and on the side of a second session only.
    const otherScope = randomUUID();
    const otherLane = randomUUID();
    await dbHandle.db
      .insertInto('scopes')
      .values({
        id: otherScope,
        project_id: fixture.projectId,
        kind: 'session',
        parent_review_id: null,
        document_set_id: null,
        name: 'Facade session',
        default_draft_visibility: 'lane',
        auto_release_on_create: true,
        numbering_mode: 'on_create',
        tick_closes_issue: false,
        allow_amendment_while_open: true,
        closing_json: JSON.stringify({ allowedClosers: [] }),
        session_state: 'open',
      })
      .execute();
    await dbHandle.db
      .insertInto('lanes')
      .values({ id: otherLane, project_id: fixture.projectId, scope_id: otherScope, name: 'Facade', position: 0, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    await dbHandle.db
      .insertInto('project_members')
      .values({ project_id: fixture.projectId, user_id: cara.user.id, party_id: null, role: 'reviewer', state: 'active', updated_at: new Date() })
      .execute();
    await dbHandle.db.insertInto('lane_members').values({ lane_id: otherLane, subject_kind: 'user', subject_id: cara.user.id }).execute();

    const path = pathOf(fixture.projectId, fixture.scopeId);
    const answer = async (who: Person | null, method: string, at: string, revisionId?: string) => {
      const res = await call(who, method, at, revisionId === undefined ? undefined : { revisionId });
      return [res.status, await res.json()];
    };
    const notFound = [404, { error: 'not_found' }];

    // A scope the person is not in, one that does not exist, and one of another project are alike.
    for (const at of [path, pathOf(fixture.projectId, randomUUID()), pathOf(fixture.projectId, elsewhere.scopeId)]) {
      assert.deepEqual(await answer(cara, 'GET', at), notFound);
      assert.deepEqual(await answer(cara, 'POST', at, second), notFound);
    }
    assert.deepEqual(await answer(otto, 'GET', path), notFound);
    assert.deepEqual(await answer(otto, 'POST', path, second), notFound);
    // Nor through a project of his own.
    assert.deepEqual(await answer(otto, 'GET', pathOf(elsewhere.projectId, fixture.scopeId)), notFound);
    assert.deepEqual(await answer(otto, 'POST', pathOf(elsewhere.projectId, fixture.scopeId), theirs), notFound);
    assert.deepEqual(await answer(null, 'GET', path), [401, { error: 'unauthenticated' }]);
    assert.deepEqual(await answer(null, 'POST', path, second), [401, { error: 'unauthenticated' }]);
    assert.deepEqual(await answer(ada, 'POST', path), [400, { error: 'invalid_revision_id' }]);

    // Another project's revision is the same as none.
    for (const revisionId of [theirs, elsewhere.revisionId, randomUUID()]) {
      assert.deepEqual(await answer(ada, 'POST', path, revisionId), [404, { error: 'revision_not_found' }]);
    }

    // Revisions the server has not read, or could not.
    const processing = randomUUID();
    const failed = randomUUID();
    for (const [id, label, status] of [[processing, '3', 'processing'], [failed, '4', 'failed']] as const) {
      await dbHandle.db
        .insertInto('revisions')
        .values({ id, document_id: fixture.documentId, label, file_sha256: 'b'.repeat(64), file_size: 1, page_count: 0, processing_status: status, processing_error: null, issued_by: ada.user.id, issued_at: new Date() })
        .execute();
      assert.deepEqual(await answer(ada, 'POST', path, id), [409, { error: 'revision_not_ready' }]);
    }

    for (const state of ['locked', 'closed'] as const) {
      await dbHandle.db.updateTable('scopes').set({ session_state: state }).where('id', '=', fixture.scopeId).execute();
      assert.equal((await view(ada, fixture)).canAdd, false);
      assert.deepEqual(await answer(ada, 'POST', path, second), [409, { error: 'session_not_open' }]);
    }
    await dbHandle.db.updateTable('scopes').set({ session_state: 'open' }).where('id', '=', fixture.scopeId).execute();
    assert.deepEqual(await named(fixture.scopeId), []);
    assert.deepEqual(await additions(fixture.projectId), []);

    // Cara reads her own session, which was made after the second revision was read, so it starts on
    // that one. Adding to the first session writes nothing to hers.
    assert.deepEqual(await answer(ada, 'POST', path, second), [201, { added: true }]);
    assert.deepEqual(listed(await view(cara, fixture, otherScope), fixture.documentId), {
      included: [second],
      // The failed one is not offered.
      newer: [[processing, 'revision_not_ready']],
    });
    assert.deepEqual(await named(otherScope), []);
  });
});
