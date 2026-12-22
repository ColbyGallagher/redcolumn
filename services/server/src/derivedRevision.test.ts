import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION } from '@nb/ops';
import pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { addMember, blankPdf, createDocumentFixture, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-35';
const A1 = { width: 842, height: 595 };
const A0 = { width: 1191, height: 842 };

interface Person {
  user: UserProfile;
  cookie: string;
}

interface ListedRevision {
  id: string;
  label: string;
  sheetMatch: string | null;
  derivedFrom: { revisionId: string; label: string; by: string | null; summary: string | null } | null;
}

describe('derived revisions (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_derived_${randomBytes(4).toString('hex')}`;
  let adminPool: pg.Pool;
  let dbHandle: DbHandle;
  let blobDir: string;
  let server: ServerInstance;
  let baseUrl: string;
  let ada: Person;
  let ben: Person;
  let vic: Person;
  let otto: Person;
  let fixture: DocumentFixture;
  /** Otto's own project, which nobody else here belongs to. */
  let elsewhere: DocumentFixture;

  const sourcePdf = blankPdf([A1, A1]);
  const derivedPdf = blankPdf([A1]);

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    dbHandle = createDb(url.toString());
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-derived-');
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

    ada = await person('Ada Admin');
    ben = await person('Ben Reviewer');
    vic = await person('Vic Viewer');
    otto = await person('Otto Outsider');
    fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: ben.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    elsewhere = await createDocumentFixture(dbHandle.db, otto.user);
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

  const call = (who: Person, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { origin: baseUrl, cookie: who.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const create = (who: Person, projectId: string, pdf: Buffer, extra: Record<string, unknown>) =>
    call(who, 'POST', `/api/projects/${projectId}/uploads`, {
      filename: 'S-200.pdf',
      totalBytes: pdf.byteLength,
      expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      ...extra,
    });

  const sendChunk = (who: Person, projectId: string, uploadId: string, pdf: Buffer) =>
    fetch(`${baseUrl}/api/projects/${projectId}/uploads/${uploadId}/chunks`, {
      method: 'PUT',
      headers: { origin: baseUrl, cookie: who.cookie, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
      body: new Uint8Array(pdf),
    });

  async function upload(who: Person, projectId: string, pdf: Buffer, extra: Record<string, unknown>): Promise<{ documentId: string; revisionId: string }> {
    const created = await create(who, projectId, pdf, extra);
    assert.equal(created.status, 201);
    const { uploadId } = (await created.json()) as { uploadId: string };
    assert.equal((await sendChunk(who, projectId, uploadId, pdf)).status, 200);
    const done = await call(who, 'POST', `/api/projects/${projectId}/uploads/${uploadId}/complete`);
    assert.equal(done.status, 201);
    await server.jobRunner.drain();
    return (await done.json()) as { documentId: string; revisionId: string };
  }

  const listed = async (who: Person, documentId: string): Promise<ListedRevision[]> => {
    const res = await call(who, 'GET', `/api/projects/${fixture.projectId}/documents`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { documents: { id: string; revisions: ListedRevision[] }[] };
    return body.documents.find((d) => d.id === documentId)!.revisions;
  };

  const fileOf = async (who: Person, documentId: string, revisionId: string) => {
    const res = await call(who, 'GET', `/api/projects/${fixture.projectId}/documents/${documentId}/revisions/${revisionId}/file`);
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
  };

  const rowsOf = async (revisionId: string) => {
    const rows = async (sql: string) => JSON.stringify((await dbHandle.pool.query(sql, [revisionId])).rows);
    return [
      await rows('SELECT row_to_json(r)::text AS j FROM revisions r WHERE id = $1'),
      await rows('SELECT row_to_json(p)::text AS j FROM pages p WHERE revision_id = $1 ORDER BY position'),
      await rows('SELECT row_to_json(pl)::text AS j FROM placements pl WHERE revision_id = $1 ORDER BY id'),
    ];
  };

  const uploadCount = async () => Number((await dbHandle.pool.query('SELECT count(*)::int AS n FROM document_uploads')).rows[0].n);

  it('lets a project admin issue one, records where it came from, and leaves the source byte-identical', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-200', revisionLabel: 'A' });
    const before = await rowsOf(source.revisionId);
    const fileBefore = await fileOf(ada, source.documentId, source.revisionId);
    assert.deepEqual(fileBefore, sourcePdf);

    const derived = await upload(ada, fixture.projectId, derivedPdf, {
      documentId: source.documentId,
      revisionLabel: 'B',
      derivedFromRevisionId: source.revisionId,
      derivedSummary: '  Deleted page 2  ',
    });
    assert.equal(derived.documentId, source.documentId);

    assert.deepEqual(await rowsOf(source.revisionId), before);
    assert.deepEqual(await fileOf(ada, source.documentId, source.revisionId), fileBefore);
    assert.deepEqual(await fileOf(ada, source.documentId, derived.revisionId), derivedPdf);

    const row = await dbHandle.db.selectFrom('revisions').select(['derived_from_revision_id', 'derived_summary', 'issued_by']).where('id', '=', derived.revisionId).executeTakeFirstOrThrow();
    assert.deepEqual({ ...row }, { derived_from_revision_id: source.revisionId, derived_summary: 'Deleted page 2', issued_by: ada.user.id });

    // Everyone who sees the document sees where the revision came from; it waits for its sheets
    // to be confirmed like any later revision.
    const revisions = await listed(vic, source.documentId);
    assert.deepEqual(
      revisions.map((r) => [r.label, r.sheetMatch, r.derivedFrom]),
      [
        ['A', null, null],
        ['B', 'proposed', { revisionId: source.revisionId, label: 'A', by: 'Ada Admin', summary: 'Deleted page 2' }],
      ],
    );
    // Where it came from can no more be rewritten than the rest of the revision.
    await assert.rejects(dbHandle.pool.query('UPDATE revisions SET derived_summary = $1 WHERE id = $2', ['Something else', derived.revisionId]), /immutable/);
    await assert.rejects(dbHandle.pool.query('UPDATE revisions SET derived_from_revision_id = NULL WHERE id = $1', [derived.revisionId]), /immutable/);
  });

  it('puts nothing made on the source revision into the new one', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-206', revisionLabel: 'A' });
    const pageId = (await dbHandle.db.selectFrom('pages').select('id').where('revision_id', '=', source.revisionId).where('position', '=', 0).executeTakeFirstOrThrow()).id;
    // A reviewer's comment that has not been released to anyone.
    const secret = 'Unreleased note about the east footing';
    const markupId = randomUUID();
    const batchId = randomUUID();
    const op = (type: string, entityId: string, payload: unknown) => ({ schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: source.documentId, batchId, batchSize: 2, type, entityId, payload });
    const submitted = await call(ben, 'POST', `/api/projects/${fixture.projectId}/streams/${source.documentId}/ops`, {
      ops: [
        op('markup.create', markupId, { scopeId: fixture.scopeId, type: 'cloud', content: { comment: secret, style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } } }),
        op('placement.create', randomUUID(), { markupId, revisionId: source.revisionId, pageId, geometry: { points: [[10, 10], [50, 50]] }, method: 'original', state: 'confirmed', confidence: 1 }),
      ],
    });
    assert.equal(submitted.status, 200);
    const onSource = await rowsOf(source.revisionId);
    assert.equal((JSON.parse(onSource[2]!) as unknown[]).length, 1);

    const derived = await upload(ada, fixture.projectId, derivedPdf, { documentId: source.documentId, revisionLabel: 'B', derivedFromRevisionId: source.revisionId });

    // The comment stays where it was made, and the new file is only what was sent.
    assert.deepEqual(await rowsOf(source.revisionId), onSource);
    assert.equal((await rowsOf(derived.revisionId))[2], '[]');
    assert.deepEqual(await fileOf(vic, source.documentId, derived.revisionId), derivedPdf);
    assert.equal(JSON.stringify(await listed(vic, source.documentId)).includes(secret), false);
  });

  it('still lets a document with a derived revision be deleted whole', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-205', revisionLabel: 'A' });
    await upload(ada, fixture.projectId, derivedPdf, { documentId: source.documentId, revisionLabel: 'B', derivedFromRevisionId: source.revisionId });
    await dbHandle.db.deleteFrom('documents').where('id', '=', source.documentId).execute();
    assert.deepEqual(await dbHandle.db.selectFrom('revisions').select('id').where('document_id', '=', source.documentId).execute(), []);
  });

  it('refuses everyone but a project admin, whatever they name as the source', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-201', revisionLabel: 'A' });
    const uploads = await uploadCount();
    for (const who of [ben, vic]) {
      for (const derivedFromRevisionId of [source.revisionId, elsewhere.revisionId, randomUUID()]) {
        const res = await create(who, fixture.projectId, derivedPdf, { documentId: source.documentId, revisionLabel: 'B', derivedFromRevisionId });
        assert.equal(res.status, 403);
        assert.deepEqual(await res.json(), { error: 'forbidden' });
      }
    }
    assert.equal(await uploadCount(), uploads);
    // A reviewer may still add an ordinary revision, which claims no source.
    const plain = await upload(ben, fixture.projectId, derivedPdf, { documentId: source.documentId, revisionLabel: 'B' });
    assert.deepEqual((await listed(ben, source.documentId)).find((r) => r.id === plain.revisionId)!.derivedFrom, null);
  });

  it('keeps other documents and projects behind the same answer as nothing there', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-202', revisionLabel: 'A' });
    const uploads = await uploadCount();
    const attempt = async (who: Person, projectId: string, documentId: string, derivedFromRevisionId: string) => {
      const res = await create(who, projectId, derivedPdf, { documentId, revisionLabel: 'B', derivedFromRevisionId });
      return [res.status, await res.json()];
    };
    const nothing = [404, { error: 'revision_not_found' }];
    // A revision of another project, of another document of this one, and one that does not exist.
    assert.deepEqual(await attempt(ada, fixture.projectId, source.documentId, elsewhere.revisionId), nothing);
    assert.deepEqual(await attempt(ada, fixture.projectId, source.documentId, fixture.revisionId), nothing);
    assert.deepEqual(await attempt(ada, fixture.projectId, source.documentId, randomUUID()), nothing);
    // Another project's document named in this one.
    assert.deepEqual(await attempt(ada, fixture.projectId, elsewhere.documentId, elsewhere.revisionId), [404, { error: 'document_not_found' }]);
    // Someone outside the project learns nothing, admin of their own or not.
    assert.deepEqual(await attempt(otto, fixture.projectId, source.documentId, source.revisionId), [404, { error: 'project_not_found' }]);
    assert.equal(await uploadCount(), uploads);
  });

  it('refuses a source the server has not read, and a malformed request', async () => {
    const source = await upload(ada, fixture.projectId, sourcePdf, { documentNumber: 'S-203', revisionLabel: 'A' });
    const base = { documentId: source.documentId, revisionLabel: 'B', derivedFromRevisionId: source.revisionId };
    const status = async (extra: Record<string, unknown>) => {
      const res = await create(ada, fixture.projectId, derivedPdf, extra);
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    assert.deepEqual(await status({ ...base, documentId: undefined }), [400, 'invalid_derived_from']);
    assert.deepEqual(await status({ ...base, derivedFromRevisionId: 7 }), [400, 'invalid_derived_from']);
    assert.deepEqual(await status({ ...base, derivedSummary: 'x'.repeat(501) }), [400, 'invalid_derived_summary']);
    assert.deepEqual(await status({ documentId: source.documentId, revisionLabel: 'B', derivedSummary: 'No source' }), [400, 'invalid_derived_summary']);

    const unread = randomUUID();
    await dbHandle.db
      .insertInto('revisions')
      .values({ id: unread, document_id: source.documentId, label: 'unread', file_sha256: 'b'.repeat(64), file_size: 1, page_count: 0, processing_status: 'processing', processing_error: null, issued_by: ada.user.id, issued_at: new Date() })
      .execute();
    assert.deepEqual(await status({ ...base, derivedFromRevisionId: unread }), [409, 'revision_not_ready']);
  });

  it('checks the role again when the upload completes', async () => {
    const cleo = await person('Cleo Controller');
    await addMember(dbHandle.db, fixture, cleo.user.id, 'project_admin');
    const source = await upload(cleo, fixture.projectId, sourcePdf, { documentNumber: 'S-204', revisionLabel: 'A' });
    const created = await create(cleo, fixture.projectId, derivedPdf, { documentId: source.documentId, revisionLabel: 'B', derivedFromRevisionId: source.revisionId });
    assert.equal(created.status, 201);
    const { uploadId } = (await created.json()) as { uploadId: string };
    assert.equal((await sendChunk(cleo, fixture.projectId, uploadId, derivedPdf)).status, 200);

    // A reviewer may still upload, but may no longer issue this one.
    await dbHandle.db.updateTable('project_members').set({ role: 'reviewer' }).where('project_id', '=', fixture.projectId).where('user_id', '=', cleo.user.id).execute();
    const done = await call(cleo, 'POST', `/api/projects/${fixture.projectId}/uploads/${uploadId}/complete`);
    assert.equal(done.status, 403);
    assert.deepEqual((await listed(ada, source.documentId)).map((r) => r.label), ['A']);
  });
});
