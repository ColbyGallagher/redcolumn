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
import { runPdfInspectJob } from './pdfJob.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { blankPdf, createDocumentFixture, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-31';
const A1 = { width: 842, height: 595 };
const A0 = { width: 1191, height: 842 };

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('matching a new revision to sheets (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_sheet_match_${randomBytes(4).toString('hex')}`;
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
    blobDir = makeTempDir('rc-sheet-match-');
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

  /** Uploads `pdf` to the project through the upload routes and waits for the server to read it. */
  async function upload(who: Person, projectId: string, pdf: Buffer, extra: Record<string, unknown>): Promise<{ documentId: string; revisionId: string }> {
    const uploads = `/api/projects/${projectId}/uploads`;
    const created = await call(who, 'POST', uploads, {
      filename: 'S-100.pdf',
      totalBytes: pdf.byteLength,
      expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      ...extra,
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
    return (await done.json()) as { documentId: string; revisionId: string };
  }

  const text = async (reader: Person, path: string) => {
    const res = await call(reader, 'GET', path);
    assert.equal(res.status, 200, path);
    return res.text();
  };

  /** The live register as text, without the time it was read at. */
  const registerText = async (fixture: DocumentFixture, reader: Person) => {
    const register = JSON.parse(await text(reader, `/api/projects/${fixture.projectId}/register`)) as Record<string, unknown>;
    assert.equal(typeof register.generatedAt, 'string');
    delete register.generatedAt;
    return JSON.stringify(register);
  };

  /** Everything of revision 1 that must never change, as the database and the routes give it. */
  async function earlierState(fixture: DocumentFixture, reader: Person): Promise<string[]> {
    const rows = async (sql: string) => JSON.stringify((await dbHandle.pool.query(sql, [fixture.revisionId])).rows);
    const register = JSON.parse(await text(reader, `/api/projects/${fixture.projectId}/register`)) as { entries: unknown };
    return [
      await rows('SELECT row_to_json(r)::text AS j FROM revisions r WHERE id = $1'),
      await rows('SELECT row_to_json(p)::text AS j FROM pages p WHERE revision_id = $1 ORDER BY position'),
      await rows('SELECT row_to_json(s)::text AS j FROM sheets s WHERE id IN (SELECT sheet_id FROM pages WHERE revision_id = $1) ORDER BY id'),
      await rows('SELECT row_to_json(pl)::text AS j FROM placements pl WHERE revision_id = $1 ORDER BY id'),
      // Every register row: its issues sit on revision 1. (The register's list of documents names
      // each one's latest revision, which an upload rightly moves on.)
      JSON.stringify(register.entries),
      await text(reader, `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`),
    ];
  }

  it('proposes a match, keeps it a suggestion until a project admin confirms, and leaves revision 1 byte-identical', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const vic = await person('Vic Viewer');
    const otto = await person('Otto Outsider');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: ben.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    // Otto runs a project of his own, and is no member of this one.
    const elsewhere = await createDocumentFixture(dbHandle.db, otto.user);

    // Revision 1 as a first upload leaves it: three A1 pages on sheets S-101, S-102 and S-103.
    const thirdPage = randomUUID();
    await dbHandle.db.insertInto('pages').values({ id: thirdPage, revision_id: fixture.revisionId, sheet_id: null, position: 2, ...A1, rotation: 0 }).execute();
    const pageIds = [...fixture.pageIds, thirdPage];
    const sheetIds = ['sh-101', 'sh-102', 'sh-103'];
    for (const [i, id] of sheetIds.entries()) {
      await dbHandle.db.insertInto('sheets').values({ id, document_id: fixture.documentId, sheet_number: `S-10${i + 1}`, title: null }).execute();
      await dbHandle.db.updateTable('pages').set({ sheet_id: id }).where('id', '=', pageIds[i]!).execute();
    }

    // An open comment on revision 1, with its placement and issue.
    const markupId = randomUUID();
    const issueId = randomUUID();
    const actor = { userId: ada.user.id, partyId: null, groupId: null };
    const batch: Operation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-rev1',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        payload: { scopeId: fixture.scopeId, type: 'cloud', content: { subject: 'Stair', comment: 'Check the landing width', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } } },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-rev1',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: randomUUID(),
        payload: { markupId, revisionId: fixture.revisionId, pageId: pageIds[1]!, geometry: { points: [[20, 20], [90, 70]] }, method: 'original', state: 'confirmed', confidence: 1 },
      },
    ];
    assert.equal((await server.pipeline.submitBatch(batch, actor)).ok, true);
    const issue = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'issue.create',
        entityId: issueId,
        payload: { scopeId: fixture.scopeId, markupIds: [markupId], status: 'open', title: '' },
      },
      actor,
    );
    assert.equal(issue.ok, true);

    const before = await earlierState(fixture, ada);

    // Revision 2, uploaded by a reviewer: S-101 kept, an unnumbered A1 page where S-102 was, and an
    // A0 page numbered S-104 where S-103 was.
    const { revisionId } = await upload(ben, fixture.projectId, blankPdf([A1, A1, A0]), {
      documentId: fixture.documentId,
      revisionLabel: '2',
      sheetSuggestions: [
        { pageIndex: 0, sheetNumber: 's-101', title: null },
        { pageIndex: 2, sheetNumber: 'S-104', title: 'Sections' },
      ],
    });
    const newPages = (await dbHandle.db.selectFrom('pages').select(['id', 'sheet_id']).where('revision_id', '=', revisionId).orderBy('position').execute());
    assert.equal(newPages.length, 3);
    // Nothing is matched yet, and no sheet was added.
    assert.deepEqual(newPages.map((p) => p.sheet_id), [null, null, null]);
    assert.equal((await dbHandle.db.selectFrom('sheets').select('id').where('document_id', '=', fixture.documentId).execute()).length, 3);

    const list = (await (await call(ben, 'GET', `/api/projects/${fixture.projectId}/documents`)).json()) as {
      documents: { id: string; revisions: { id: string; sheetMatch: string | null }[] }[];
    };
    const listed = list.documents.find((d) => d.id === fixture.documentId)!;
    assert.deepEqual(listed.revisions.map((r) => [r.id, r.sheetMatch]), [[fixture.revisionId, null], [revisionId, 'proposed']]);

    const matchPath = `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${revisionId}/sheet-match`;
    const proposed = await call(ben, 'GET', matchPath);
    assert.equal(proposed.status, 200);
    const view = (await proposed.json()) as {
      state: string;
      canConfirm: boolean;
      rows: { pageId: string; choice: unknown; confidence: string | null; reason: string }[];
      missingSheetIds: string[];
      sheets: { id: string; sheetNumber: string }[];
    };
    assert.equal(view.state, 'proposed');
    assert.equal(view.canConfirm, false);
    assert.deepEqual(view.sheets.map((s) => s.sheetNumber), ['S-101', 'S-102', 'S-103']);
    assert.deepEqual(
      view.rows.map((r) => [r.pageId, r.choice, r.confidence, r.reason]),
      [
        [newPages[0]!.id, { kind: 'sheet', sheetId: 'sh-101' }, 'high', 'sheet_number'],
        [newPages[1]!.id, { kind: 'sheet', sheetId: 'sh-102' }, 'low', 'position_and_size'],
        [newPages[2]!.id, { kind: 'new', sheetNumber: 'S-104', title: 'Sections' }, null, 'new_number'],
      ],
    );
    assert.deepEqual(view.missingSheetIds, ['sh-103']);
    assert.equal(((await (await call(ada, 'GET', matchPath)).json()) as { canConfirm: boolean }).canConfirm, true);

    // Ada changes the second row: that page is not S-102 after all.
    const confirmation = {
      rows: [
        { pageId: newPages[0]!.id, choice: { kind: 'sheet', sheetId: 'sh-101' } },
        { pageId: newPages[1]!.id, choice: { kind: 'none' } },
        { pageId: newPages[2]!.id, choice: { kind: 'new', sheetNumber: 'S-104', title: 'Sections' } },
      ],
    };

    // The server's admin, who is not on the project: confirming is refused as for anybody off it.
    const sam = await person('Sam Server');
    await dbHandle.db.updateTable('users').set({ role: 'admin', is_admin: true }).where('id', '=', sam.user.id).execute();
    assert.equal(((await (await call(sam, 'GET', matchPath)).json()) as { canConfirm: boolean }).canConfirm, false);

    // The walls: only a project admin of this project confirms, and others learn nothing of it.
    const unchanged = async () => {
      const state = await dbHandle.db.selectFrom('revision_sheet_matches').select('state').where('revision_id', '=', revisionId).executeTakeFirstOrThrow();
      assert.equal(state.state, 'proposed');
      const pages = await dbHandle.db.selectFrom('pages').select('sheet_id').where('revision_id', '=', revisionId).execute();
      assert.deepEqual(pages.map((p) => p.sheet_id), [null, null, null]);
    };
    for (const [who, status, error] of [
      [ben, 403, 'forbidden'],
      [vic, 403, 'forbidden'],
      [otto, 404, 'project_not_found'],
      [sam, 404, 'project_not_found'],
      [null, 401, 'unauthenticated'],
    ] as const) {
      const res = await call(who, 'POST', matchPath, confirmation);
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), { error });
      await unchanged();
    }
    assert.equal((await call(otto, 'GET', matchPath)).status, 404);
    // Through his own project, Otto still cannot reach this document's revision.
    const sideways = `/api/projects/${elsewhere.projectId}/documents/${fixture.documentId}/revisions/${revisionId}/sheet-match`;
    for (const method of ['GET', 'POST']) {
      const res = await call(otto, method, sideways, method === 'POST' ? confirmation : undefined);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'sheet_match_not_found' });
    }
    // The role comes from the database, whatever the request says.
    assert.equal((await call(ben, 'POST', matchPath, { ...confirmation, role: 'project_admin' })).status, 403);
    // A choice that cannot be made is refused whole.
    const refused = await call(ada, 'POST', matchPath, {
      rows: [confirmation.rows[0], confirmation.rows[1], { pageId: newPages[2]!.id, choice: { kind: 'new', sheetNumber: 's-103' } }],
    });
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'sheet_number_exists' });
    await unchanged();

    const registerBeforeConfirm = await registerText(fixture, ada);
    const confirmed = await call(ada, 'POST', matchPath, confirmation);
    assert.equal(confirmed.status, 200);
    const after = (await confirmed.json()) as { state: string; canConfirm: boolean; missingSheetIds: string[]; rows: { choice: { kind: string; sheetId?: string } }[] };
    assert.equal(after.state, 'confirmed');
    assert.equal(after.canConfirm, false);
    const linked = await dbHandle.db
      .selectFrom('pages')
      .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
      .select(['pages.sheet_id as sheet_id', 'sheets.sheet_number as number', 'sheets.title as title'])
      .where('pages.revision_id', '=', revisionId)
      .orderBy('pages.position')
      .execute();
    assert.deepEqual(
      linked.map((p) => [p.number, p.title]),
      [['S-101', null], [null, null], ['S-104', 'Sections']],
    );
    assert.equal(linked[0]!.sheet_id, 'sh-101');
    assert.deepEqual(after.rows.map((r) => r.choice.kind), ['sheet', 'none', 'sheet']);
    assert.deepEqual(after.missingSheetIds, ['sh-102', 'sh-103']);

    // Once only.
    const again = await call(ada, 'POST', matchPath, confirmation);
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'already_confirmed' });

    // Revision 1, its pages, sheets, placements, the register and its snapshot are as they were,
    // and confirming changed nothing anywhere in the register.
    assert.deepEqual(await earlierState(fixture, ada), before);
    assert.equal(await registerText(fixture, ada), registerBeforeConfirm);
  });

  const sheetMatchPath = (projectId: string, documentId: string, revisionId: string) =>
    `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/sheet-match`;

  interface View {
    state: string;
    sheets: { id: string; sheetNumber: string }[];
    rows: { pageId: string; choice: { kind: string; sheetId?: string }; reason: string | null }[];
  }

  /** A document whose two revisions both came through the upload routes: S-301, then S-301 and S-302. */
  async function uploadedTwice(who: Person) {
    const { projectId } = await createDocumentFixture(dbHandle.db, who.user);
    const { documentId } = await upload(who, projectId, blankPdf([A1]), {
      documentNumber: 'S-300',
      sheetSuggestions: [{ pageIndex: 0, sheetNumber: 'S-301', title: 'Ground floor' }],
    });
    const { revisionId } = await upload(who, projectId, blankPdf([A1, A1]), {
      documentId,
      revisionLabel: '2',
      sheetSuggestions: [
        { pageIndex: 0, sheetNumber: 'S - 301.', title: 'Ground floor' },
        { pageIndex: 1, sheetNumber: 'S-302', title: null },
      ],
    });
    const path = sheetMatchPath(projectId, documentId, revisionId);
    const view = JSON.parse(await text(who, path)) as View;
    const confirmation = {
      rows: [
        { pageId: view.rows[0]!.pageId, choice: view.rows[0]!.choice },
        { pageId: view.rows[1]!.pageId, choice: { kind: 'new', sheetNumber: 'S-302', title: null } },
      ],
    };
    return { projectId, documentId, revisionId, path, view, confirmation };
  }

  /** What a confirmation writes: the match's state, the pages' sheets and the document's sheets. */
  async function written(documentId: string, revisionId: string) {
    const match = await dbHandle.db.selectFrom('revision_sheet_matches').select('state').where('revision_id', '=', revisionId).executeTakeFirstOrThrow();
    const pages = await dbHandle.db.selectFrom('pages').select('sheet_id').where('revision_id', '=', revisionId).orderBy('position').execute();
    const sheets = await dbHandle.db.selectFrom('sheets').select('sheet_number').where('document_id', '=', documentId).orderBy('sheet_number').execute();
    return { state: match.state, pages: pages.map((p) => p.sheet_id), sheets: sheets.map((s) => s.sheet_number) };
  }

  it('matches a later revision to the sheets the first upload made from its suggestions', async () => {
    const ada = await person('Ada Upload');
    const { view } = await uploadedTwice(ada);
    assert.deepEqual(view.sheets.map((s) => s.sheetNumber), ['S-301']);
    assert.deepEqual(
      view.rows.map((r) => [r.choice.kind, r.choice.sheetId ?? null, r.reason]),
      [
        ['sheet', view.sheets[0]!.id, 'sheet_number'],
        ['new', null, 'new_number'],
      ],
    );
  });

  it('refuses a revision label the document already has, before any bytes are sent', async () => {
    const ada = await person('Ada Label');
    const { projectId, documentId } = await uploadedTwice(ada);
    const count = async () => (await dbHandle.db.selectFrom('document_uploads').select('id').where('project_id', '=', projectId).execute()).length;
    const before = await count();
    const res = await call(ada, 'POST', `/api/projects/${projectId}/uploads`, {
      filename: 'S-300.pdf',
      totalBytes: 10,
      expectedSha256: 'a'.repeat(64),
      documentId,
      revisionLabel: ' 2 ',
    });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'revision_label_conflict' });
    assert.equal(await count(), before);
  });

  it('refuses a sheet of another document, writing nothing', async () => {
    const ada = await person('Ada Foreign');
    const mine = await uploadedTwice(ada);
    const other = await uploadedTwice(ada);
    const before = await written(mine.documentId, mine.revisionId);
    const res = await call(ada, 'POST', mine.path, {
      rows: [{ pageId: mine.view.rows[0]!.pageId, choice: { kind: 'sheet', sheetId: other.view.sheets[0]!.id } }, mine.confirmation.rows[1]],
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'unknown_sheet' });
    assert.deepEqual(await written(mine.documentId, mine.revisionId), before);
  });

  it('lets exactly one of two racing confirmations through', async () => {
    const ada = await person('Ada Race');
    const { documentId, revisionId, path, confirmation } = await uploadedTwice(ada);
    const answers = await Promise.all([call(ada, 'POST', path, confirmation), call(ada, 'POST', path, confirmation)]);
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual(await answers.find((r) => r.status === 409)!.json(), { error: 'already_confirmed' });
    assert.deepEqual((await written(documentId, revisionId)).sheets, ['S-301', 'S-302']);
  });

  it('neither shows nor confirms a match in an archived project', async () => {
    const ada = await person('Ada Archive');
    const { projectId, documentId, revisionId, path, confirmation } = await uploadedTwice(ada);
    const before = await written(documentId, revisionId);
    await dbHandle.pool.query('UPDATE projects SET archived_at = now() WHERE id = $1', [projectId]);
    for (const method of ['GET', 'POST']) {
      const res = await call(ada, method, path, method === 'POST' ? confirmation : undefined);
      assert.equal(res.status, 404, method);
      assert.deepEqual(await res.json(), { error: 'project_not_found' });
    }
    assert.deepEqual(await written(documentId, revisionId), before);
  });

  it('does not confirm when the project is archived while the request waits', async () => {
    const ada = await person('Ada Meanwhile');
    const { projectId, documentId, revisionId, path, confirmation } = await uploadedTwice(ada);
    const before = await written(documentId, revisionId);
    const archiving = await dbHandle.pool.connect();
    let answer: Promise<Response>;
    try {
      await archiving.query('BEGIN');
      await archiving.query('UPDATE projects SET archived_at = now() WHERE id = $1', [projectId]);
      // The request still sees the project as it was, until its transaction asks to hold it.
      answer = call(ada, 'POST', path, confirmation);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await dbHandle.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (waiting.rowCount) break;
        assert.ok(Date.now() < deadline, 'the confirmation never waited for the project');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await archiving.query('COMMIT');
    } finally {
      archiving.release();
    }
    const res = await answer;
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'project_not_found' });
    assert.deepEqual(await written(documentId, revisionId), before);
  });

  for (const [status, name] of [
    ['processing', 'is still being read'],
    ['pending', 'is still waiting to be read'],
  ] as const) it(`treats a revision as later while the one made before it ${name}`, async () => {
    const ada = await person(`Ada ${status}`);
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const pdf = blankPdf([A1]);
    const { sha256 } = await server.blobStore.put(fixture.projectId, pdf);
    const documentId = randomUUID();
    await dbHandle.db.insertInto('documents').values({ id: documentId, project_id: fixture.projectId, number: 'S-400', title: 'S-400', discipline: null }).execute();
    const revision = async (label: string, processing_status: 'processing' | 'pending') => {
      const id = randomUUID();
      await dbHandle.db
        .insertInto('revisions')
        .values({ id, document_id: documentId, label, file_sha256: sha256, file_size: pdf.byteLength, page_count: 0, processing_status, processing_error: null, issued_by: ada.user.id, issued_at: new Date() })
        .execute();
      return id;
    };
    await revision('1', status);
    const revisionId = await revision('2', 'pending');
    await runPdfInspectJob(
      { db: dbHandle.db, blobStore: server.blobStore },
      { projectId: fixture.projectId, documentId, revisionId, sha256, sheetSuggestions: [{ pageIndex: 0, sheetNumber: 'S-401', title: null }] },
    );
    assert.deepEqual(await written(documentId, revisionId), { state: 'proposed', pages: [null], sheets: [] });
  });

  it('reads a confirmation larger than the default request limit', async () => {
    const ada = await person('Ada Large');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const { documentId } = await upload(ada, fixture.projectId, blankPdf([A1]), { documentNumber: 'S-600' });
    const second = await upload(ada, fixture.projectId, blankPdf([A1]), { documentId, revisionLabel: '2' });
    // 5,000 rows with the longest number and title, in three-byte characters: about 5 MB. The
    // revision has one page, so it is refused for its rows, not for its size.
    const row = { pageId: randomUUID(), choice: { kind: 'new', sheetNumber: '\u56f3'.repeat(64), title: '\u56f3'.repeat(256) } };
    const res = await call(ada, 'POST', `/api/projects/${fixture.projectId}/documents/${documentId}/revisions/${second.revisionId}/sheet-match`, {
      rows: Array.from({ length: 5_000 }, () => row),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid_rows' });
  });

  it('still links a first revision to its sheets as it is read, with nothing to confirm', async () => {
    const ada = await person('Ada First');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const { documentId, revisionId } = await upload(ada, fixture.projectId, blankPdf([A1, A1]), {
      documentNumber: 'S-200',
      sheetSuggestions: [{ pageIndex: 1, sheetNumber: 'S-201', title: 'Details' }],
    });
    const pages = await dbHandle.db
      .selectFrom('pages')
      .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
      .select(['sheets.sheet_number as number'])
      .where('pages.revision_id', '=', revisionId)
      .orderBy('pages.position')
      .execute();
    assert.deepEqual(pages.map((p) => p.number), [null, 'S-201']);
    const res = await call(ada, 'GET', `/api/projects/${fixture.projectId}/documents/${documentId}/revisions/${revisionId}/sheet-match`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'sheet_match_not_found' });
  });
});
