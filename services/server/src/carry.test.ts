import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Issue, type MarkupRecord, type Operation, type Placement } from '@nb/ops';
import { projectMarkups } from '@nb/sync';
import pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { previewAudienceExport } from './audienceExport.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { buildCarryList, type CarryBuildInput, type CarryList } from './carry.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { blankPdf, createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

// ---- The list itself ------------------------------------------------------------------------

const STAMPS = { rev: 1, versions: {}, createdBy: 'op', createdAt: 1, modifiedAt: 1, clientTime: null, deleted: false };
const OWNER = { userId: 'ann', partyId: null, groupId: null };

const markup = (id: string, originLaneId = 'lane-a') => ({
  originLaneId,
  record: { ...STAMPS, id, scopeId: 's', type: 'cloud', owner: OWNER, content: { comment: `Comment ${id}`, style: {} } } as unknown as MarkupRecord,
});
const placed = (id: string, markupId: string, revisionId: string, pageId: string, over: Partial<Placement> = {}): Placement => ({
  ...STAMPS,
  id,
  markupId,
  revisionId,
  pageId,
  geometry: { points: [[1, 1], [2, 2]] },
  method: 'original',
  confidence: null,
  state: 'confirmed',
  ...over,
});
const issue = (id: string, number: number) => ({ ...STAMPS, id, number, markupIds: [] }) as unknown as Issue;
const page = (id: string, revisionId: string, position: number, sheetId: string | null) => ({ id, revisionId, position, sheetId, sheetNumber: sheetId, width: 842, height: 595 });

function listInput(over: Partial<CarryBuildInput> = {}): CarryBuildInput {
  return {
    revisionId: 'r3',
    streamId: 'doc',
    userId: 'ann',
    role: 'reviewer',
    laneId: 'lane-a',
    statuses: [
      { id: 'open', name: 'Open', category: 'open' },
      { id: 'closed', name: 'Closed', category: 'closed' },
      { id: 'void', name: 'Void', category: 'void' },
    ],
    revisions: [
      { id: 'r1', label: '1', sheetMatch: null },
      { id: 'r2', label: '2', sheetMatch: 'confirmed' },
      { id: 'r3', label: '3', sheetMatch: 'confirmed' },
    ],
    pages: [page('r1p', 'r1', 0, 'S-1'), page('r2p', 'r2', 0, 'S-1'), page('r3p0', 'r3', 0, 'S-2'), page('r3p1', 'r3', 1, 'S-1')],
    markups: [markup('m1')],
    placements: [placed('p1', 'm1', 'r1', 'r1p')],
    issues: [],
    issueLinks: [],
    laneStatuses: new Map(),
    ...over,
  };
}

describe('the list of comments to carry', () => {
  it('starts from the newest confirmed place, not from an unchecked suggestion', () => {
    const suggestion = placed('p2', 'm1', 'r2', 'r2p', { method: 'aligned', state: 'suggested', confidence: 0.8 });
    const unchecked = buildCarryList(listInput({ placements: [placed('p1', 'm1', 'r1', 'r1p'), suggestion] }))!;
    assert.equal(unchecked.items[0]!.source.revisionId, 'r1');
    const checked = buildCarryList(listInput({ placements: [placed('p1', 'm1', 'r1', 'r1p'), { ...suggestion, state: 'confirmed' }] }))!;
    assert.equal(checked.items[0]!.source.revisionId, 'r2');
    // The page of the same sheet is the target, wherever it now falls in the set.
    assert.equal(checked.items[0]!.targetPageId, 'r3p1');
  });

  it('lists open comments and those with no issue, and leaves closed and void ones behind', () => {
    const ids = ['open', 'closed', 'void', 'none'];
    const list = buildCarryList(
      listInput({
        markups: ids.map((id) => markup(id)),
        placements: ids.map((id) => placed(`p-${id}`, id, 'r1', 'r1p')),
        issues: [issue('i-open', 1), issue('i-closed', 2), issue('i-void', 3)],
        issueLinks: [
          { issueId: 'i-open', markupId: 'open' },
          { issueId: 'i-closed', markupId: 'closed' },
          { issueId: 'i-void', markupId: 'void' },
        ],
        laneStatuses: new Map([
          ['i-open', 'open'],
          ['i-closed', 'closed'],
          ['i-void', 'void'],
        ]),
      }),
    )!;
    assert.deepEqual(list.items.map((i) => i.markupId), ['open', 'none']);
  });

  it('says why a comment has no page, and never drops it', () => {
    const blockedBy = (over: Partial<CarryBuildInput>) => {
      const list = buildCarryList(listInput(over))!;
      assert.equal(list.items.length, 1);
      return [list.items[0]!.blocked, list.items[0]!.targetPageId];
    };
    const revisions = listInput().revisions;
    assert.deepEqual(blockedBy({ revisions: [revisions[0]!, revisions[1]!, { ...revisions[2]!, sheetMatch: 'proposed' }] }), ['sheet_match_unconfirmed', null]);
    assert.deepEqual(blockedBy({ pages: [page('r1p', 'r1', 0, 'S-1'), page('r3p0', 'r3', 0, 'S-2')] }), ['sheet_not_in_revision', null]);
    assert.deepEqual(blockedBy({ pages: [page('r1p', 'r1', 0, null), page('r3p0', 'r3', 0, 'S-1')] }), ['no_sheet', null]);
  });

  it('carries nothing onto the revision a comment was raised on', () => {
    assert.deepEqual(buildCarryList(listInput({ revisionId: 'r1' }))!.items, []);
  });

  it('lets only the author, or a project admin, in the comment’s own lane place it', () => {
    const can = (over: Partial<CarryBuildInput>) => buildCarryList(listInput(over))!.items[0]!.canPlace;
    assert.equal(can({}), true);
    assert.equal(can({ userId: 'ben' }), false);
    assert.equal(can({ userId: 'ben', role: 'project_admin' }), true);
    assert.equal(can({ role: 'viewer' }), false);
    assert.equal(can({ laneId: 'lane-b' }), false);
  });
});

// ---- Against Postgres -----------------------------------------------------------------------

const PASSWORD = 'fictional-password-32';
const A1 = { width: 842, height: 595 };

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('carrying open comments to a new revision (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_carry_${randomBytes(4).toString('hex')}`;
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
    blobDir = makeTempDir('rc-carry-');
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

  const call = (who: Person, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { origin: baseUrl, cookie: who.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const json = async <T>(who: Person, path: string): Promise<T> => {
    const res = await call(who, 'GET', path);
    assert.equal(res.status, 200, path);
    return (await res.json()) as T;
  };

  it('places or lists every open comment, never changes the earlier revision, and never changes a status', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const vic = await person('Vic Viewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: ben.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    const actor = { userId: ada.user.id, partyId: null, groupId: null };

    // Revision 1: pages on sheets S-101 and S-102, and a third page nobody numbered.
    const unnumbered = randomUUID();
    await dbHandle.db.insertInto('pages').values({ id: unnumbered, revision_id: fixture.revisionId, sheet_id: null, position: 2, ...A1, rotation: 0 }).execute();
    for (const [i, id] of ['c-101', 'c-102'].entries()) {
      await dbHandle.db.insertInto('sheets').values({ id, document_id: fixture.documentId, sheet_number: `S-10${i + 1}`, title: null }).execute();
      await dbHandle.db.updateTable('pages').set({ sheet_id: id }).where('id', '=', fixture.pageIds[i]!).execute();
    }

    /** A comment on a page of revision 1, with an issue unless `issue` is false. */
    async function comment(label: string, pageId: string, withIssue = true) {
      const markupId = randomUUID();
      const batchId = randomUUID();
      const batch: Operation[] = [
        {
          schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), batchId, batchSize: 2, streamId: fixture.documentId,
          type: 'markup.create', entityId: markupId,
          payload: { scopeId: fixture.scopeId, type: 'cloud', content: { comment: label, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } } },
        },
        {
          schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), batchId, batchSize: 2, streamId: fixture.documentId,
          type: 'placement.create', entityId: randomUUID(),
          payload: { markupId, revisionId: fixture.revisionId, pageId, geometry: { points: [[20, 20], [90, 70]] }, method: 'original', state: 'confirmed', confidence: null },
        },
      ];
      assert.equal((await server.pipeline.submitBatch(batch, actor)).ok, true);
      const issueId = withIssue ? randomUUID() : null;
      if (issueId) {
        const ack = await server.pipeline.submitOperation(
          { schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.projectId, type: 'issue.create', entityId: issueId, payload: { scopeId: fixture.scopeId, markupIds: [markupId], status: 'open', title: '' } },
          actor,
        );
        assert.equal(ack.ok, true);
      }
      return { markupId, issueId };
    }
    const moves = await comment('Landing width', fixture.pageIds[0]!);
    const gone = await comment('Removed door', fixture.pageIds[0]!);
    const noSheetNow = await comment('On a dropped sheet', fixture.pageIds[1]!);
    const neverNumbered = await comment('On an unnumbered page', unnumbered);
    const settled = await comment('Already fixed', fixture.pageIds[0]!);
    const quick = await comment('A note with no issue', fixture.pageIds[0]!, false);
    const closed = await server.pipeline.submitOperation(
      {
        schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.projectId, type: 'status.transition', entityId: randomUUID(),
        payload: { issueId: settled.issueId!, from: 'open', to: 'closed', revisionSeenId: fixture.revisionId },
      },
      actor,
    );
    assert.equal(closed.ok, true, JSON.stringify(closed));

    // Revision 2 has one page, S-101.
    const pdf = blankPdf([A1]);
    const uploads = `/api/projects/${fixture.projectId}/uploads`;
    const created = await call(ada, 'POST', uploads, {
      filename: 'S-100.pdf', totalBytes: pdf.byteLength, expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      documentId: fixture.documentId, revisionLabel: '2', sheetSuggestions: [{ pageIndex: 0, sheetNumber: 'S-101', title: null }],
    });
    assert.equal(created.status, 201);
    const { uploadId } = (await created.json()) as { uploadId: string };
    const chunk = await fetch(`${baseUrl}${uploads}/${uploadId}/chunks`, {
      method: 'PUT',
      headers: { origin: baseUrl, cookie: ada.cookie, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
      body: new Uint8Array(pdf),
    });
    assert.equal(chunk.status, 200);
    const done = await call(ada, 'POST', `${uploads}/${uploadId}/complete`);
    assert.equal(done.status, 201);
    await server.jobRunner.drain();
    const { revisionId } = (await done.json()) as { revisionId: string };
    const newPage = (await dbHandle.db.selectFrom('pages').select('id').where('revision_id', '=', revisionId).executeTakeFirstOrThrow()).id;

    const revisionPath = `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${revisionId}`;
    const carryList = (who: Person = ada) => json<CarryList>(who, `${revisionPath}/carry`);
    const open = [moves, gone, noSheetNow, neverNumbered, quick].map((c) => c.markupId).sort();

    // Before anyone has matched the sheets, everything open is listed and nothing has a page.
    const unmatched = await carryList();
    assert.deepEqual(unmatched.items.map((i) => i.markupId).sort(), open);
    assert.deepEqual([...new Set(unmatched.items.map((i) => i.blocked))], ['sheet_match_unconfirmed']);

    const confirmed = await call(ada, 'POST', `${revisionPath}/sheet-match`, { rows: [{ pageId: newPage, choice: { kind: 'sheet', sheetId: 'c-101' } }] });
    assert.equal(confirmed.status, 200);

    /** Everything of revision 1 that must never change. */
    async function earlier(): Promise<string[]> {
      const rows = async (query: string) => JSON.stringify((await dbHandle.pool.query(query, [fixture.revisionId])).rows);
      const exported = await previewAudienceExport(dbHandle.db, ada.user.id, fixture.projectId, { revisionId: fixture.revisionId });
      const snapshot = await json<{ state: Parameters<typeof projectMarkups>[0] }>(
        ada,
        `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`,
      );
      return [
        await rows('SELECT row_to_json(r)::text AS j FROM revisions r WHERE id = $1'),
        await rows('SELECT row_to_json(p)::text AS j FROM pages p WHERE revision_id = $1 ORDER BY position'),
        await rows('SELECT row_to_json(pl)::text AS j FROM placements pl WHERE revision_id = $1 ORDER BY id'),
        await rows(`SELECT row_to_json(v)::text AS j FROM item_versions v WHERE item_kind = 'placement' AND record_json->>'revisionId' = $1 ORDER BY item_id, version_rev`),
        JSON.stringify(exported).replace(/"generatedAt":"[^"]*"/g, ''),
        JSON.stringify(projectMarkups(snapshot.state, { revisionId: fixture.revisionId, pages: [...fixture.pageIds, unnumbered], laneId: fixture.laneId, resolveAuthor: () => 'x' }).markups),
      ];
    }
    const registerEntries = async () => JSON.stringify((await json<{ entries: unknown }>(ada, `/api/projects/${fixture.projectId}/register`)).entries);
    const statuses = async () =>
      JSON.stringify(
        (await dbHandle.pool.query('SELECT issue_id, lane_id, status, version FROM issue_lane_state ORDER BY issue_id, lane_id')).rows,
      );
    const counts = async () =>
      (await dbHandle.pool.query('SELECT (SELECT count(*) FROM markups) AS markups, (SELECT count(*) FROM issues) AS issues')).rows[0];
    const [earlierBefore, registerBefore, statusesBefore, countsBefore] = [await earlier(), await registerEntries(), await statuses(), await counts()];

    const list = await carryList();
    assert.deepEqual(list.items.map((i) => i.markupId).sort(), open, 'closed comments are not carried');
    const item = (from: CarryList, id: string) => from.items.find((i) => i.markupId === id)!;
    assert.deepEqual(
      [moves, gone, noSheetNow, neverNumbered, quick].map((c) => [item(list, c.markupId).targetPageId, item(list, c.markupId).blocked]),
      [
        [newPage, null],
        [newPage, null],
        [null, 'sheet_not_in_revision'],
        [null, 'no_sheet'],
        [newPage, null],
      ],
    );

    const ops = `/api/projects/${fixture.projectId}/streams/${fixture.documentId}/ops`;
    const envelope = <T extends string, P>(type: T, entityId: string, payload: P, basedOn?: Record<string, number>) => ({
      schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, type, entityId, payload, ...(basedOn ? { basedOn } : {}),
    });
    const send = async (who: Person, op: object) => (await call(who, 'POST', ops, { ops: [op] })).status;
    const carried = (markupId: string, over: object) =>
      envelope('placement.create', randomUUID(), {
        markupId, revisionId, pageId: newPage, geometry: { points: [[34, 11], [104, 61]] }, method: 'aligned', confidence: 0.91, state: 'suggested', ...over,
      });

    // Under the default open process, Ben (reviewer) CAN place Ada's comment; once locked down, Ben cannot.
    assert.deepEqual((await carryList(ben)).items.map((i) => i.canPlace), open.map(() => true));
    await dbHandle.db.updateTable('scopes').set({ reviewers_may_edit_any: false }).where('id', '=', fixture.scopeId).execute();

    // Someone else's comment is not Ben's to place when locked down, and a viewer places nothing.
    assert.deepEqual((await carryList(ben)).items.map((i) => i.canPlace), open.map(() => false));
    assert.equal(await send(ben, carried(moves.markupId, {})), 403);
    assert.equal(await send(vic, carried(moves.markupId, {})), 403);

    assert.equal(await send(ada, carried(moves.markupId, {})), 200);
    assert.equal(await send(ada, carried(gone.markupId, { geometry: { points: [] }, state: 'not_found', confidence: 0.1, reason: 'content-missing' })), 200);
    assert.equal(await send(ada, carried(quick.markupId, { confidence: 0.6 })), 200);
    // The same comment cannot be put on one revision twice.
    assert.notEqual(await send(ada, carried(moves.markupId, {})), 200);

    const suggested = await carryList();
    assert.deepEqual(suggested.items.map((i) => i.markupId).sort(), open, 'nothing dropped out');
    assert.deepEqual(
      [moves, gone].map((c) => {
        const p = item(suggested, c.markupId).placement!;
        return [p.state, p.method, p.confidence, p.reason];
      }),
      [
        ['suggested', 'aligned', 0.91, null],
        ['not_found', 'aligned', 0.1, 'content-missing'],
      ],
    );
    assert.equal(await registerEntries(), registerBefore, 'an unconfirmed suggestion changes no register');
    /** What an annotated PDF of revision 2 would hold, and how many open comments it would not. */
    const preview = async () => {
      const read = await previewAudienceExport(dbHandle.db, ada.user.id, fixture.projectId, { revisionId });
      assert.equal(read.kind, 'preview');
      return read.kind === 'preview' ? [read.preview.included.markups, read.preview.unconfirmedOpen] : null;
    };
    // Two suggested, one not found, two never placed: none of the five is included.
    assert.deepEqual(await preview(), [0, 5]);

    // Confirm one, place the one that was not found by hand, and place the one on the dropped sheet.
    const first = item(suggested, moves.markupId).placement!;
    assert.equal(await send(ada, envelope('placement.patch', first.id, { placed: { state: 'confirmed' } }, { state: first.stateVersion })), 200);
    const second = item(suggested, gone.markupId).placement!;
    assert.equal(
      await send(
        ada,
        envelope(
          'placement.patch',
          second.id,
          { geometry: { points: [[300, 300], [370, 350]] }, placed: { method: 'manual', confidence: null, state: 'confirmed' } },
          { geometry: second.geometryVersion, state: second.stateVersion },
        ),
      ),
      200,
    );
    assert.equal(await send(ada, carried(noSheetNow.markupId, { method: 'manual', confidence: null })), 200);

    const after = await carryList();
    assert.deepEqual(after.items.map((i) => i.markupId).sort(), open);
    assert.deepEqual(
      [moves, gone, noSheetNow, neverNumbered, quick].map((c) => {
        const p = item(after, c.markupId).placement;
        return p && [p.state, p.method];
      }),
      [['confirmed', 'aligned'], ['confirmed', 'manual'], ['suggested', 'manual'], null, ['suggested', 'aligned']],
    );

    // Two confirmed; two still suggested and one with no placement are left out.
    assert.deepEqual(await preview(), [2, 3]);

    assert.deepEqual(await earlier(), earlierBefore, 'revision 1 is byte-identical');
    assert.equal(await statuses(), statusesBefore, 'placing changes no status');
    assert.deepEqual(await counts(), countsBefore, 'carrying copies nothing');
    // The live register now shows where the confirmed comment stands, still raised on revision 1.
    const entries = JSON.parse(await registerEntries()) as { markupId: string; revisionId: string; revisionRaisedOnId: string }[];
    assert.deepEqual(
      [moves, quick].map((c) => {
        const e = entries.find((x) => x.markupId === c.markupId)!;
        return [e.revisionId, e.revisionRaisedOnId];
      }),
      [
        [revisionId, fixture.revisionId],
        [fixture.revisionId, fixture.revisionId],
      ],
    );
  });
});
