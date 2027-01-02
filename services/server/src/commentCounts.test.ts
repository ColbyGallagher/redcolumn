import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { addMember, createDocumentFixture, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'correct horse battery staple';
interface Person {
  user: UserProfile;
  cookie: string;
}
interface Listed {
  documents: { id: string; comments: { open: number; total: number } | null; revisions: { fileName: string | null }[] }[];
}

describe('comment counts in the document list', { skip: !DATABASE_URL }, () => {
  const dbName = `rc_counts_${randomUUID().replaceAll('-', '')}`;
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
    blobDir = makeTempDir('rc-counts-');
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
    const email = `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 6)}@example.test`;
    const user = await createLocalUser(dbHandle.db, { email, name, password: PASSWORD });
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    return { user, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
  }

  /** The list as `who` is sent it: the text of the answer, and what it says. */
  async function list(who: Person, fixture: DocumentFixture) {
    const res = await fetch(`${baseUrl}/api/projects/${fixture.projectId}/documents`, { headers: { cookie: who.cookie } });
    assert.equal(res.status, 200);
    const text = await res.text();
    return { text, body: JSON.parse(text) as Listed };
  }
  const countsOf = async (who: Person, fixture: DocumentFixture, documentId = fixture.documentId) =>
    (await list(who, fixture)).body.documents.find((d) => d.id === documentId)!.comments;

  /** Sends one operation as `who`, acting for `partyId`. */
  async function send(who: Person, partyId: string | null, fixture: DocumentFixture, type: Operation['type'], entityId: string, payload: unknown, basedOn?: Record<string, number>) {
    const streamId = type.startsWith('issue.') || type === 'status.transition' ? fixture.projectId : fixture.documentId;
    const op = { opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) } as Operation;
    const ack = await server.pipeline.submitOperation(op, { userId: who.user.id, partyId, groupId: null }, undefined, { clientWrite: true });
    assert.ok(ack.ok, `${type}: ${JSON.stringify(!ack.ok && ack.rejection)}`);
  }

  const style = { stroke: '#d00000', fill: null, width: 2, opacity: 1 };

  /** A comment by `who`, with an issue at `status` unless there is none. */
  async function comment(who: Person, partyId: string | null, fixture: DocumentFixture, status: 'open' | 'closed' | 'void' | null) {
    const markupId = randomUUID();
    await send(who, partyId, fixture, 'markup.create', markupId, { scopeId: fixture.scopeId, type: 'cloud', content: { comment: 'Check the bearing', style } });
    let issueId: string | null = null;
    if (status) {
      issueId = randomUUID();
      await send(who, partyId, fixture, 'issue.create', issueId, { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [markupId] });
      if (status !== 'open') {
        await send(who, partyId, fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: status, revisionSeenId: fixture.revisionId });
      }
    }
    return { markupId, issueId };
  }

  it('counts open and all comments, leaving out what is deleted', async () => {
    const ada = await person('Ada Admin');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    assert.deepEqual(await countsOf(ada, fixture), { open: 0, total: 0 });

    await comment(ada, null, fixture, 'open');
    await comment(ada, null, fixture, null);
    await comment(ada, null, fixture, 'closed');
    await comment(ada, null, fixture, 'void');
    const gone = await comment(ada, null, fixture, null);
    const stored = await dbHandle.db.selectFrom('markups').select('record_json').where('id', '=', gone.markupId).executeTakeFirstOrThrow();
    await send(ada, null, fixture, 'markup.delete', gone.markupId, {}, (stored.record_json as { versions: Record<string, number> }).versions);

    // Open: the one with an open issue and the one with none. In all: those and the closed and void ones.
    assert.deepEqual(await countsOf(ada, fixture), { open: 2, total: 4 });
  });

  it('counts for each person only what they may read, and says nothing of the rest', async () => {
    const { db } = dbHandle;
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const fixture = await createDocumentFixture(db, ada.user);
    // An admin, so as to close an issue of their own: firms wall admins off like anyone else.
    await addMember(db, fixture, ben.user.id, 'project_admin');
    // Two firms, set up by hand as the server has no way to: Southbank sees what Northgate drafts,
    // and not the other way about. Drafts only, so that no release shows one firm the other's.
    const [north, south] = [randomUUID(), randomUUID()];
    await db
      .insertInto('parties')
      .values([
        { id: north, project_id: fixture.projectId, company_id: null, name: 'Northgate Civil', contract_role: 'lead_consultant' },
        { id: south, project_id: fixture.projectId, company_id: null, name: 'Southbank Services', contract_role: 'subconsultant' },
      ])
      .execute();
    await db.updateTable('project_members').set({ party_id: north }).where('user_id', '=', ada.user.id).execute();
    await db.updateTable('project_members').set({ party_id: south }).where('user_id', '=', ben.user.id).execute();
    await db.updateTable('lanes').set({ party_visibility_mode: 'custom' }).where('id', '=', fixture.laneId).execute();
    await db.insertInto('party_visibility').values({ lane_id: fixture.laneId, viewer_party_id: south, owner_party_id: north }).execute();
    await db.updateTable('scopes').set({ auto_release_on_create: false }).where('id', '=', fixture.scopeId).execute();

    await comment(ada, north, fixture, 'open');
    const before = await list(ada, fixture);
    assert.deepEqual(await countsOf(ada, fixture), { open: 1, total: 1 });
    assert.deepEqual(await countsOf(ben, fixture), { open: 1, total: 1 });

    // Southbank's drafts: two comments, one of them closed. Northgate may read neither.
    await comment(ben, south, fixture, 'open');
    await comment(ben, south, fixture, 'closed');

    assert.deepEqual(await countsOf(ben, fixture), { open: 2, total: 3 });
    // To the byte what was sent before there was anything hidden.
    assert.equal((await list(ada, fixture)).text, before.text);
  });

  it('does not count another person’s private draft', async () => {
    const { db } = dbHandle;
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const fixture = await createDocumentFixture(db, ada.user);
    await addMember(db, fixture, ben.user.id, 'reviewer');
    await db.updateTable('scopes').set({ auto_release_on_create: false, default_draft_visibility: 'private' }).where('id', '=', fixture.scopeId).execute();
    await db.updateTable('lanes').set({ default_draft_visibility: 'private' }).where('id', '=', fixture.laneId).execute();

    const before = await list(ada, fixture);
    await comment(ben, null, fixture, null);

    assert.deepEqual(await countsOf(ben, fixture), { open: 1, total: 1 });
    assert.equal((await list(ada, fixture)).text, before.text);
  });

  it('gives each document its own numbers, and the name of its file where it has one', async () => {
    const ada = await person('Ada Admin');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    const second = { ...fixture, documentId: randomUUID() };
    await dbHandle.db
      .insertInto('documents')
      .values({ id: second.documentId, project_id: fixture.projectId, number: 'S-200', title: 'Sections', discipline: null })
      .execute();
    await comment(ada, null, second, 'open');

    const { body } = await list(ada, fixture);
    assert.deepEqual(
      body.documents.map((d) => [d.id, d.comments]).sort(),
      [
        [fixture.documentId, { open: 0, total: 0 }],
        [second.documentId, { open: 1, total: 1 }],
      ].sort(),
    );
    // Put in the database without an upload, so there is no file name to give.
    assert.deepEqual(body.documents.find((d) => d.id === fixture.documentId)!.revisions.map((r) => r.fileName), [null]);
  });
});
