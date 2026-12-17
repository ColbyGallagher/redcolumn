import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { applyOp, PROTOCOL_VERSION, type Operation } from '@nb/ops';
import type { StreamEvent } from './broadcaster.ts';
import { applyWordingEdit, parseCheckerNote, parseCheckerPatch, wordingOf } from './checkerActions.ts';
import { isReleasedAcrossWall, summarizeCheckerHistory, toHistoryEntry, type CheckerHistoryEntry } from './checkerEvents.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import type { ReleaseBatchView, ReleasePreviewResult, WorkflowOverview } from './releaseStore.ts';
import { ensureReaderRole, readAsUser, readFeed } from './syncFeed.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

describe('checker edit and delete helpers', () => {
  it('accepts only the field of the item’s own kind', () => {
    assert.deepEqual(parseCheckerPatch('issue', { title: 'New title' }), { ok: true, field: 'title', value: 'New title' });
    assert.deepEqual(parseCheckerPatch('response', { body: 'New body' }), { ok: true, field: 'body', value: 'New body' });
    assert.deepEqual(parseCheckerPatch('markup', { text: '' }), { ok: true, field: 'text', value: '' });
    assert.equal(parseCheckerPatch('issue', { body: 'x' }).ok, false);
    assert.equal(parseCheckerPatch('issue', { title: 'x', text: 'y' }).ok, false);
    assert.equal(parseCheckerPatch('issue', { title: '   ' }).ok, false);
    assert.equal(parseCheckerPatch('response', { body: '' }).ok, false);
    assert.equal(parseCheckerPatch('issue', { title: 7 }).ok, false);
    assert.equal(parseCheckerPatch('issue', { title: 'x'.repeat(5001) }).ok, false);
    assert.equal(parseCheckerPatch('issue', 'title').ok, false);
    assert.equal(parseCheckerPatch('issue', null).ok, false);
  });

  it('trims notes, drops empty ones and refuses long ones', () => {
    assert.deepEqual(parseCheckerNote(undefined), { ok: true, note: null });
    assert.deepEqual(parseCheckerNote(null), { ok: true, note: null });
    assert.deepEqual(parseCheckerNote('   '), { ok: true, note: null });
    assert.deepEqual(parseCheckerNote('  Needs the dimension  '), { ok: true, note: 'Needs the dimension' });
    assert.equal(parseCheckerNote(5).ok, false);
    assert.equal(parseCheckerNote('x'.repeat(2001)).ok, false);
  });

  it('rewords one field one revision on and bumps only that field’s version, leaving who raised it', () => {
    const owner = { userId: 'u-1', partyId: null, groupId: null };
    const issue = {
      id: 'i-1',
      title: 'Old',
      rev: 3,
      owner,
      raisedBy: owner,
      versions: { title: { v: 2, op: 'op-a' }, checked: { v: 1, op: 'op-b' } },
    };
    const next = applyWordingEdit('issue', issue, 'New', { newRev: 4, opId: 'op-new', now: 123 });
    assert.equal(next.title, 'New');
    assert.equal(next.rev, 4);
    assert.equal(next.modifiedAt, 123);
    assert.deepEqual(next.owner, owner);
    assert.deepEqual(next.raisedBy, owner);
    assert.deepEqual(next.versions, { title: { v: 3, op: 'op-new' }, checked: { v: 1, op: 'op-b' } });
    assert.equal(issue.title, 'Old', 'the record it was given is not changed');

    const markup = { id: 'm-1', content: { comment: 'Was this', style: { color: 'red' } }, rev: 1, versions: {} };
    const reworded = applyWordingEdit('markup', markup, 'Now this', { newRev: 2, opId: 'op-m', now: 5 });
    assert.deepEqual(reworded.content, { comment: 'Now this', style: { color: 'red' } });
    assert.deepEqual(reworded.versions, { comment: { v: 1, op: 'op-m' } });
    assert.deepEqual(wordingOf('markup', markup), { text: 'Was this' });
    assert.deepEqual(wordingOf('issue', issue), { title: 'Old' });
    assert.deepEqual(wordingOf('response', { body: 'Reply' }), { body: 'Reply' });

    const response = applyWordingEdit('response', { id: 'r-1', body: 'Old', rev: 1, versions: {} }, 'New', { newRev: 2, opId: 'op-r', now: 1 });
    assert.equal(response.body, 'New');
    assert.deepEqual(response.versions, { body: { v: 1, op: 'op-r' } });
  });

  it('treats an item released to any other lane as released across a wall', () => {
    assert.equal(isReleasedAcrossWall({ originLaneId: 'a', releasesByLane: {} }), false);
    assert.equal(isReleasedAcrossWall({ originLaneId: 'a', releasesByLane: { a: [{} as never] } }), false);
    assert.equal(isReleasedAcrossWall({ originLaneId: 'a', releasesByLane: { b: [] } }), false);
    assert.equal(isReleasedAcrossWall({ originLaneId: 'a', releasesByLane: { b: [{} as never] } }), true);
  });

  it('reads stored events back as history entries and summarizes them for the author', () => {
    const at = new Date('2026-12-01T10:00:00.000Z');
    const edit = toHistoryEntry({
      op_id: 'op-1',
      op_type: 'check.edit',
      actor_id: 'u-checker',
      received_at: at,
      payload_json: {
        type: 'check.edit',
        itemKind: 'issue',
        itemId: 'i-1',
        prevRev: 1,
        newRev: 2,
        before: { title: 'Before' },
        after: { title: 'After' },
        editedBy: { id: 'u-checker', name: 'Bob Checker' },
        note: 'Clearer',
      },
    });
    assert.deepEqual(edit?.entry, {
      id: 'op-1',
      type: 'check.edit',
      at: '2026-12-01T10:00:00.000Z',
      actor: { id: 'u-checker', name: 'Bob Checker' },
      prevRev: 1,
      newRev: 2,
      before: { title: 'Before' },
      after: { title: 'After' },
      note: 'Clearer',
    });
    const del = toHistoryEntry({
      op_id: 'op-2',
      op_type: 'check.delete',
      actor_id: 'u-checker',
      received_at: new Date('2026-12-01T11:00:00.000Z'),
      payload_json: {
        type: 'check.delete',
        itemKind: 'issue',
        itemId: 'i-1',
        prevRev: 2,
        original: { title: 'After' },
        deletedBy: { id: 'u-checker', name: 'Bob Checker' },
        note: null,
      },
    });
    assert.equal(del?.entry.note, undefined);
    assert.deepEqual(del?.entry.before, { title: 'After' });
    assert.equal(toHistoryEntry({ op_id: 'x', op_type: 'issue.patch', actor_id: 'u', received_at: at, payload_json: {} }), null);
    assert.equal(toHistoryEntry({ op_id: 'x', op_type: 'check.edit', actor_id: 'u', received_at: at, payload_json: { itemKind: 'issue' } }), null);

    const entries = [edit!.entry, del!.entry] satisfies CheckerHistoryEntry[];
    assert.deepEqual(summarizeCheckerHistory(entries), {
      checkerEditCount: 1,
      deletedAt: '2026-12-01T11:00:00.000Z',
      deletedByCheckerName: 'Bob Checker',
      checkerNote: 'Clearer',
    });
    assert.deepEqual(summarizeCheckerHistory(undefined), {
      checkerEditCount: 0,
      deletedAt: null,
      deletedByCheckerName: null,
      checkerNote: null,
    });
  });
});

describe('checker edit and delete before release (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `rc_w23_${suffix}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;

  let projectId: string;
  let scopeId: string;
  let laneA: string;
  let laneB: string;
  let gateAB: string;

  let authorId: string;
  let checkerId: string;
  let recipientId: string;
  let outsiderId: string;

  let authorCookie: string;
  let checkerCookie: string;
  let recipientCookie: string;
  let outsiderCookie: string;

  async function api(cookie: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json, cacheControl: res.headers.get('cache-control') };
  }

  const base = () => `/api/projects/${projectId}`;
  const items = async (cookie: string) => (await api(cookie, 'GET', `${base()}/workflow/items`)).json as unknown as WorkflowOverview;

  function issueRecord(id: string, title: string, rev = 1) {
    return {
      id,
      scopeId,
      number: null,
      title,
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      rev,
      deleted: false,
      versions: {},
    };
  }

  async function grantAuthorDraft(kind: string, id: string) {
    await handle.pool.query(
      `INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
       VALUES ($1, $2, 1, 'user', $3)`,
      [kind, id, authorId],
    );
  }

  async function seedIssue(id: string, title: string) {
    const record = issueRecord(id, title);
    await handle.pool.query(
      `INSERT INTO issues (id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev, draft_visibility, checking_state, record_json)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 'private', 'draft', $7::jsonb)`,
      [id, projectId, scopeId, laneA, title, authorId, JSON.stringify(record)],
    );
    await handle.pool.query(
      `INSERT INTO item_versions (item_kind, item_id, version_rev, project_id, scope_id, origin_lane_id, author_user_id, record_json)
       VALUES ('issue', $1, 1, $2, $3, $4, $5, $6::jsonb)`,
      [id, projectId, scopeId, laneA, authorId, JSON.stringify(record)],
    );
    await grantAuthorDraft('issue', id);
  }

  async function seedResponse(id: string, issueId: string, body: string) {
    const record = {
      id,
      parent: { kind: 'issue', id: issueId },
      inReplyTo: null,
      answersRev: null,
      kind: 'reply',
      body,
      owner: { userId: authorId, partyId: null, groupId: null },
      createdBy: 'op-seed',
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      clientTime: null,
      rev: 1,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `INSERT INTO responses (id, project_id, scope_id, origin_lane_id, issue_id, kind, owner_user_id, rev, draft_visibility, checking_state, record_json)
       VALUES ($1, $2, $3, $4, $5, 'reply', $6, 1, 'private', 'draft', $7::jsonb)`,
      [id, projectId, scopeId, laneA, issueId, authorId, JSON.stringify(record)],
    );
    await grantAuthorDraft('response', id);
  }

  async function seedMarkup(id: string, comment: string) {
    const record = {
      id,
      scopeId,
      type: 'cloud',
      content: { comment, style: { color: '#ff0000' } },
      owner: { userId: authorId, partyId: null, groupId: null },
      createdBy: 'op-seed',
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      clientTime: null,
      rev: 1,
      deleted: false,
      versions: {},
    };
    const documentId = `doc-${randomUUID()}`;
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [id, documentId, scopeId, authorId, JSON.stringify(record), projectId, laneA],
    );
    await grantAuthorDraft('markup', id);
    return documentId;
  }

  async function submit(kind: string, id: string) {
    const res = await api(authorCookie, 'POST', `${base()}/checking/submit`, { items: [{ kind, id }] });
    assert.equal(res.status, 200);
    assert.equal((res.json.results as { ok: boolean }[])[0]?.ok, true);
  }

  async function approveAndRelease(issueId: string, expectedRev: number) {
    const approve = await api(checkerCookie, 'POST', `${base()}/checking/approve`, { items: [{ kind: 'issue', id: issueId }] });
    assert.equal((approve.json.results as { ok: boolean }[])[0]?.ok, true, JSON.stringify(approve.json));
    const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
    const start = await api(authorCookie, 'POST', `${base()}/releases`, {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId, expectedRev }],
    });
    assert.equal(start.status, 202);
    await server.jobRunner.drain();
    const batch = (await api(authorCookie, 'GET', `${base()}/releases/batches/${batchId}`)).json as unknown as ReleaseBatchView;
    assert.equal(batch.results[0]?.ok, true, JSON.stringify(batch));
    return batch;
  }

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    const dbUrl = url.toString();

    handle = createDb(dbUrl);
    await runMigrations(handle.pool);
    await ensureReaderRole(handle.pool);

    const config = loadConfig({ DATABASE_URL: dbUrl, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    server = buildServer({ config, db: handle.db, pool: handle.pool, logger: createLogger('silent') });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    const mk = (email: string, name: string) => createLocalUser(handle.db, { email, name, password: 'Password123456!', role: 'user' });
    const [author, checker, recipient, outsider] = await Promise.all([
      mk('author@northbridge.example', 'Alice Author'),
      mk('checker@northbridge.example', 'Bob Checker'),
      mk('recipient@northbridge.example', 'Cara Contractor'),
      mk('outsider@northbridge.example', 'Dan Outsider'),
    ]);
    authorId = author.id;
    checkerId = checker.id;
    recipientId = recipient.id;
    outsiderId = outsider.id;

    const cookie = async (userId: string) => `${config.sessionCookieName}=${(await createSession(handle.db, userId, config.sessionTtlMs)).token}`;
    authorCookie = await cookie(authorId);
    checkerCookie = await cookie(checkerId);
    recipientCookie = await cookie(recipientId);
    outsiderCookie = await cookie(outsiderId);

    const wsId = randomUUID();
    projectId = randomUUID();
    scopeId = randomUUID();
    laneA = randomUUID();
    laneB = randomUUID();
    gateAB = randomUUID();

    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'Northbridge')`, [wsId]);
    await handle.pool.query(`INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, 'Bridge Review')`, [projectId, wsId]);
    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES
         ($1, $2, 'reviewer', 'active'),
         ($1, $3, 'project_admin', 'active'),
         ($1, $4, 'reviewer', 'active')`,
      [projectId, authorId, checkerId, recipientId],
    );
    await handle.pool.query(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode)
       VALUES ($1, $2, 'review', 'Main Review', 'private', FALSE, 'on_first_crossing')`,
      [scopeId, projectId],
    );
    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES
         ($1, $3, $4, 'Review Team', 0),
         ($2, $3, $4, 'Contractor', 1)`,
      [laneA, laneB, projectId, scopeId],
    );
    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $3), ($1, 'user', $4), ($2, 'user', $5)`,
      [laneA, laneB, authorId, checkerId, recipientId],
    );
    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check)
       VALUES ($1, $2, $3, 'Issue to Contractor', ARRAY['comment', 'response', 'status']::text[], TRUE)`,
      [gateAB, scopeId, laneA],
    );
    await handle.pool.query(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2)`, [gateAB, laneB]);
    await handle.pool.query(`INSERT INTO gate_checkers (gate_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [gateAB, checkerId]);
  });

  after(async () => {
    await server?.app.close().catch(() => undefined);
    await handle?.close().catch(() => undefined);
    if (adminPool) {
      await adminPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await adminPool.end();
    }
  });

  it('lets a checker reword a submitted issue: owner unchanged, both versions kept, author told, other lane never', async () => {
    const issueId = randomUUID();
    const original = 'CANARY-ORIGINAL-WORDING-4417 rebar cover at pier 2';
    const edited = 'Rebar cover at pier 2 is below the 50 mm minimum';
    const note = 'CANARY-EDIT-NOTE-6620 made the clash explicit';
    await seedIssue(issueId, original);
    await submit('issue', issueId);

    const editRes = await api(checkerCookie, 'POST', `${base()}/checking/edit`, {
      itemKind: 'issue',
      itemId: issueId,
      patch: { title: edited },
      note,
      expectedRev: 1,
    });
    assert.equal(editRes.status, 200, JSON.stringify(editRes.json));
    assert.equal(editRes.cacheControl, 'no-store');
    assert.deepEqual(editRes.json, { ok: true, itemKind: 'issue', itemId: issueId, prevRev: 1, newRev: 2, checkingState: 'submitted' });

    // Who raised it is untouched, and the author's own version is kept beside the new one.
    const row = (await handle.pool.query(`SELECT owner_user_id, owner_party_id, owner_group_id, rev, title, deleted, record_json FROM issues WHERE id = $1`, [issueId])).rows[0];
    assert.equal(row.owner_user_id, authorId);
    assert.equal(row.owner_party_id, null);
    assert.equal(row.owner_group_id, null);
    assert.equal(row.rev, 2);
    assert.equal(row.title, edited);
    assert.equal(row.deleted, false);
    assert.equal(row.record_json.title, edited);
    assert.equal(row.record_json.rev, 2);
    assert.equal(row.record_json.owner.userId, authorId);
    assert.equal(row.record_json.raisedBy.userId, authorId);
    assert.deepEqual(row.record_json.versions.title.v, 1);
    const versions = (await handle.pool.query(`SELECT version_rev, author_user_id, record_json FROM item_versions WHERE item_kind = 'issue' AND item_id = $1 ORDER BY version_rev`, [issueId])).rows;
    assert.deepEqual(versions.map((v) => v.version_rev), [1, 2]);
    assert.equal(versions[0].record_json.title, original);
    assert.equal(versions[1].record_json.title, edited);
    assert.deepEqual(versions.map((v) => v.author_user_id), [authorId, authorId]);
    const releasedAccess = await handle.pool.query(
      `SELECT lane_id FROM item_access WHERE item_kind = 'issue' AND item_id = $1 AND version_rev = $2 AND kind = 'released'`,
      [issueId, 2],
    );
    assert.equal(releasedAccess.rowCount, 0, 'a checker’s edit never makes the new revision visible to any other lane');

    // The author sees the original, the change and who made it.
    const history = await api(authorCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    assert.equal(history.status, 200);
    assert.equal(history.cacheControl, 'no-store');
    const entries = history.json.entries as { id: string; type: string; at: string; actor: { id: string; name: string }; prevRev: number; newRev: number; before: { title: string }; after: { title: string }; note: string }[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.type, 'check.edit');
    assert.deepEqual(entries[0]!.actor, { id: checkerId, name: 'Bob Checker' });
    assert.equal(entries[0]!.prevRev, 1);
    assert.equal(entries[0]!.newRev, 2);
    assert.equal(entries[0]!.before.title, original);
    assert.equal(entries[0]!.after.title, edited);
    assert.equal(entries[0]!.note, note);
    assert.ok(Number.isFinite(Date.parse(entries[0]!.at)));

    const authorView = (await items(authorCookie)).items.find((i) => i.id === issueId)!;
    assert.equal(authorView.title, edited);
    assert.equal(authorView.rev, 2);
    assert.equal(authorView.checkerEditCount, 1);
    assert.equal(authorView.checkerNote, note);
    assert.equal(authorView.deletedAt, null);
    assert.equal(authorView.canCheckEdit, false, 'an author who is not a checker is not offered the edit');
    const checkerView = (await items(checkerCookie)).items.find((i) => i.id === issueId)!;
    assert.equal(checkerView.canCheckEdit, true);
    assert.equal(checkerView.canCheckDelete, true);

    // Nothing of it before release: not in the other lane's list, history or rows.
    const beforeRelease = await items(recipientCookie);
    assert.equal(JSON.stringify(beforeRelease).includes(issueId), false);
    assert.equal((await api(recipientCookie, 'GET', `${base()}/checking/history/issue/${issueId}`)).status, 404);

    // Approved at the new wording, released: first wall crossing numbers the issue (rev 2 -> 3),
    // and the other lane sees only the released revision 3.
    await approveAndRelease(issueId, 2);
    const recipientItems = await items(recipientCookie);
    const text = JSON.stringify(recipientItems);
    const seen = recipientItems.items.find((i) => i.id === issueId)!;
    assert.equal(seen.rev, 3);
    assert.equal(seen.title, edited);
    assert.equal(seen.checkerEditCount, 0);
    assert.equal(seen.checkerNote, null);
    assert.equal(seen.deletedAt, null);
    assert.equal(seen.deletedByCheckerName, null);
    assert.equal(seen.canCheckEdit, false);
    assert.equal(seen.canCheckDelete, false);
    for (const canary of [original, 'CANARY-ORIGINAL', 'Bob Checker', note, 'CANARY-EDIT-NOTE']) {
      assert.equal(text.includes(canary), false, `the other lane's list leaks "${canary}"`);
    }
    assert.equal((await api(recipientCookie, 'GET', `${base()}/checking/history/issue/${issueId}`)).status, 404);

    const rlsVersions = await handle.db.transaction().execute(async (trx) => {
      await readAsUser(trx, recipientId);
      return trx.selectFrom('item_versions').select(['version_rev', 'record_json']).where('item_id', '=', issueId).execute();
    });
    assert.deepEqual(rlsVersions.map((v) => v.version_rev), [3]);
    assert.equal(JSON.stringify(rlsVersions).includes('CANARY-ORIGINAL'), false);
    const rlsEvents = await handle.db.transaction().execute(async (trx) => {
      await readAsUser(trx, recipientId);
      return trx.selectFrom('events').select(['op_type', 'payload_json']).where('op_type', 'in', ['check.edit', 'check.delete']).execute();
    });
    assert.deepEqual(rlsEvents, [], 'no row-level-security reader can read a checker event');
    const authorRlsEvents = await handle.db.transaction().execute(async (trx) => {
      await readAsUser(trx, authorId);
      return trx.selectFrom('events').select('op_type').where('op_type', 'in', ['check.edit', 'check.delete']).execute();
    });
    assert.deepEqual(authorRlsEvents, [], 'checker events are read through the history endpoint, not the sync feed');

    // The author still sees the whole story after release; a checker cannot reword it once it is out.
    const afterRelease = await api(authorCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    assert.equal(afterRelease.status, 200);
    assert.equal((afterRelease.json.entries as unknown[]).length, 1);
    const late = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Too late' } });
    assert.ok(late.status === 403 || late.status === 409, `expected a refusal, got ${late.status}`);
    const stillSame = (await handle.pool.query(`SELECT rev, title FROM issues WHERE id = $1`, [issueId])).rows[0];
    assert.deepEqual(stillSame, { rev: 3, title: edited });
  });

  it('puts a changed wording back to submitted so it is approved again, and keeps every edit', async () => {
    const issueId = randomUUID();
    await seedIssue(issueId, 'First wording');
    await submit('issue', issueId);
    const approve = await api(checkerCookie, 'POST', `${base()}/checking/approve`, { items: [{ kind: 'issue', id: issueId }] });
    assert.equal((approve.json.results as { checkingState: string }[])[0]?.checkingState, 'approved');

    const first = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Second wording' } });
    assert.equal(first.status, 200);
    assert.equal(first.json.checkingState, 'submitted');
    const approvedRev = (await handle.pool.query(`SELECT approved_rev, checking_state FROM issues WHERE id = $1`, [issueId])).rows[0];
    assert.deepEqual(approvedRev, { approved_rev: null, checking_state: 'submitted' });

    const stale = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Third wording' }, expectedRev: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error, 'rev_mismatch');

    const second = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Third wording' }, expectedRev: 2 });
    assert.equal(second.status, 200);
    assert.equal(second.json.newRev, 3);

    const history = await api(authorCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    const entries = history.json.entries as { before: { title: string }; after: { title: string } }[];
    assert.deepEqual(entries.map((e) => [e.before.title, e.after.title]), [
      ['First wording', 'Second wording'],
      ['Second wording', 'Third wording'],
    ]);
    const versions = (await handle.pool.query(`SELECT version_rev, record_json->>'title' AS title FROM item_versions WHERE item_id = $1 ORDER BY version_rev`, [issueId])).rows;
    assert.deepEqual(versions, [
      { version_rev: 1, title: 'First wording' },
      { version_rev: 2, title: 'Second wording' },
      { version_rev: 3, title: 'Third wording' },
    ]);
    assert.equal((await items(authorCookie)).items.find((i) => i.id === issueId)?.checkerEditCount, 2);

    // Unchanged wording is not a change.
    const same = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Third wording' } });
    assert.equal(same.status, 400);
  });

  it('lets a checker reword a response and a markup comment the same way', async () => {
    const issueId = randomUUID();
    const responseId = randomUUID();
    const markupId = randomUUID();
    await seedIssue(issueId, 'Parent issue');
    await seedResponse(responseId, issueId, 'CANARY-RESPONSE-ORIGINAL-1180');
    const documentId = await seedMarkup(markupId, 'CANARY-MARKUP-ORIGINAL-2290');
    await submit('response', responseId);
    await submit('markup', markupId);

    const resp = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'response', itemId: responseId, patch: { body: 'Agreed, to be rechecked on site' } });
    assert.equal(resp.status, 200, JSON.stringify(resp.json));
    const mk = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'markup', itemId: markupId, patch: { text: 'Check the lap length here' } });
    assert.equal(mk.status, 200, JSON.stringify(mk.json));

    const respRow = (await handle.pool.query(`SELECT owner_user_id, rev, record_json FROM responses WHERE id = $1`, [responseId])).rows[0];
    assert.equal(respRow.owner_user_id, authorId);
    assert.equal(respRow.rev, 2);
    assert.equal(respRow.record_json.body, 'Agreed, to be rechecked on site');
    const mkRow = (await handle.pool.query(`SELECT owner_user_id, rev, record_json FROM markups WHERE id = $1`, [markupId])).rows[0];
    assert.equal(mkRow.owner_user_id, authorId);
    assert.equal(mkRow.rev, 2);
    assert.equal(mkRow.record_json.content.comment, 'Check the lap length here');
    assert.deepEqual(mkRow.record_json.content.style, { color: '#ff0000' });

    const versions = (await handle.pool.query(`SELECT item_kind, version_rev FROM item_versions WHERE item_id IN ($1, $2) ORDER BY item_kind, version_rev`, [responseId, markupId])).rows;
    assert.deepEqual(versions, [
      { item_kind: 'markup', version_rev: 1 },
      { item_kind: 'markup', version_rev: 2 },
      { item_kind: 'response', version_rev: 1 },
      { item_kind: 'response', version_rev: 2 },
    ]);
    const original = (await handle.pool.query(`SELECT record_json FROM item_versions WHERE item_id = $1 AND version_rev = 1`, [responseId])).rows[0];
    assert.equal(original.record_json.body, 'CANARY-RESPONSE-ORIGINAL-1180');

    const respHistory = await api(authorCookie, 'GET', `${base()}/checking/history/response/${responseId}`);
    assert.equal(respHistory.status, 200);
    assert.deepEqual((respHistory.json.entries as { before: unknown }[])[0]?.before, { body: 'CANARY-RESPONSE-ORIGINAL-1180' });
    const mkHistory = await api(authorCookie, 'GET', `${base()}/checking/history/markup/${markupId}`);
    assert.equal(mkHistory.status, 200);
    assert.deepEqual((mkHistory.json.entries as { before: unknown }[])[0]?.before, { text: 'CANARY-MARKUP-ORIGINAL-2290' });
    const stream = (await handle.pool.query(`SELECT stream_id FROM events WHERE entity_id = $1 AND op_type = 'check.edit'`, [markupId])).rows;
    assert.deepEqual(stream, [{ stream_id: documentId }], 'a markup’s change is on its document’s stream');

    // A checker may delete them as well.
    const del = await api(checkerCookie, 'POST', `${base()}/checking/delete`, { itemKind: 'response', itemId: responseId });
    assert.equal(del.status, 200);
    assert.equal((await handle.pool.query(`SELECT deleted FROM responses WHERE id = $1`, [responseId])).rows[0].deleted, true);
  });

  it('soft-deletes a submitted issue: row kept, author told what, who and why, other lane told nothing, never released', async () => {
    const issueId = randomUUID();
    const title = 'CANARY-DELETE-TITLE-9921 duplicate of the pier 3 comment';
    const reason = 'CANARY-DELETE-REASON-3317 duplicates an item already raised';
    await seedIssue(issueId, title);
    await submit('issue', issueId);
    const approved = await api(checkerCookie, 'POST', `${base()}/checking/approve`, { items: [{ kind: 'issue', id: issueId }] });
    assert.equal((approved.json.results as { ok: boolean }[])[0]?.ok, true);

    const del = await api(checkerCookie, 'POST', `${base()}/checking/delete`, { itemKind: 'issue', itemId: issueId, note: reason });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.cacheControl, 'no-store');
    assert.deepEqual(del.json, { ok: true, itemKind: 'issue', itemId: issueId, deleted: true });

    // Soft: the row and the author's version are still there.
    const row = (await handle.pool.query(`SELECT deleted, rev, owner_user_id, title, record_json FROM issues WHERE id = $1`, [issueId])).rows[0];
    assert.equal(row.deleted, true);
    assert.equal(row.rev, 2, 'the deletion is a revision of its own, so open clients are sent it');
    assert.equal(row.owner_user_id, authorId);
    assert.equal(row.title, title);
    assert.equal(row.record_json.deleted, true);
    const kept = (await handle.pool.query(`SELECT record_json FROM item_versions WHERE item_kind = 'issue' AND item_id = $1 AND version_rev = 1`, [issueId])).rows;
    assert.equal(kept.length, 1);
    assert.equal(kept[0].record_json.title, title);
    assert.equal(kept[0].record_json.deleted, false, 'the version the author made is not rewritten');

    // The author sees it was removed before release, by whom, and why.
    const authorView = (await items(authorCookie)).items.find((i) => i.id === issueId)!;
    assert.ok(authorView, 'the author still sees the deleted item');
    assert.equal(authorView.title, title);
    assert.ok(authorView.deletedAt && Number.isFinite(Date.parse(authorView.deletedAt)));
    assert.equal(authorView.deletedByCheckerName, 'Bob Checker');
    assert.equal(authorView.checkerNote, reason);
    assert.equal(authorView.canCheckEdit, false);
    assert.equal(authorView.canCheckDelete, false);
    assert.deepEqual(authorView.actions, { canSubmit: false, canApprove: false, canReturn: false, canRelease: false });
    const history = await api(authorCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    assert.equal(history.status, 200);
    const entries = history.json.entries as { type: string; actor: { name: string }; before: { title: string }; note: string; prevRev: number }[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.type, 'check.delete');
    assert.equal(entries[0]!.actor.name, 'Bob Checker');
    assert.equal(entries[0]!.before.title, title);
    assert.equal(entries[0]!.note, reason);
    assert.equal(entries[0]!.prevRev, 1);

    // The other lane is told nothing: not the wording, the reason, the checker or that it existed.
    const recipientText = JSON.stringify(await items(recipientCookie));
    for (const canary of ['CANARY-DELETE-TITLE', 'CANARY-DELETE-REASON', 'Bob Checker', issueId]) {
      assert.equal(recipientText.includes(canary), false, `the other lane's list leaks "${canary}"`);
    }
    const recipientHistory = await api(recipientCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    assert.equal(recipientHistory.status, 404);
    assert.equal(JSON.stringify(recipientHistory.json).includes('CANARY'), false);
    const recipientPreview = await api(recipientCookie, 'POST', `${base()}/releases/preview`, { gateId: gateAB, items: [{ kind: 'issue', id: issueId }] });
    assert.equal(JSON.stringify(recipientPreview.json).includes('CANARY'), false);
    assert.equal((recipientPreview.json as unknown as ReleasePreviewResult).items[0]?.reason, 'not_found');

    // It can no longer be released, nor changed, nor deleted again.
    const preview = await api(authorCookie, 'POST', `${base()}/releases/preview`, { gateId: gateAB, items: [{ kind: 'issue', id: issueId }] });
    assert.equal(preview.status, 200);
    const previewItem = (preview.json as unknown as ReleasePreviewResult).items[0]!;
    assert.equal(previewItem.canRelease, false);
    assert.equal(previewItem.reason, 'deleted');
    assert.equal((preview.json as unknown as ReleasePreviewResult).summary.releasableCount, 0);

    const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
    const start = await api(authorCookie, 'POST', `${base()}/releases`, {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(start.status, 202);
    await server.jobRunner.drain();
    const batch = (await api(authorCookie, 'GET', `${base()}/releases/batches/${batchId}`)).json as unknown as ReleaseBatchView;
    assert.equal(batch.results[0]?.ok, false);
    assert.equal(batch.results[0]?.error, 'deleted');
    const releases = await handle.pool.query(`SELECT 1 FROM releases WHERE item_id = $1`, [issueId]);
    assert.equal(releases.rowCount, 0);

    assert.equal((await api(checkerCookie, 'POST', `${base()}/checking/delete`, { itemKind: 'issue', itemId: issueId })).status, 409);
    assert.equal((await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Back' } })).status, 409);
  });

  it('refuses the wrong people and the wrong requests', async () => {
    const issueId = randomUUID();
    await seedIssue(issueId, 'Authz canary issue');
    await submit('issue', issueId);
    const edit = { itemKind: 'issue', itemId: issueId, patch: { title: 'Changed' } };
    const del = { itemKind: 'issue', itemId: issueId };

    // A non-member is told no more than for an item that does not exist.
    for (const [path, body] of [['edit', edit], ['delete', del]] as const) {
      const res = await api(outsiderCookie, 'POST', `${base()}/checking/${path}`, body);
      assert.equal(res.status, 404, path);
    }
    assert.equal((await api(outsiderCookie, 'GET', `${base()}/checking/history/issue/${issueId}`)).status, 404);
    assert.equal((await api(checkerCookie, 'GET', `${base()}/checking/history/issue/${randomUUID()}`)).status, 404);
    assert.equal((await api(checkerCookie, 'GET', `${base()}/checking/history/statusEvent/${issueId}`)).status, 404);

    // The author is not a checker: they see it, and are refused.
    for (const [path, body] of [['edit', edit], ['delete', del]] as const) {
      const res = await api(authorCookie, 'POST', `${base()}/checking/${path}`, body);
      assert.equal(res.status, 403, path);
    }

    // A member of the other lane cannot see an unreleased draft at all.
    for (const [path, body] of [['edit', edit], ['delete', del]] as const) {
      const res = await api(recipientCookie, 'POST', `${base()}/checking/${path}`, body);
      assert.equal(res.status, 404, path);
    }

    // After release the other lane sees it, but a checker there with no power on the gate is refused.
    const row = (await handle.pool.query(`SELECT rev, title FROM issues WHERE id = $1`, [issueId])).rows[0];
    await approveAndRelease(issueId, row.rev);
    const afterRelease = (await handle.pool.query(`SELECT rev FROM issues WHERE id = $1`, [issueId])).rows[0];
    for (const [path, body] of [['edit', edit], ['delete', del]] as const) {
      const res = await api(recipientCookie, 'POST', `${base()}/checking/${path}`, body);
      assert.equal(res.status, 403, path);
      const withGate = await api(recipientCookie, 'POST', `${base()}/checking/${path}`, { ...body, gateId: gateAB });
      assert.equal(withGate.status, 403, `${path} through the gate`);
    }
    const stillThere = (await handle.pool.query(`SELECT rev, title, deleted FROM issues WHERE id = $1`, [issueId])).rows[0];
    assert.deepEqual(stillThere, { rev: afterRelease.rev, title: 'Authz canary issue', deleted: false });

    // Status events are immutable.
    for (const path of ['edit', 'delete']) {
      const res = await api(checkerCookie, 'POST', `${base()}/checking/${path}`, { itemKind: 'statusEvent', itemId: randomUUID(), patch: { title: 'x' } });
      assert.equal(res.status, 400, path);
      assert.equal(res.json.error, 'invalid_state');
    }

    // Malformed requests.
    const bad: [string, unknown][] = [
      ['edit', { itemKind: 'issue', itemId: issueId }],
      ['edit', { itemKind: 'issue', itemId: issueId, patch: { body: 'wrong field' } }],
      ['edit', { itemKind: 'issue', itemId: issueId, patch: { title: '  ' } }],
      ['edit', { itemKind: 'issue', itemId: issueId, patch: { title: 'ok' }, note: 5 }],
      ['edit', { itemKind: 'issue', itemId: issueId, patch: { title: 'ok' }, expectedRev: 0 }],
      ['edit', { itemKind: 'comment', itemId: issueId, patch: { title: 'ok' } }],
      ['edit', { itemKind: 'issue', patch: { title: 'ok' } }],
      ['delete', { itemKind: 'issue', itemId: issueId, note: 'x'.repeat(2001) }],
      ['delete', { itemKind: 'nope', itemId: issueId }],
    ];
    for (const [path, body] of bad) {
      const res = await api(checkerCookie, 'POST', `${base()}/checking/${path}`, body);
      assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
    }
    const unauth = await fetch(`${baseUrl}${base()}/checking/edit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);
  });

  it('shows an unreleased draft’s checker history to its checker and to no other lane', async () => {
    const issueId = randomUUID();
    await seedIssue(issueId, 'CANARY-PRIVATE-DRAFT-7745');
    await submit('issue', issueId);
    const edit = await api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: 'Reworded draft' } });
    assert.equal(edit.status, 200);

    // The checker (in the originating lane, assigned to it) reads the history too.
    const checkerHistory = await api(checkerCookie, 'GET', `${base()}/checking/history/issue/${issueId}`);
    assert.equal(checkerHistory.status, 200);
    assert.equal((checkerHistory.json.entries as unknown[]).length, 1);

    // The other lane never sees the item or any trace of it.
    const recipientText = JSON.stringify(await items(recipientCookie));
    assert.equal(recipientText.includes('CANARY-PRIVATE-DRAFT'), false);
    assert.equal(recipientText.includes('Reworded draft'), false);
    assert.equal(recipientText.includes('Bob Checker'), false);
  });

  const asAuthor = { userId: '', partyId: null, groupId: null };
  const submitAs = (userId: string, op: Operation) => server.pipeline.submitOperation(op, { ...asAuthor, userId }, undefined, { clientWrite: true });
  const projectOp = (type: Operation['type'], entityId: string, payload: unknown, basedOn?: Record<string, number | string>) =>
    ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId: projectId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) }) as Operation;

  it('never lets the author restore what a checker deleted, with or without basedOn', async () => {
    const issueId = randomUUID();
    const responseId = randomUUID();
    const markupId = randomUUID();
    await seedIssue(issueId, 'Duplicate of the pier 3 comment');
    await seedResponse(responseId, issueId, 'Reply to be removed');
    const documentId = await seedMarkup(markupId, 'Markup to be removed');
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'W23-1', 'Checker delete sheet')`, [documentId, projectId]);
    await submit('issue', issueId);
    await submit('response', responseId);
    await submit('markup', markupId);

    const targets = [
      { kind: 'issue', id: issueId, table: 'issues', streamId: projectId },
      { kind: 'response', id: responseId, table: 'responses', streamId: projectId },
      { kind: 'markup', id: markupId, table: 'markups', streamId: documentId },
    ] as const;
    for (const { kind, id, table, streamId } of targets) {
      const del = await api(checkerCookie, 'POST', `${base()}/checking/delete`, { itemKind: kind, itemId: id });
      assert.equal(del.status, 200, JSON.stringify(del.json));
      const stored = (await handle.pool.query(`SELECT record_json FROM ${table} WHERE id = $1`, [id])).rows[0].record_json;
      assert.equal(stored.deleted, true);
      assert.equal(stored.checkerDeleted.by, checkerId, 'the server marks who deleted it');
      assert.equal(stored.versions.deleted.v, 1, 'the deleted group moved on');

      // Without basedOn, and with one made against the version the delete left, and the one before it.
      for (const basedOn of [undefined, { deleted: 1 }, { deleted: 0 }] as const) {
        const op = { ...projectOp(`${kind}.restore` as Operation['type'], id, {}, basedOn), streamId } as Operation;
        const ack = await submitAs(authorId, op);
        assert.equal(ack.ok, false, `${kind}.restore ${JSON.stringify(basedOn)} must be refused`);
        if (kind === 'issue') {
          // The pipeline does not take an issue restore at all; either way the answer is no.
          assert.equal((ack as { rejection: { code: string } }).rejection.code, 'unsupported_operation');
        } else if (!ack.ok) {
          assert.deepEqual(ack.rejection, { code: 'forbidden', message: 'checker_deleted' });
        }
      }
      const after = (await handle.pool.query(`SELECT deleted, rev FROM ${table} WHERE id = $1`, [id])).rows[0];
      // Revision 2 is the checker's delete; none of the refused restores made another.
      assert.deepEqual(after, { deleted: true, rev: 2 });
    }

    // Still not releasable.
    const preview = await api(authorCookie, 'POST', `${base()}/releases/preview`, { gateId: gateAB, items: [{ kind: 'issue', id: issueId }] });
    assert.equal((preview.json as unknown as ReleasePreviewResult).items[0]?.reason, 'deleted');

    // A response its author deleted themselves can still be restored: only a checker's delete sticks.
    const mine = randomUUID();
    await seedResponse(mine, issueId, 'Deleted by its author');
    const own = await submitAs(authorId, projectOp('response.delete', mine, {}));
    assert.equal(own.ok, true, JSON.stringify(own));
    const back = await submitAs(authorId, projectOp('response.restore', mine, {}));
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal((await handle.pool.query(`SELECT deleted FROM responses WHERE id = $1`, [mine])).rows[0].deleted, false);
  });

  it('sends checker edits, deletes and releases to open clients live, with nothing of the old wording, the note or the checker', async () => {
    const secrets = ['CANARY-LIVE-BEFORE-7104', 'CANARY-LIVE-NOTE-2285', 'Bob Checker'];
    const [oldWords, note] = secrets as [string, string];
    const markupId = randomUUID();
    const issueId = randomUUID();
    const responseId = randomUUID();
    const documentId = await seedMarkup(markupId, `${oldWords} markup`);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'W23-2', 'Live sync sheet')`, [documentId, projectId]);
    await seedIssue(issueId, `${oldWords} issue`);
    await seedResponse(responseId, issueId, `${oldWords} reply`);
    await submit('markup', markupId);
    await submit('issue', issueId);
    await submit('response', responseId);

    const published: StreamEvent[] = [];
    const stops = [projectId, documentId].map((id) => server.broadcaster.subscribe(id, (event) => published.push(event)));
    const checker = async (path: 'edit' | 'delete', itemKind: string, itemId: string, patch?: Record<string, string>) => {
      const from = published.length;
      const res = await api(checkerCookie, 'POST', `${base()}/checking/${path}`, { itemKind, itemId, note, ...(patch ? { patch } : {}) });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const sent = published.slice(from);
      assert.equal(sent.length, 1, `${itemKind} ${path} publishes one event, not the audit record`);
      // It is already committed by the time it is published.
      const stored = (await handle.pool.query(`SELECT op_id, item_kind, version_rev, lane_id FROM events WHERE stream_id = $1 AND seq = $2`, [sent[0]!.streamId, sent[0]!.seq])).rows[0];
      assert.deepEqual(stored, { op_id: sent[0]!.opId, item_kind: itemKind, version_rev: stored.version_rev, lane_id: laneA });
      return sent[0]!;
    };

    try {
      const opened = await readFeed(handle.db, authorId, documentId, null);
      assert.equal(opened.kind, 'snapshot');
      if (opened.kind !== 'snapshot') return;

      const edit = await checker('edit', 'markup', markupId, { text: 'Cover is 35 mm, 50 mm required' });
      assert.equal(edit.streamId, documentId);
      assert.equal(edit.actorId, authorId, 'recorded under the author, never the checker');
      assert.equal(edit.opType, 'markup.patch');
      assert.deepEqual(edit.op.payload, { set: { comment: 'Cover is 35 mm, 50 mm required' } });
      const removal = await checker('delete', 'markup', markupId);
      assert.equal(removal.opType, 'markup.delete');
      assert.deepEqual(removal.op.payload, {});

      // The author's open document is sent both, and applying them gives what the server holds.
      const caughtUp = await readFeed(handle.db, authorId, documentId, opened.head);
      assert.equal(caughtUp.kind, 'events');
      if (caughtUp.kind !== 'events') return;
      const ops = caughtUp.units.flatMap((u) => u.ops);
      assert.deepEqual(ops.map((o) => o.type), ['markup.patch', 'markup.delete']);
      let state = opened.state;
      for (const op of ops) {
        const applied = applyOp(state, op as Operation, { actor: { userId: authorId, partyId: null, groupId: null }, laneId: laneA, now: Date.now() });
        assert.equal(applied.ok, true, JSON.stringify(applied));
        if (applied.ok) state = applied.state;
      }
      const held = (await handle.pool.query(`SELECT rev, deleted, record_json FROM markups WHERE id = $1`, [markupId])).rows[0];
      assert.equal(held.rev, 3);
      assert.equal(state.markups[markupId]?.rev, 3);
      assert.equal(state.markups[markupId]?.deleted, true);
      assert.equal(state.markups[markupId]?.content.comment, 'Cover is 35 mm, 50 mm required');
      assert.deepEqual(state.markups[markupId]?.versions, held.record_json.versions);

      // The other side's open document is sent nothing.
      const other = await readFeed(handle.db, recipientId, documentId, opened.head);
      assert.equal(other.kind === 'events' ? other.units.length : 0, 0);

      assert.equal((await checker('edit', 'response', responseId, { body: 'Agreed, raise it' })).opType, 'response.patch');
      assert.equal((await checker('delete', 'response', responseId)).opType, 'response.delete');
      const dropped = randomUUID();
      await seedIssue(dropped, `${oldWords} dropped`);
      await submit('issue', dropped);
      assert.equal((await checker('delete', 'issue', dropped)).opType, 'issue.delete');
      const reworded = await checker('edit', 'issue', issueId, { title: 'Rebar cover is short at pier 2' });
      assert.equal(reworded.streamId, projectId);
      assert.deepEqual(reworded.op.payload, { title: 'Rebar cover is short at pier 2' });

      // Releasing publishes the number the issue takes and the release itself.
      const from = published.length;
      await approveAndRelease(issueId, 2);
      const released = published.slice(from);
      assert.deepEqual(released.map((e) => e.opType), ['issue.number', 'release.create']);
      assert.equal(released[0]!.entityId, issueId);
      for (const event of released) {
        const stored = (await handle.pool.query(`SELECT op_id FROM events WHERE stream_id = $1 AND seq = $2`, [event.streamId, event.seq])).rows[0];
        assert.equal(stored?.op_id, event.opId);
      }

      const sentText = JSON.stringify(published);
      for (const secret of [...secrets, checkerId]) assert.equal(sentText.includes(secret), false, `published events hold ${secret}`);

      // Read as the receiving lane, under row-level security: the released issue, and no trace of the check.
      const visible = await handle.db.transaction().execute(async (trx) => {
        await readAsUser(trx, recipientId);
        return trx.selectFrom('events').selectAll().where('entity_id', 'in', [issueId, markupId, responseId, dropped]).execute();
      });
      assert.ok(visible.some((e) => e.op_type === 'issue.number'), 'the receiving lane reads the release');
      assert.equal(visible.some((e) => e.op_type.startsWith('check.') || e.op_type.endsWith('.patch') || e.op_type.endsWith('.delete')), false);
      const visibleText = JSON.stringify(visible);
      for (const secret of [...secrets, checkerId]) assert.equal(visibleText.includes(secret), false, `the receiving lane reads ${secret}`);
    } finally {
      stops.forEach((stop) => stop());
    }
  });

  it('lists only what checkers deleted, not everything authors deleted', async () => {
    const mine = randomUUID();
    await seedIssue(mine, 'CANARY-AUTHOR-DELETED-5521');
    await handle.pool.query(`UPDATE issues SET deleted = TRUE, record_json = jsonb_set(record_json, '{deleted}', 'true') WHERE id = $1`, [mine]);
    const gone = randomUUID();
    await seedIssue(gone, 'Removed by the checker');
    await submit('issue', gone);
    assert.equal((await api(checkerCookie, 'POST', `${base()}/checking/delete`, { itemKind: 'issue', itemId: gone })).status, 200);

    const list = (await items(authorCookie)).items;
    assert.ok(list.some((i) => i.id === gone && i.deletedAt));
    assert.equal(list.some((i) => i.id === mine), false, 'an item its author deleted is not offered as a checker deletion');
  });

  it('refuses a gate for an internal check instead of ignoring it', async () => {
    const issueId = randomUUID();
    await seedIssue(issueId, 'Internal check canary');
    await submit('issue', issueId);
    for (const [path, body] of [
      ['edit', { itemKind: 'issue', itemId: issueId, patch: { title: 'Reworded' } }],
      ['delete', { itemKind: 'issue', itemId: issueId }],
    ] as const) {
      const res = await api(checkerCookie, 'POST', `${base()}/checking/${path}`, { ...body, gateId: randomUUID() });
      assert.equal(res.status, 403, `${path} with a made-up gate: ${JSON.stringify(res.json)}`);
    }
    assert.deepEqual((await handle.pool.query(`SELECT rev, title, deleted FROM issues WHERE id = $1`, [issueId])).rows[0], {
      rev: 1,
      title: 'Internal check canary',
      deleted: false,
    });
  });

  it('settles a checker edit racing the author’s own change without deadlock or a lost revision', async () => {
    for (let round = 0; round < 8; round++) {
      const issueId = randomUUID();
      await seedIssue(issueId, `Race ${round} original`);
      await submit('issue', issueId);
      const [patch, edit] = await Promise.all([
        submitAs(authorId, projectOp('issue.patch', issueId, { title: `Race ${round} author` })),
        api(checkerCookie, 'POST', `${base()}/checking/edit`, { itemKind: 'issue', itemId: issueId, patch: { title: `Race ${round} checker` } }),
      ]);
      assert.ok(edit.status === 200 || edit.status === 409, `round ${round}: edit answered ${edit.status} ${JSON.stringify(edit.json)}`);
      const row = (await handle.pool.query(`SELECT rev FROM issues WHERE id = $1`, [issueId])).rows[0];
      const written = (patch.ok ? 1 : 0) + (edit.status === 200 ? 1 : 0);
      assert.equal(row.rev, 1 + written, `round ${round}: every accepted change is exactly one revision`);
      const versions = (await handle.pool.query(`SELECT version_rev FROM item_versions WHERE item_kind = 'issue' AND item_id = $1 ORDER BY version_rev`, [issueId])).rows;
      assert.deepEqual(versions.map((v) => v.version_rev), Array.from({ length: row.rev }, (_, i) => i + 1), `round ${round}: no gap or duplicate revision`);
    }
  });
});
