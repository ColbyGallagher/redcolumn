// Two real clients (`SyncDocument` over `WsSyncTransport`) against the real server and Postgres.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { DEFAULT_STATUSES } from '@nb/policy';
import { MemorySyncPersistence, SyncDocument, WsSyncTransport, type PointerMove, type PresenceUser, type SyncPersistence, type WebSocketLike } from '@nb/sync';
import { sql } from 'kysely';
import WebSocket from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle, type ProjectRole } from './db.ts';
import { runMigrations } from './migrate.ts';
import type { OpPipelineHooks } from './pipeline.ts';
import { HISTORY_PAGE } from './history.ts';
import { CursorSealer, ensureReaderRole, MAX_CATCH_UP_EVENTS, MAX_CATCH_UP_SCAN, READER_ROLE, readFeed, type FeedPosition } from './syncFeed.ts';
import { POINTER_FLUSH_MS } from './pointerRelay.ts';
import { MAX_UNREPORTED_EVENTS } from './syncHub.ts';
import { addMember, blankPdf, createDocumentFixture, FrameInbox, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

type Markup = Parameters<SyncDocument['add']>[0];

const PASSWORD = 'fictional-pass-246810';

interface Person {
  user: UserProfile;
  cookie: string;
}

interface Client {
  doc: SyncDocument;
  transport: WsSyncTransport;
  /** The sockets made so far, newest last. */
  sockets: WebSocket[];
  presence: () => PresenceUser[];
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settled = (client: Client) => client.doc.sync.connection === 'connected' && client.doc.sync.pendingCount === 0;

function rectangle(author: string, patch: Partial<Markup> = {}): Markup {
  const now = Date.now();
  return {
    id: randomUUID(),
    type: 'rect',
    pageIndex: 0,
    points: [[40, 40], [160, 120]],
    style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 },
    comment: 'Check the beam depth',
    status: 'none',
    author,
    createdAt: now,
    modifiedAt: now,
    ...patch,
  };
}

describe('server documents over WebSocket (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;
  const clients: Client[] = [];
  let hooks: OpPipelineHooks = {};
  /** What the server reads document streams with: a test replaces it to delay or fail a read. */
  let feedReader: typeof readFeed = readFeed;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-sync-blobs-');
  });

  after(async () => {
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions CASCADE',
    );
    config = {
      ...loadConfig({
        DATABASE_URL: DATABASE_URL!,
        HOST: '127.0.0.1',
        PORT: '0',
        LOG_LEVEL: 'silent',
        COOKIE_SECURE: 'false',
        AUTO_MIGRATE: 'false',
        BLOB_DIR: blobDir,
      }),
    };
    hooks = {};
    feedReader = readFeed;
    server = buildServer({
      config,
      db: dbHandle.db,
      pool: dbHandle.pool,
      feedReader: (...args) => feedReader(...args),
      pipelineHooks: { onAfterCommitBeforeAck: (ctx) => hooks.onAfterCommitBeforeAck?.(ctx) },
    });
    baseUrl = await server.app.listen({ host: config.host, port: 0 });
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.doc.disconnect();
      await client.doc.destroy();
    }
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

  async function api(who: Person, path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { ...init, headers: { cookie: who.cookie, origin: baseUrl, ...(init.headers ?? {}) } });
  }

  /** Opens a document as the viewer does: a `SyncDocument` over a `WsSyncTransport` with this person's cookie. */
  async function openClient(
    who: Person,
    fixture: DocumentFixture,
    options: { persistence?: SyncPersistence; connect?: boolean } = {},
  ): Promise<Client> {
    const sockets: WebSocket[] = [];
    const transport = new WsSyncTransport({
      url: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      createSocket: (url) => {
        const socket = new WebSocket(url, { headers: { cookie: who.cookie, origin: baseUrl } });
        sockets.push(socket);
        return socket as unknown as WebSocketLike;
      },
      backoff: { minMs: 20, maxMs: 100 },
      // As the viewer asks it, over HTTP with the same cookie.
      checkSessionEnded: async () => (await api(who, '/auth/me')).status === 401,
    });
    let present: PresenceUser[] = [];
    transport.onPresence((users) => {
      present = users;
    });
    const doc = await SyncDocument.open({
      streamId: fixture.documentId,
      projectStreamId: fixture.projectId,
      scopeId: fixture.scopeId,
      revisionId: fixture.revisionId,
      pages: fixture.pageIds,
      actor: { userId: who.user.id, partyId: null, groupId: null },
      laneId: fixture.laneId,
      context: { actor: { id: who.user.id, name: who.user.name } },
      resolveAuthor: (actor) => actor.userId,
      transport,
      persistence: options.persistence ?? false,
      statuses: DEFAULT_STATUSES,
    });
    transport.onReconnectDue(() => void doc.connect());
    const client: Client = { doc, transport, sockets, presence: () => present };
    clients.push(client);
    if (options.connect !== false) {
      await doc.connect();
      await waitFor(() => doc.sync.connection === 'connected', `${who.user.name} to connect`);
    }
    return client;
  }

  async function team(roles: { ben?: ProjectRole } = {}) {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: ben.user.id, role: roles.ben ?? 'reviewer' }]);
    return { ada, ben, fixture };
  }

  /** Switches a default open-process fixture to locked-down rules (admin-only closing, reviewers edit own only). */
  async function lockDown(scopeId: string) {
    await dbHandle.db
      .updateTable('scopes')
      .set({
        closing_json: JSON.stringify({ allowedClosers: [{ kind: 'role', role: 'project_admin' }] }),
        reviewers_may_edit_any: false,
      })
      .where('id', '=', scopeId)
      .execute();
  }

  /** Another document of the same project, with one revision of two pages. */
  async function secondDocument(fixture: DocumentFixture, owner: UserProfile, documentId: string = randomUUID()): Promise<DocumentFixture> {
    const next: DocumentFixture = { ...fixture, documentId, revisionId: randomUUID(), pageIds: [randomUUID(), randomUUID()] };
    const { db } = dbHandle;
    await db.insertInto('documents').values({ id: next.documentId, project_id: next.projectId, number: `A-${next.documentId.slice(0, 8)}`, title: 'Sections', discipline: null }).execute();
    await db
      .insertInto('revisions')
      .values({ id: next.revisionId, document_id: next.documentId, label: '1', file_sha256: 'b'.repeat(64), file_size: 1, page_count: 2, processing_status: 'ready', processing_error: null, issued_by: owner.id, issued_at: new Date() })
      .execute();
    await db
      .insertInto('pages')
      .values(next.pageIds.map((id, position) => ({ id, revision_id: next.revisionId, sheet_id: null, position, width: 842, height: 595, rotation: 0 as const })))
      .execute();
    return next;
  }

  /** An operation as a client other than the app's might send it, to the stream its kind belongs to. */
  const rawOp = (fixture: DocumentFixture, type: Operation['type'], entityId: string, payload: unknown, basedOn?: Record<string, number | string>) => {
    const streamId = type.startsWith('issue.') || type.startsWith('response.') || type === 'status.transition' ? fixture.projectId : fixture.documentId;
    return { opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) } as Operation;
  };

  /** The operations a stream has taken, in its order. */
  const streamOps = async (streamId: string) =>
    (await dbHandle.db.selectFrom('events').select('op_type').where('stream_id', '=', streamId).orderBy('seq', 'asc').execute()).map(
      (e) => e.op_type,
    );

  const streamRow = (id: string) => dbHandle.db.selectFrom('streams').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  const submit = (who: Person, op: Operation) =>
    server.pipeline.submitOperation(op, { userId: who.user.id, partyId: null, groupId: null }, undefined, { clientWrite: true });

  const refusal = async (who: Person, op: Operation) => {
    const ack = await submit(who, op);
    assert.equal(ack.ok, false, `${op.type} should have been refused`);
    return ack.ok ? null : (ack.rejection as { code: string; message?: string });
  };

  const storedIssues = () => dbHandle.db.selectFrom('issues').selectAll().orderBy('number', 'asc').execute();

  const storedMarkup = async (id: string) =>
    (await dbHandle.db.selectFrom('markups').select('record_json').where('id', '=', id).executeTakeFirstOrThrow())
      .record_json as { content: { comment?: string }; owner: { userId: string }; deleted: boolean };
  const storedPoints = async (markupId: string) =>
    (
      (await dbHandle.db.selectFrom('placements').select('record_json').where('markup_id', '=', markupId).executeTakeFirstOrThrow())
        .record_json as { geometry: { points: unknown } }
    ).geometry.points;

  it('keeps both edits when two people change different parts of one markup at the same time', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);

    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    await waitFor(() => !!a.doc.get(markup.id), 'Ada to see the new markup');
    await waitFor(() => settled(b), 'Ben to be synced');

    // Both edit before either has heard of the other's change: both leave in the same tick.
    b.doc.update(markup.id, { points: [[200, 200], [320, 280]] });
    a.doc.update(markup.id, { comment: 'Bolt grade is missing' });
    assert.equal(a.doc.sync.pendingCount, 1);
    assert.equal(b.doc.sync.pendingCount, 1);

    await waitFor(() => settled(a) && settled(b), 'both to be synced');
    await waitFor(
      () => a.doc.get(markup.id)!.points[0]![0] === 200 && b.doc.get(markup.id)!.comment === 'Bolt grade is missing',
      'each to see the other edit',
    );
    for (const client of [a, b]) {
      assert.equal(client.doc.sync.inbox.length, 0);
      assert.deepEqual(client.doc.get(markup.id)!.points, [[200, 200], [320, 280]]);
      assert.equal(client.doc.get(markup.id)!.comment, 'Bolt grade is missing');
    }
    assert.equal((await storedMarkup(markup.id)).content.comment, 'Bolt grade is missing');
    assert.deepEqual(await storedPoints(markup.id), [[200, 200], [320, 280]]);
    // Editing another person's markup does not change whose it is.
    assert.equal((await storedMarkup(markup.id)).owner.userId, ben.user.id);
  });

  it('keeps both edits when they were made offline and sent later', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    await waitFor(() => !!a.doc.get(markup.id) && settled(b), 'both to have the markup');

    await a.doc.disconnect();
    await b.doc.disconnect();
    b.doc.update(markup.id, { points: [[10, 300], [90, 360]] });
    a.doc.update(markup.id, { comment: 'Revise the splice' });
    assert.equal(a.doc.sync.connection, 'disconnected');
    assert.equal(a.doc.sync.pendingCount, 1);

    await a.doc.connect();
    await waitFor(() => settled(a), 'Ada to send her edit');
    await b.doc.connect();
    await waitFor(() => settled(b), 'Ben to send his edit');
    await waitFor(() => a.doc.get(markup.id)!.points[0]![1] === 300, 'Ada to receive the move');

    for (const client of [a, b]) {
      assert.equal(client.doc.sync.inbox.length, 0);
      assert.equal(client.doc.get(markup.id)!.comment, 'Revise the splice');
      assert.deepEqual(client.doc.get(markup.id)!.points, [[10, 300], [90, 360]]);
    }
  });

  it('rejects the later of two edits to the same part and keeps it in the inbox', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    await waitFor(() => !!a.doc.get(markup.id) && settled(b), 'both to have the markup');

    a.doc.update(markup.id, { comment: 'Ada wording' });
    b.doc.update(markup.id, { comment: 'Ben wording' });
    await waitFor(() => settled(a) && settled(b), 'both to be answered');
    await waitFor(() => a.doc.sync.inbox.length + b.doc.sync.inbox.length === 1, 'one edit to be rejected');

    const [winner, loser] = a.doc.sync.inbox.length ? [b, a] : [a, b];
    const winning = winner === a ? 'Ada wording' : 'Ben wording';
    await waitFor(() => loser.doc.get(markup.id)!.comment === winning, 'the loser to show the winning text');
    assert.equal(winner.doc.get(markup.id)!.comment, winning);
    assert.equal(loser.doc.sync.inbox[0]!.reason.code, 'conflict');
    assert.equal((await storedMarkup(markup.id)).content.comment, winning);
  });

  it('applies each operation once when the connection drops between commit and answer', async () => {
    const { ben, fixture } = await team();
    const b = await openClient(ben, fixture);
    let failures = 1;
    hooks.onAfterCommitBeforeAck = () => {
      if (failures-- > 0) throw new Error('simulated crash between commit and answer');
    };
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);

    await waitFor(() => settled(b) && b.sockets.length > 1, 'the client to reconnect and be synced');
    assert.equal(b.doc.sync.inbox.length, 0);
    assert.ok(b.doc.get(markup.id));
    const events = await dbHandle.db.selectFrom('events').select('op_id').where('stream_id', '=', fixture.documentId).execute();
    assert.equal(events.length, 2, 'the markup and its placement, once each');
  });

  it('reconnects by itself, catches up and sends what was waiting', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const first = rectangle(ben.user.name);
    b.doc.add(first);
    await waitFor(() => !!a.doc.get(first.id), 'Ada to see the first markup');

    b.sockets.at(-1)!.terminate();
    await waitFor(() => b.doc.sync.connection !== 'connected', 'Ben to notice the drop');
    const second = rectangle(ben.user.name, { comment: 'Drawn while offline' });
    b.doc.add(second);
    const third = rectangle(ada.user.name, { comment: 'Drawn meanwhile' });
    a.doc.add(third);

    await waitFor(() => !!b.doc.get(third.id) && !!a.doc.get(second.id), 'both to have everything');
    await waitFor(() => settled(a) && settled(b), 'both to be synced');
    assert.equal(a.doc.all().length, 3);
    assert.equal(b.doc.all().length, 3);
  });

  it('shows who else has the document open and on which page, without storing it', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    b.transport.setPage(1);
    const others = () => a.presence().filter((u) => u.connectionId !== a.transport.connectionId);
    await waitFor(() => others()[0]?.pageIndex === 1, "Ada to see Ben's page");
    assert.deepEqual(
      others().map((u) => [u.userId, u.name, u.pageIndex]),
      [[ben.user.id, ben.user.name, 1]],
    );
    await b.doc.disconnect();
    await waitFor(() => others().length === 0, 'Ben to disappear');
    const events = await dbHandle.db.selectFrom('events').select('op_id').execute();
    assert.equal(events.length, 0);
  });

  /** A socket of its own, speaking frames: `features` as a newer client lists them, or none as an older one. */
  async function rawViewer(who: Person, fixture: DocumentFixture, features?: string[]) {
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie: who.cookie, origin: baseUrl } });
    const inbox = new FrameInbox(ws);
    await new Promise((resolve) => ws.once('open', resolve));
    const send = (frame: unknown) => ws.send(JSON.stringify(frame));
    send({ type: 'hello', protocol: { min: 1, max: PROTOCOL_VERSION }, ...(features ? { features } : {}) });
    const welcome = await inbox.next((f) => f.type === 'welcome', 'welcome');
    send({ type: 'open', streamId: fixture.documentId, cursor: null, pendingOpIds: [] });
    await inbox.next((f) => f.type === 'presence', 'presence');
    const moves = () => inbox.frames.filter((f) => f.type === 'pointers').flatMap((f) => f.moves as PointerMove[]);
    const point = (at: unknown, streamId = fixture.documentId) => send({ type: 'pointer', streamId, at });
    return { ws, inbox, welcome, moves, point };
  }

  it('relays a pointer to others who take them, not to the sender or their other windows', async () => {
    const { ada, ben, fixture } = await team();
    const sender = await rawViewer(ada, fixture, ['pointers']);
    const own = await rawViewer(ada, fixture, ['pointers']);
    const other = await rawViewer(ben, fixture, ['pointers']);
    const older = await rawViewer(ben, fixture);
    assert.deepEqual(sender.welcome.features, ['pointers']);
    const id = sender.welcome.connectionId;

    sender.point({ pageIndex: 1, x: 120.5, y: 40, extra: 'not passed on' });
    await waitFor(() => other.moves().length === 1, 'Ben to see the pointer');
    assert.deepEqual(other.moves(), [{ connectionId: id, at: { pageIndex: 1, x: 120.5, y: 40 } }]);
    await pause(POINTER_FLUSH_MS * 2);
    sender.point(null);
    await waitFor(() => other.moves().length === 2, 'Ben to see it go');
    assert.deepEqual(other.moves()[1], { connectionId: id, at: null });

    await pause(150);
    assert.deepEqual([sender.moves(), own.moves(), older.moves()], [[], [], []]);
    assert.equal(older.inbox.frames.some((f) => f.type === 'error'), false);
    assert.equal(await eventCount(), 0);
    for (const v of [sender, own, other, older]) v.ws.close();
  });

  it('ignores pointers that make no sense or are for a document that is not open, and keeps the connection', async () => {
    const { ada, ben, fixture } = await team();
    const elsewhere = await secondDocument(fixture, ada.user);
    const sender = await rawViewer(ada, fixture, ['pointers']);
    const same = await rawViewer(ben, fixture, ['pointers']);
    const apart = await rawViewer(ben, elsewhere, ['pointers']);

    sender.point({ pageIndex: -1, x: 1, y: 1 });
    sender.point({ pageIndex: 0, x: 1e9, y: 1 });
    sender.point({ pageIndex: 0, x: null, y: 1 });
    sender.point('here');
    sender.point({ pageIndex: 0, x: 1, y: 1 }, elsewhere.documentId);
    sender.point({ pageIndex: 0, x: 7, y: 8 });
    await waitFor(() => same.moves().length > 0, 'the good one to arrive');
    await pause(150);
    assert.deepEqual(same.moves().map((m) => m.at), [{ pageIndex: 0, x: 7, y: 8 }]);
    assert.deepEqual(apart.moves(), []);
    assert.equal(sender.inbox.frames.some((f) => f.type === 'error'), false);
    assert.equal(sender.ws.readyState, WebSocket.OPEN);
    for (const v of [sender, same, apart]) v.ws.close();
  });

  it('drops a flood of moves quietly, still says the pointer went, and still takes edits', async () => {
    const { ada, ben, fixture } = await team();
    const sender = await rawViewer(ada, fixture, ['pointers']);
    const other = await rawViewer(ben, fixture, ['pointers']);
    for (let x = 0; x < 2000; x++) sender.point({ pageIndex: 0, x, y: 0 });
    sender.point(null);
    await waitFor(() => other.moves().at(-1)?.at === null, 'the end of it');
    // The burst allowed, plus what trickled back while the flood was read; far from all of them.
    const newest = Math.max(...other.moves().map((m) => m.at?.x ?? 0));
    assert.ok(newest < 200, `the newest move passed on was ${newest}`);
    sender.ws.send(JSON.stringify({ type: 'send', streamId: fixture.documentId, ops: [markupCreate(fixture, randomUUID())] }));
    await sender.inbox.sync('ack');
    assert.equal(sender.ws.readyState, WebSocket.OPEN);
    for (const v of [sender, other]) v.ws.close();
  });

  it('leaves the arrow where the pointer came to rest after more moves than are allowed', async () => {
    const { ada, ben, fixture } = await team();
    const sender = await rawViewer(ada, fixture, ['pointers']);
    const other = await rawViewer(ben, fixture, ['pointers']);
    for (let x = 1; x <= 200; x++) sender.point({ pageIndex: 0, x, y: 0 });
    await waitFor(() => other.moves().at(-1)?.at?.x === 200, 'the last place');
    for (const v of [sender, other]) v.ws.close();
  });

  /** A firm on the project, with these people in it. Nothing in the product assigns firms yet. */
  async function firm(fixture: DocumentFixture, ...people: Person[]): Promise<string> {
    const id = randomUUID();
    await dbHandle.pool.query('INSERT INTO parties (id, project_id, name, contract_role) VALUES ($1, $2, $3, $4)', [id, fixture.projectId, `Firm ${id.slice(0, 4)}`, 'consultant']);
    for (const who of people) await moveToFirm(fixture, who, id);
    return id;
  }
  const moveToFirm = (fixture: DocumentFixture, who: Person, partyId: string) =>
    dbHandle.pool.query('UPDATE project_members SET party_id = $1 WHERE project_id = $2 AND user_id = $3', [partyId, fixture.projectId, who.user.id]);
  const sideKeeps = (laneId: string, mode: 'open' | 'separated') =>
    dbHandle.pool.query('UPDATE lanes SET party_visibility_mode = $1 WHERE id = $2', [mode, laneId]);
  const maySeeWork = (laneId: string, viewer: string, owner: string) =>
    dbHandle.pool.query('INSERT INTO party_visibility (lane_id, viewer_party_id, owner_party_id) VALUES ($1, $2, $3)', [laneId, viewer, owner]);

  type Viewer = Awaited<ReturnType<typeof rawViewer>>;
  /** Who `viewer` was last told is here. */
  const listed = (viewer: Viewer) => (viewer.inbox.frames.filter((f) => f.type === 'presence').at(-1)!.users as PresenceUser[]).map((u) => u.connectionId).sort();
  const ids = (...viewers: Viewer[]) => viewers.map((v) => v.welcome.connectionId as string).sort();
  /** Each points once, and then who received whose. */
  async function seenBy(viewers: Record<string, Viewer>): Promise<Record<string, string[]>> {
    for (const v of Object.values(viewers)) v.inbox.frames.splice(0, v.inbox.frames.length, ...v.inbox.frames.filter((f) => f.type !== 'pointers'));
    for (const v of Object.values(viewers)) v.point({ pageIndex: 0, x: 1, y: 1 });
    await pause(300);
    const nameOf = new Map(Object.entries(viewers).map(([name, v]) => [v.welcome.connectionId, name]));
    return Object.fromEntries(Object.entries(viewers).map(([name, v]) => [name, [...new Set(v.moves().map((m) => nameOf.get(m.connectionId)!))].sort()]));
  }

  it('shows neither presence nor pointers across firms that a side keeps apart', async () => {
    const { ada, ben, fixture } = await team();
    const cy = await person('Cy Colleague');
    const lee = await person('Lee Lead');
    const noa = await person('Noa Nofirm');
    for (const who of [cy, lee, noa]) await addMember(dbHandle.db, fixture, who.user.id, 'reviewer');
    await firm(fixture, ada);
    const bens = await firm(fixture, ben, cy);
    const lead = await firm(fixture, lee);
    await sideKeeps(fixture.laneId, 'separated');
    for (const other of [ada, ben]) {
      const theirs = (await dbHandle.pool.query('SELECT party_id FROM project_members WHERE user_id = $1', [other.user.id])).rows[0].party_id as string;
      await maySeeWork(fixture.laneId, lead, theirs);
      await maySeeWork(fixture.laneId, theirs, lead);
    }
    assert.ok(bens);
    const a = await rawViewer(ada, fixture, ['pointers']);
    const b = await rawViewer(ben, fixture, ['pointers']);
    const c = await rawViewer(cy, fixture, ['pointers']);
    const l = await rawViewer(lee, fixture, ['pointers']);
    const n = await rawViewer(noa, fixture, ['pointers']);
    await pause(100);

    assert.deepEqual(listed(a), ids(a, l));
    assert.deepEqual(listed(b), ids(b, c, l));
    assert.deepEqual(listed(l), ids(a, b, c, l));
    assert.deepEqual(listed(n), ids(n));
    assert.deepEqual(await seenBy({ a, b, c, l, n }), { a: ['l'], b: ['c', 'l'], c: ['b', 'l'], l: ['a', 'b', 'c'], n: [] });
    for (const v of [a, b, c, l, n]) v.ws.close();
  });

  it('follows a firm change and a side coming to keep its firms apart', async () => {
    const { ada, ben, fixture } = await team();
    const adas = await firm(fixture, ada);
    await firm(fixture, ben);
    const a = await rawViewer(ada, fixture, ['pointers']);
    const b = await rawViewer(ben, fixture, ['pointers']);
    a.point({ pageIndex: 0, x: 1, y: 1 });
    await waitFor(() => b.moves().length === 1, 'Ben to see Ada on an open side');

    await sideKeeps(fixture.laneId, 'separated');
    await server.ws.revalidateAccess();
    await waitFor(() => b.moves().at(-1)?.at === null, 'Ben to be told Ada’s pointer is gone');
    await waitFor(() => listed(b).length === 1 && listed(a).length === 1, 'the lists to part');
    assert.deepEqual(await seenBy({ a, b }), { a: [], b: [] });

    await moveToFirm(fixture, ben, adas);
    await server.ws.revalidateAccess();
    await waitFor(() => listed(a).length === 2 && listed(b).length === 2, 'the lists to meet');
    assert.deepEqual(await seenBy({ a, b }), { a: ['b'], b: ['a'] });
    for (const v of [a, b]) v.ws.close();
  });

  it('takes a pointer away when the admin saves a process that keeps firms apart', async () => {
    const { ada, ben, fixture } = await team();
    await firm(fixture, ada);
    await firm(fixture, ben);
    // Keeping firms apart needs a lead firm with someone on the side; Lee opens nothing.
    const lee = await person('Lee Lead');
    await addMember(dbHandle.db, fixture, lee.user.id, 'reviewer');
    const lead = await firm(fixture, lee);
    const a = await rawViewer(ada, fixture, ['pointers']);
    const b = await rawViewer(ben, fixture, ['pointers']);
    a.point({ pageIndex: 0, x: 1, y: 1 });
    await waitFor(() => b.moves().length === 1, 'Ben to see Ada on an open side');

    const path = `/api/projects/${fixture.projectId}/process`;
    const current = (await (await api(ada, path)).json()) as { version: string; settings: { lanes: { id: string; partyVisibility?: unknown }[] } };
    current.settings.lanes.find((l) => l.id === fixture.laneId)!.partyVisibility = { mode: 'separated', leadPartyId: lead };
    const saved = await api(ada, path, { method: 'PUT', body: JSON.stringify({ settings: current.settings, baseVersion: current.version }), headers: { 'content-type': 'application/json' } });
    assert.equal(saved.status, 200, await saved.clone().text());

    await waitFor(() => b.moves().at(-1)?.at === null, 'Ben to be told Ada’s pointer is gone');
    await waitFor(() => listed(b).length === 1 && listed(a).length === 1, 'the lists to part');
    assert.deepEqual(await seenBy({ a, b }), { a: [], b: [] });
    for (const v of [a, b]) v.ws.close();
  });

  it('takes someone moved to another side from the first and shows them to the second', async () => {
    const { ada, ben, fixture } = await team();
    const cy = await person('Cy Checker');
    await addMember(dbHandle.db, fixture, cy.user.id, 'reviewer');
    const checkers = randomUUID();
    await dbHandle.pool.query('INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES ($1, $2, $3, $4, 1)', [checkers, fixture.projectId, fixture.scopeId, 'Checkers']);
    const toCheckers = (who: Person) => dbHandle.pool.query('UPDATE lane_members SET lane_id = $1 WHERE subject_id = $2', [checkers, who.user.id]);
    await toCheckers(cy);
    const a = await rawViewer(ada, fixture, ['pointers']);
    const b = await rawViewer(ben, fixture, ['pointers']);
    const c = await rawViewer(cy, fixture, ['pointers']);
    b.point({ pageIndex: 0, x: 1, y: 1 });
    await waitFor(() => a.moves().length === 1, 'Ada to see Ben');

    await toCheckers(ben);
    await server.ws.revalidateAccess();
    await waitFor(() => a.moves().at(-1)?.at === null, 'Ada to be told Ben’s pointer is gone');
    assert.deepEqual(a.moves().at(-1), { connectionId: b.welcome.connectionId, at: null });
    await waitFor(() => listed(a).length === 1 && listed(c).length === 2, 'the lists to change');
    assert.deepEqual(listed(a), ids(a));
    assert.deepEqual(listed(b), ids(b, c));
    assert.deepEqual(listed(c), ids(b, c));
    assert.deepEqual(await seenBy({ a, b, c }), { a: [], b: ['c'], c: ['b'] });
    for (const v of [a, b, c]) v.ws.close();
  });

  it('passes no pointer to or from a member who was removed', async () => {
    const { ada, ben, fixture } = await team();
    const a = await rawViewer(ada, fixture, ['pointers']);
    const b = await rawViewer(ben, fixture, ['pointers']);
    a.point({ pageIndex: 0, x: 1, y: 1 });
    await waitFor(() => b.moves().length === 1, 'Ben to see Ada while a member');

    const res = await api(ada, `/api/projects/${fixture.projectId}/members/${ben.user.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    await b.inbox.sync('revoked');
    a.point({ pageIndex: 0, x: 2, y: 2 });
    b.point({ pageIndex: 0, x: 3, y: 3 });
    await pause(200);
    assert.equal(b.moves().length, 1);
    assert.deepEqual(a.moves(), []);
    for (const v of [a, b]) v.ws.close();
  });

  it('lets reviewers change only their own markups, and viewers change nothing', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const vic = await person('Vic Viewer');
    await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const v = await openClient(vic, fixture);

    const adas = rectangle(ada.user.name);
    a.doc.add(adas);
    await waitFor(() => !!b.doc.get(adas.id) && !!v.doc.get(adas.id), 'everyone to see the markup');

    // The client has no edit rule here, so the server is what refuses.
    b.doc.update(adas.id, { comment: 'Not mine to change' });
    await waitFor(() => b.doc.sync.inbox.length === 1 && settled(b), 'the reviewer to be refused');
    assert.equal(b.doc.sync.inbox[0]!.reason.code, 'forbidden');
    assert.equal(b.doc.get(adas.id)!.comment, 'Check the beam depth');

    const drawn = rectangle(vic.user.name);
    v.doc.add(drawn);
    await waitFor(() => v.doc.sync.inbox.length === 1 && settled(v), 'the viewer to be refused');
    assert.equal(v.doc.sync.inbox[0]!.reason.code, 'forbidden');
    assert.equal(v.doc.get(drawn.id), undefined);
    assert.equal((await dbHandle.db.selectFrom('markups').select('id').execute()).length, 1);

    // An admin may delete anyone's.
    const bens = rectangle(ben.user.name);
    b.doc.add(bens);
    await waitFor(() => !!a.doc.get(bens.id), "Ada to see Ben's markup");
    a.doc.remove([bens.id]);
    await waitFor(() => !b.doc.get(bens.id) && settled(a), 'the delete to reach Ben');
    assert.equal((await storedMarkup(bens.id)).deleted, true);
  });

  it('stops sending to a removed member at once and gives outsiders nothing', async () => {
    const { ada, ben, fixture } = await team();
    const outsider = await person('Olive Outsider');
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    await waitFor(() => !!b.doc.get(markup.id), 'Ben to see the markup');

    const o = await openClient(outsider, fixture, { connect: false });
    await o.doc.connect();
    await waitFor(() => o.doc.sync.connection === 'revoked', 'the outsider to be refused');
    assert.equal(o.doc.all().length, 0);

    const res = await api(ada, `/api/projects/${fixture.projectId}/members/${ben.user.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    await waitFor(() => b.doc.sync.connection === 'revoked', 'Ben to be cut off');
    assert.equal(b.doc.all().length, 0);
    a.doc.add(rectangle(ada.user.name));
    await waitFor(() => settled(a), 'Ada to carry on');
    assert.equal(b.doc.all().length, 0);

    // Nothing he sends is taken any more, even straight into the pipeline.
    const refused = await server.pipeline.submitOperation(
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'markup.delete',
        entityId: markup.id,
        payload: {},
      } satisfies Operation,
      { userId: ben.user.id, partyId: null, groupId: null },
    );
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.rejection.code, 'forbidden');
  });

  it('writes access rows that row-level security checks on every read', async () => {
    const { ada, ben, fixture } = await team();
    const outsider = await person('Olive Outsider');
    const a = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    a.doc.update(markup.id, { comment: 'Second version' });
    await waitFor(() => settled(a), 'Ada to be synced');

    const access = await dbHandle.db.selectFrom('item_access').select(['item_kind', 'version_rev', 'lane_id']).where('item_id', '=', markup.id).execute();
    assert.deepEqual([...new Set(access.map((r) => r.version_rev))].sort(), [1, 2]);
    assert.ok(access.every((r) => r.lane_id === fixture.laneId));

    const visibleTo = async (userId: string) => {
      const client = await dbHandle.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
        await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
        const counts = await client.query<{ m: number; p: number; e: number }>(
          'SELECT (SELECT count(*)::int FROM markups) AS m, (SELECT count(*)::int FROM placements) AS p, (SELECT count(*)::int FROM events) AS e',
        );
        return counts.rows[0]!;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    assert.deepEqual(await visibleTo(ben.user.id), { m: 1, p: 1, e: 3 });
    assert.deepEqual(await visibleTo(outsider.user.id), { m: 0, p: 0, e: 0 });

    // An item without its access row is not sent, whatever the stream holds.
    await dbHandle.pool.query('DELETE FROM item_access WHERE item_id = $1', [markup.id]);
    const b = await openClient(ben, fixture);
    assert.equal(b.doc.all().length, 0);
  });

  it('refuses writes outside the document: another scope, another revision, or an unknown stream', async () => {
    const { ada, fixture } = await team();
    const other = await createDocumentFixture(dbHandle.db, ada.user);
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie: ada.cookie, origin: baseUrl } });
    const inbox = new FrameInbox(ws);
    await new Promise((resolve) => ws.once('open', resolve));
    try {
      const send = (frame: unknown) => ws.send(JSON.stringify(frame));
      send({ type: 'hello', protocol: { min: 1, max: PROTOCOL_VERSION } });
      await inbox.next((f) => f.type === 'welcome', 'welcome');
      send({ type: 'send', streamId: fixture.documentId, ops: [] });
      assert.equal((await inbox.next((f) => f.type === 'error', 'an error')).code, 'stream_not_open');
      send({ type: 'open', streamId: 'not-a-document', cursor: null, pendingOpIds: [] });
      assert.equal(((await inbox.sync('revoked')) as { reason: string }).reason, 'No access');
      send({ type: 'open', streamId: fixture.documentId, cursor: 'made-up', pendingOpIds: [] });
      assert.ok((await inbox.sync('welcome')).snapshot, 'a cursor it did not seal gets a snapshot');

      const create = (scopeId: string): Operation => ({
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: randomUUID(),
        payload: { scopeId, type: 'rect', content: { style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } } },
      });
      send({ type: 'send', streamId: fixture.documentId, ops: [create(other.scopeId)] });
      assert.equal(((await inbox.sync('reject')) as { reason: { code: string } }).reason.code, 'invalid');

      const good = create(fixture.scopeId);
      send({ type: 'send', streamId: fixture.documentId, ops: [good] });
      await inbox.sync('ack');
      const place = (revisionId: string, pageId: string): Operation => ({
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: randomUUID(),
        payload: { markupId: good.entityId, revisionId, pageId, geometry: { points: [[1, 1], [2, 2]] }, method: 'original', confidence: null, state: 'confirmed' },
      });
      send({ type: 'send', streamId: fixture.documentId, ops: [place(other.revisionId, other.pageIds[0]!)] });
      assert.match(((await inbox.sync('reject')) as { reason: { message: string } }).reason.message, /revision or page/);
      send({ type: 'send', streamId: fixture.documentId, ops: [place(fixture.revisionId, fixture.pageIds[0]!)] });
      await inbox.sync('ack');
      send({ type: 'send', streamId: fixture.documentId, ops: [place(fixture.revisionId, fixture.pageIds[1]!)] });
      assert.match(((await inbox.sync('reject')) as { reason: { message: string } }).reason.message, /already placed/);
    } finally {
      ws.close();
    }
  });

  it('uploads a PDF, opens it, adds a markup, and still has it after a reload', async () => {
    const ada = await person('Ada Admin');
    const created = await api(ada, '/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Wharf Pavilion' }),
    });
    assert.equal(created.status, 201);
    const projectId = ((await created.json()) as { project: { id: string } }).project.id;

    const pdf = blankPdf([{ width: 842, height: 595 }, { width: 595, height: 842 }]);
    const start = await api(ada, `/api/projects/${projectId}/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: 'S-101.pdf',
        totalBytes: pdf.byteLength,
        expectedSha256: createHash('sha256').update(pdf).digest('hex'),
      }),
    });
    assert.equal(start.status, 201);
    const { uploadId } = (await start.json()) as { uploadId: string };
    const chunk = await api(ada, `/api/projects/${projectId}/uploads/${uploadId}/chunks`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
      body: new Uint8Array(pdf),
    });
    assert.equal(chunk.status, 200);
    const done = await api(ada, `/api/projects/${projectId}/uploads/${uploadId}/complete`, { method: 'POST' });
    assert.equal(done.status, 201);
    const { documentId, revisionId } = (await done.json()) as { documentId: string; revisionId: string };
    await server.jobRunner.drain();

    const listed = await api(ada, `/api/projects/${projectId}/documents`);
    const list = (await listed.json()) as { documents: { id: string; number: string; revisions: { id: string; label: string; processingStatus: string; pageCount: number }[] }[] };
    assert.deepEqual(
      list.documents.map((d) => [d.id, d.number, d.revisions.map((r) => [r.id, r.label, r.processingStatus, r.pageCount])]),
      [[documentId, 'S-101', [[revisionId, '1', 'ready', 2]]]],
    );

    const base = `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}`;
    const opened = await api(ada, `${base}/open`);
    assert.equal(opened.status, 200);
    const info = (await opened.json()) as { streamId: string; scopeId: string; laneId: string; pages: string[]; role: string };
    assert.equal(info.role, 'project_admin');
    assert.equal(info.streamId, documentId);
    assert.equal(info.pages.length, 2);

    const file = await api(ada, `${base}/file`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'application/pdf');
    assert.equal(file.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);

    const outsider = await person('Olive Outsider');
    for (const path of [`${base}/open`, `${base}/file`, `/api/projects/${projectId}/documents`]) {
      assert.equal((await api(outsider, path)).status, 404, path);
    }

    const fixture: DocumentFixture = {
      projectId,
      documentId,
      revisionId,
      scopeId: info.scopeId,
      laneId: info.laneId,
      pageIds: info.pages,
    };
    const first = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name, { pageIndex: 1, comment: 'Kept after reload' });
    first.doc.add(markup);
    await waitFor(() => settled(first), 'the markup to be synced');
    await first.doc.disconnect();

    // A reload keeps nothing in memory: everything comes from the server again.
    const reloaded = await openClient(ada, fixture);
    await waitFor(() => !!reloaded.doc.get(markup.id), 'the markup after reload');
    const again = reloaded.doc.get(markup.id)!;
    assert.equal(again.pageIndex, 1);
    assert.equal(again.comment, 'Kept after reload');
    assert.deepEqual(again.points, markup.points);
  });

  it('restores a persisted client, with its unsent work, from the cursor it saved', async () => {
    const { ada, ben, fixture } = await team();
    const persistence = new MemorySyncPersistence();
    const first = await openClient(ben, fixture, { persistence });
    const sent = rectangle(ben.user.name);
    first.doc.add(sent);
    await waitFor(() => settled(first), 'the first markup to be synced');
    await first.doc.disconnect();
    const unsent = rectangle(ben.user.name, { comment: 'Made offline' });
    first.doc.add(unsent);
    await first.doc.whenPersisted();

    const a = await openClient(ada, fixture);
    const meanwhile = rectangle(ada.user.name);
    a.doc.add(meanwhile);
    await waitFor(() => settled(a), 'Ada to be synced');

    const second = await openClient(ben, fixture, { persistence });
    await waitFor(() => settled(second) && !!a.doc.get(unsent.id), 'the unsent markup to arrive');
    assert.equal(second.doc.all().length, 3);
    assert.equal(second.doc.sync.inbox.length, 0);
  });

  // ---- Permissions: every operation on someone else's work --------------------------------

  const actorOf = (who: Person) => ({ userId: who.user.id, partyId: null, groupId: null });

  /** An operation on the fixture's stream, with a fresh id. */
  const operation = <T extends Operation['type']>(
    fixture: DocumentFixture,
    type: T,
    entityId: string,
    payload: Extract<Operation, { type: T }>['payload'],
    extra: Partial<Pick<Operation, 'basedOn' | 'batchId' | 'batchSize' | 'clientTime'>> = {},
  ) => ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId: fixture.documentId, type, entityId, payload, ...extra }) as Operation;

  const markupCreate = (fixture: DocumentFixture, id: string, comment = 'Check the splice') =>
    operation(fixture, 'markup.create', id, {
      scopeId: fixture.scopeId,
      type: 'rect',
      content: { style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, comment },
    });

  const placementCreate = (fixture: DocumentFixture, id: string, markupId: string, revisionId: string, pageId: string) =>
    operation(fixture, 'placement.create', id, {
      markupId,
      revisionId,
      pageId,
      geometry: { points: [[1, 1], [2, 2]] },
      method: 'original',
      confidence: null,
      state: 'confirmed',
    });

  const asBatch = (ops: readonly Operation[]): Operation[] => {
    const batchId = randomUUID();
    return ops.map((op) => ({ ...op, batchId, batchSize: ops.length }));
  };

  /** A second revision of the fixture's document, where no markup is placed yet. */
  async function addRevision(fixture: DocumentFixture, ownerId: string): Promise<{ revisionId: string; pageId: string }> {
    const revisionId = randomUUID();
    const pageId = randomUUID();
    await dbHandle.db
      .insertInto('revisions')
      .values({ id: revisionId, document_id: fixture.documentId, label: '2', file_sha256: 'b'.repeat(64), file_size: 1, page_count: 1, processing_status: 'ready', processing_error: null, issued_by: ownerId, issued_at: new Date() })
      .execute();
    await dbHandle.db.insertInto('pages').values({ id: pageId, revision_id: revisionId, sheet_id: null, position: 0, width: 842, height: 595, rotation: 0 }).execute();
    return { revisionId, pageId };
  }

  const eventCount = async () => (await dbHandle.db.selectFrom('events').select('op_id').execute()).length;

  /** One markup and its placement by `who`, and a second pair they then deleted. */
  async function work(fixture: DocumentFixture, who: Person) {
    const ids = { live: randomUUID(), livePlacement: randomUUID(), gone: randomUUID(), gonePlacement: randomUUID() };
    const ops = [
      markupCreate(fixture, ids.live),
      placementCreate(fixture, ids.livePlacement, ids.live, fixture.revisionId, fixture.pageIds[0]!),
      markupCreate(fixture, ids.gone),
      placementCreate(fixture, ids.gonePlacement, ids.gone, fixture.revisionId, fixture.pageIds[0]!),
      operation(fixture, 'placement.delete', ids.gonePlacement, {}),
      operation(fixture, 'markup.delete', ids.gone, {}),
    ];
    const made = await server.pipeline.submitBatch(asBatch(ops), actorOf(who), undefined, { clientWrite: true });
    assert.equal(made.ok, true, JSON.stringify(made));
    return ids;
  }

  /** Every kind of change to the records `work` made, including what an undo sends to reverse one. */
  function changesTo(fixture: DocumentFixture, ids: Awaited<ReturnType<typeof work>>, other: { revisionId: string; pageId: string }) {
    return {
      'markup.patch': () => operation(fixture, 'markup.patch', ids.live, { set: { comment: 'Changed' } }, { basedOn: { comment: 0 } }),
      'markup.delete': () => operation(fixture, 'markup.delete', ids.live, {}),
      'markup.restore': () => operation(fixture, 'markup.restore', ids.gone, {}),
      'placement.create on another revision': () => placementCreate(fixture, randomUUID(), ids.live, other.revisionId, other.pageId),
      'placement.patch': () => operation(fixture, 'placement.patch', ids.livePlacement, { geometry: { points: [[5, 5], [9, 9]] } }, { basedOn: { geometry: 0 } }),
      'placement.delete': () => operation(fixture, 'placement.delete', ids.livePlacement, {}),
      'placement.restore': () => operation(fixture, 'placement.restore', ids.gonePlacement, {}),
    };
  }

  it('lets neither another reviewer nor a viewer send any change to someone else\'s markup, alone or in a batch', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const vic = await person('Vic Viewer');
    await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
    const other = await addRevision(fixture, ada.user.id);
    const ids = await work(fixture, ada);
    const stored = await eventCount();

    for (const [name, change] of Object.entries(changesTo(fixture, ids, other))) {
      for (const who of [ben, vic]) {
        const alone = await server.pipeline.submitOperation(change(), actorOf(who), undefined, { clientWrite: true });
        assert.equal(!alone.ok && alone.rejection.code, 'forbidden', `${name} by ${who.user.name}: ${JSON.stringify(alone)}`);
        // In a batch behind work of the sender's own, which then is not saved either.
        const own = randomUUID();
        const lead = who === ben ? [markupCreate(fixture, own), placementCreate(fixture, randomUUID(), own, other.revisionId, other.pageId)] : [];
        const batch = await server.pipeline.submitBatch(asBatch([...lead, change()]), actorOf(who), undefined, { clientWrite: true });
        assert.equal(!batch.ok && batch.rejection.code, 'forbidden', `batched ${name} by ${who.user.name}: ${JSON.stringify(batch)}`);
        assert.equal(!batch.ok && batch.index, lead.length, name);
      }
    }
    // A viewer may not make records of their own either.
    const created = await server.pipeline.submitOperation(markupCreate(fixture, randomUUID()), actorOf(vic), undefined, { clientWrite: true });
    assert.equal(!created.ok && created.rejection.code, 'forbidden');
    assert.equal(await eventCount(), stored, 'nothing was stored');

    // The same holds for a placement where the owner has none on this revision any more.
    const removed = await server.pipeline.submitOperation(operation(fixture, 'placement.delete', ids.livePlacement, {}), actorOf(ada), undefined, { clientWrite: true });
    assert.equal(removed.ok, true);
    const replaced = await server.pipeline.submitOperation(
      placementCreate(fixture, randomUUID(), ids.live, fixture.revisionId, fixture.pageIds[1]!),
      actorOf(ben),
      undefined,
      { clientWrite: true },
    );
    assert.equal(!replaced.ok && replaced.rejection.code, 'forbidden');
  });

  it('lets a reviewer made a viewer change nothing, their own work included', async () => {
    const { ben, fixture } = await team();
    const other = await addRevision(fixture, ben.user.id);
    const ids = await work(fixture, ben);
    const stored = await eventCount();
    await dbHandle.db
      .updateTable('project_members')
      .set({ role: 'viewer' })
      .where('project_id', '=', fixture.projectId)
      .where('user_id', '=', ben.user.id)
      .execute();

    for (const [name, change] of Object.entries(changesTo(fixture, ids, other))) {
      const alone = await server.pipeline.submitOperation(change(), actorOf(ben), undefined, { clientWrite: true });
      assert.equal(!alone.ok && alone.rejection.code, 'forbidden', `${name}: ${JSON.stringify(alone)}`);
      const batch = await server.pipeline.submitBatch(asBatch([change()]), actorOf(ben), undefined, { clientWrite: true });
      assert.equal(!batch.ok && batch.rejection.code, 'forbidden', `batched ${name}: ${JSON.stringify(batch)}`);
    }
    assert.equal(await eventCount(), stored, 'nothing was stored');
  });

  it('lets reviewers make every change to their own markups, and an admin to anyone\'s', async () => {
    for (const sender of ['owner', 'admin'] as const) {
      await dbHandle.pool.query('TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions CASCADE');
      const { ada, ben, fixture } = await team();
      const other = await addRevision(fixture, ada.user.id);
      const ids = await work(fixture, ben);
      const changes = changesTo(fixture, ids, other);
      const who = sender === 'owner' ? ben : ada;
      // In an order each one can apply in.
      for (const name of ['markup.patch', 'placement.patch', 'placement.create on another revision', 'placement.delete', 'markup.delete', 'markup.restore', 'placement.restore'] as const) {
        const result = await server.pipeline.submitOperation(changes[name](), actorOf(who), undefined, { clientWrite: true });
        assert.equal(result.ok, true, `${name} by the ${sender}: ${JSON.stringify(result)}`);
      }
    }
  });

  it('does not say that an id is in use in another project', async () => {
    const { ada, ben, fixture } = await team();
    const elsewhere = await createDocumentFixture(dbHandle.db, ada.user);
    const secret = await work(elsewhere, ada);
    const vic = await person('Vic Viewer');
    await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
    const submit = (op: Operation, who: Person) => server.pipeline.submitOperation(op, actorOf(who), undefined, { clientWrite: true });

    const taken = await submit(markupCreate(fixture, secret.live), ben);
    assert.deepEqual(!taken.ok && taken.rejection, { code: 'invalid', message: 'The server could not accept this operation' });
    const batch = await server.pipeline.submitBatch(
      asBatch([markupCreate(fixture, randomUUID()), markupCreate(fixture, secret.live)]),
      actorOf(ben),
      undefined,
      { clientWrite: true },
    );
    assert.deepEqual(!batch.ok && [batch.index, batch.rejection.code], [1, 'invalid']);
    // Someone who may not create at all hears the same for a used id as for a new one.
    for (const id of [secret.live, randomUUID()]) {
      const refused = await submit(markupCreate(fixture, id), vic);
      assert.equal(!refused.ok && refused.rejection.code, 'forbidden');
    }
  });

  // ---- Reads that fail, and sockets that go while one is under way --------------------------

  /** Lets a test hold one person's next reads: `reached` once one is waiting, until `release`. */
  function holdReadsFor(userId: string) {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = { reached: false, release };
    feedReader = async (...args) => {
      // The read itself is done first, so it sees the database as it was before the test goes on.
      const feed = await readFeed(...args);
      if (args[1] === userId) {
        held.reached = true;
        await wait;
      }
      return feed;
    };
    return held;
  }

  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it('never leaves a client showing synced while its document cannot be read, and recovers', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);

    let broken = true;
    let failures = 0;
    feedReader = async (...args) => {
      if (!broken) return readFeed(...args);
      failures++;
      throw new Error('simulated database error');
    };
    const first = rectangle(ada.user.name);
    a.doc.add(first);
    await waitFor(() => a.doc.sync.connection !== 'connected' && b.doc.sync.connection !== 'connected', 'both to be told');
    // While reads fail, reconnecting must not make either look up to date.
    for (let i = 0; i < 40; i++) {
      await pause(10);
      assert.notEqual(a.doc.sync.connection, 'connected');
      assert.notEqual(b.doc.sync.connection, 'connected');
    }
    assert.ok(failures > 2, 'they kept trying');
    const second = rectangle(ben.user.name, { comment: 'Drawn while the server could not read' });
    b.doc.add(second);

    broken = false;
    await waitFor(() => settled(a) && settled(b) && a.doc.all().length === 2 && b.doc.all().length === 2, 'both to catch up');
    assert.equal(a.doc.sync.inbox.length + b.doc.sync.inbox.length, 0);
    assert.equal(await eventCount(), 4, 'each operation was applied once');
  });

  it('recovers from a single failed read', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    let failures = 1;
    feedReader = async (...args) => {
      if (failures-- > 0) throw new Error('simulated database error');
      return readFeed(...args);
    };
    a.doc.add(rectangle(ada.user.name));
    a.doc.add(rectangle(ada.user.name));
    await waitFor(() => a.sockets.length + b.sockets.length === 3, 'the client whose read failed to reconnect');
    b.doc.add(rectangle(ben.user.name));
    await waitFor(() => settled(a) && settled(b) && a.doc.all().length === 3 && b.doc.all().length === 3, 'both to have everything');
    assert.equal(await eventCount(), 6);
  });

  it('shows no ghost of a socket that closed while its document was loading', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const others = () => a.presence().filter((u) => u.connectionId !== a.transport.connectionId);

    const held = holdReadsFor(ben.user.id);
    const b = await openClient(ben, fixture, { connect: false });
    await b.doc.connect();
    await waitFor(() => held.reached, 'the read for Ben to be under way');
    await b.doc.disconnect();
    await waitFor(() => server.ws.wss.clients.size === 1, 'the server to see the socket go');
    held.release();

    await pause(100);
    // Anything that announces presence again would show a ghost.
    a.transport.setPage(1);
    await waitFor(() => a.presence().some((u) => u.pageIndex === 1), 'presence to be announced again');
    assert.deepEqual(others(), []);
  });

  it('sends a member removed while their document loads nothing more, presence included', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    a.doc.add(rectangle(ada.user.name));
    await waitFor(() => settled(a), 'Ada to be synced');

    const held = holdReadsFor(ben.user.id);
    // A client of its own that does not hang up when told its access went.
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie: ben.cookie, origin: baseUrl } });
    const inbox = new FrameInbox(ws);
    await new Promise((resolve) => ws.once('open', resolve));
    try {
      ws.send(JSON.stringify({ type: 'hello', protocol: { min: 1, max: PROTOCOL_VERSION } }));
      await inbox.next((f) => f.type === 'welcome', 'welcome');
      ws.send(JSON.stringify({ type: 'open', streamId: fixture.documentId, cursor: null, pendingOpIds: [] }));
      await waitFor(() => held.reached, 'the read for Ben to be under way');
      const res = await api(ada, `/api/projects/${fixture.projectId}/members/${ben.user.id}`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      await inbox.sync('revoked');
      held.release();
      await pause(100);
      a.transport.setPage(1);
      await waitFor(() => a.presence().some((u) => u.pageIndex === 1), 'presence to be announced again');
      await pause(100);

      assert.deepEqual(
        inbox.frames.map((f) => (f.type === 'sync' ? (f.message as { type: string }).type : f.type)),
        ['welcome', 'revoked'],
      );
      assert.equal(a.presence().some((u) => u.userId === ben.user.id), false);
    } finally {
      held.release();
      ws.close();
    }
  });

  // ---- Operations that cannot be stored ---------------------------------------------------

  it('sets aside text the database cannot store, carries on, and does not send it again after a reload', async () => {
    const { ben, fixture } = await team();
    const persistence = new MemorySyncPersistence();
    const first = await openClient(ben, fixture, { persistence });
    const nul = rectangle(ben.user.name, { comment: 'Pasted \u0000 text' });
    const half = rectangle(ben.user.name, { comment: 'Cut emoji \ud83d' });
    const fine = rectangle(ben.user.name, { comment: 'Done \u{1F44D}' });
    first.doc.add(nul);
    first.doc.add(half);
    first.doc.add(fine);
    await waitFor(() => settled(first) && first.doc.sync.inbox.length === 2, 'both to be set aside and the rest sent');
    assert.deepEqual(first.doc.sync.inbox.map((e) => e.reason.code), ['invalid', 'invalid']);
    assert.match((first.doc.sync.inbox[0]!.reason as { message: string }).message, /cannot be saved/);
    assert.equal((await storedMarkup(fine.id)).content.comment, 'Done \u{1F44D}');
    assert.equal(first.sockets.length, 1, 'no reconnecting');
    assert.equal(await eventCount(), 2);
    await first.doc.whenPersisted();
    await first.doc.disconnect();

    const again = await openClient(ben, fixture, { persistence });
    await waitFor(() => settled(again), 'the reload to be synced');
    assert.equal(again.doc.sync.inbox.length, 2);
    await pause(200);
    assert.equal(again.sockets.length, 1);
    assert.equal(await eventCount(), 2);
  });

  it('answers a value the database refuses instead of failing for ever', async () => {
    const { ben, fixture } = await team();
    // A client time no timestamp holds: a data error from the database, not from validation.
    const bad = () => ({ ...markupCreate(fixture, randomUUID()), clientTime: 1e300 });
    const expected = { code: 'invalid', message: 'The server could not store this operation' };
    const alone = await server.pipeline.submitOperation(bad(), actorOf(ben), undefined, { clientWrite: true });
    assert.deepEqual(!alone.ok && alone.rejection, expected);
    const batch = await server.pipeline.submitBatch(asBatch([bad(), bad()]), actorOf(ben), undefined, { clientWrite: true });
    assert.deepEqual(!batch.ok && batch.rejection, expected);
    assert.equal(await eventCount(), 0);

    const b = await openClient(ben, fixture);
    assert.equal(b.doc.submitOps([bad()]), true);
    await waitFor(() => settled(b) && b.doc.sync.inbox.length === 1, 'the client to set it aside');
    assert.equal(b.sockets.length, 1);
  });

  // ---- Large edits ------------------------------------------------------------------------

  it('saves a bulk edit larger than one operation may be, as one batch', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markups = Array.from({ length: 150 }, (_, i) => rectangle(ben.user.name, { comment: `${i} ${'x'.repeat(2000)}` }));
    b.doc.batch(() => {
      for (const markup of markups) b.doc.add(markup);
    });
    await waitFor(() => settled(b) && a.doc.all().length === 150, 'the paste to be saved and delivered', 30_000);
    assert.equal(b.doc.sync.inbox.length, 0);
    const events = await dbHandle.db.selectFrom('events').select(sql<string>`payload_json->>'batchId'`.as('batch')).execute();
    assert.equal(events.length, 300);
    assert.equal(new Set(events.map((e) => e.batch)).size, 1);
    assert.ok(config.maxOpBytes < 150 * 2000);
  });

  it('keeps each operation within the operation limit, and a batch within the batch limit', async () => {
    const { ben, fixture } = await team();
    const big = markupCreate(fixture, randomUUID(), 'x'.repeat(config.maxOpBytes));
    const inBatch = await server.pipeline.submitBatch(asBatch([markupCreate(fixture, randomUUID()), big]), actorOf(ben), undefined, { clientWrite: true });
    assert.deepEqual(!inBatch.ok && [inBatch.index, inBatch.rejection.code], [1, 'payload_too_large']);
    const many = Math.ceil(config.maxBatchBytes / 200_000) + 1;
    const huge = asBatch(Array.from({ length: many }, () => markupCreate(fixture, randomUUID(), 'x'.repeat(200_000))));
    const over = await server.pipeline.submitBatch(huge, actorOf(ben), undefined, { clientWrite: true });
    assert.equal(!over.ok && over.rejection.code, 'payload_too_large');
    assert.equal(await eventCount(), 0);
  });

  // ---- Sessions ---------------------------------------------------------------------------

  it('says signed out when the session ended while the client was disconnected', async () => {
    const { ben, fixture } = await team();
    const b = await openClient(ben, fixture);
    let ended = 0;
    b.transport.onSessionEnded(() => ended++);
    // Gone before the socket drops, and without telling the open socket, as expiry during sleep is.
    await dbHandle.pool.query('DELETE FROM sessions WHERE user_id = $1', [ben.user.id]);
    b.sockets.at(-1)!.terminate();
    await waitFor(() => ended === 1, 'the client to be told');
    const made = b.sockets.length;
    await pause(300);
    assert.equal(b.sockets.length, made, 'it stops trying');
    assert.equal(b.doc.sync.connection, 'disconnected');
  });

  it('keeps a socket whose bytes are still arriving though no pong gets through, and drops it once they stop', async () => {
    const ben = await person('Ben Reviewer');
    const other = buildServer({ config: { ...config, wsHeartbeatMs: 300 }, db: dbHandle.db, pool: dbHandle.pool });
    const url = await other.app.listen({ host: config.host, port: 0 });
    try {
      // As a slow upload is: one message arriving in pieces, with no pong until it is whole.
      const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/ws`, { headers: { cookie: ben.cookie, origin: url }, autoPong: false });
      let closed = false;
      socket.on('close', () => (closed = true));
      await new Promise<void>((resolve, reject) => socket.once('open', resolve).once('error', reject));
      for (let i = 0; i < 15; i++) {
        socket.send('x', { fin: false });
        await pause(100);
      }
      assert.equal(closed, false);
      await waitFor(() => closed, 'the silent socket to be dropped');
    } finally {
      await other.app.close();
    }
  });

  it('raises an issue with the first status, numbers it across the project and shares it', async () => {
    const { ada, ben, fixture } = await team();
    const sections = await secondDocument(fixture, ada.user);
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const other = await openClient(ben, sections);

    const plain = rectangle(ada.user.name);
    const first = rectangle(ada.user.name, { comment: 'Beam splice bolt grade missing' });
    const second = rectangle(ada.user.name, { comment: 'Check the slab edge thickening' });
    for (const markup of [plain, first, second]) a.doc.add(markup);
    a.doc.update(first.id, { status: 'open' });
    await waitFor(() => settled(a) && b.doc.get(first.id)?.seq === 1, 'Ben to see number 1');
    assert.equal(b.doc.get(first.id)!.status, 'open');
    assert.equal(a.doc.get(first.id)!.seq, 1);
    assert.equal(b.doc.get(plain.id)!.seq, undefined, 'a markup without a status has no number');
    assert.equal(b.doc.get(plain.id)!.status, 'none');
    assert.equal((await storedIssues()).length, 1);

    // Raised on two documents at once: the numbers never meet.
    const elsewhere = rectangle(ben.user.name);
    other.doc.add(elsewhere);
    await waitFor(() => settled(other), 'the other document to be synced');
    a.doc.update(second.id, { status: 'actioned' });
    other.doc.update(elsewhere.id, { status: 'open' });
    await waitFor(() => settled(a) && settled(other), 'both to be answered');
    await waitFor(() => !!a.doc.get(second.id)?.seq && !!other.doc.get(elsewhere.id)?.seq, 'both numbers');
    assert.deepEqual([a.doc.get(second.id)!.seq, other.doc.get(elsewhere.id)!.seq].sort(), [2, 3]);

    // A tick is the issue's own field: the status stays.
    await waitFor(() => !!b.doc.get(second.id)?.seq, 'Ben to see the second number');
    b.doc.update(first.id, { checked: true });
    await waitFor(() => a.doc.get(first.id)?.checked === true, 'Ada to see the tick');
    assert.equal(a.doc.get(first.id)!.status, 'open');

    // Someone who opens it now gets the same, from rows row-level security lets them read.
    const late = await openClient(ben, fixture);
    await waitFor(() => !!late.doc.get(first.id), 'the snapshot');
    for (const markup of [first, second]) {
      const seen = late.doc.get(markup.id)!;
      const known = a.doc.get(markup.id)!;
      assert.deepEqual([seen.seq, seen.status, seen.checked, seen.statusHistory], [known.seq, known.status, known.checked, known.statusHistory]);
    }
    assert.equal(late.doc.all().find((m) => m.id === second.id)!.statusHistory!.at(-1)!.state, 'Actioned');
    assert.equal(Object.keys(late.doc.viewState().issues).length, 2, 'only this document’s issues');

    const issues = await storedIssues();
    assert.deepEqual(issues.map((i) => i.number), [1, 2, 3]);
    assert.equal(issues[0]!.ticked, true);
    assert.equal(issues[0]!.title, 'Beam splice bolt grade missing');
    const lanes = await dbHandle.db.selectFrom('issue_lane_state').select(['issue_id', 'status', 'status_event_id']).where('issue_id', '=', a.doc.issueFor(second.id)!.id).execute();
    assert.equal(lanes.length, 1);
    assert.ok(lanes[0]!.status_event_id);
    const links = await dbHandle.db.selectFrom('issue_links').selectAll().execute();
    assert.equal(links.length, 3);
    for (const client of [a, b, other, late]) assert.equal(client.doc.sync.inbox.length, 0);
  });

  it('sends the numbers one write gives as a single change', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const markups = [0, 1, 2].map(() => rectangle(ada.user.name));
    for (const m of markups) a.doc.add(m);
    await waitFor(() => settled(a), 'the markups');
    const delivered: string[][] = [];
    feedReader = async (...args) => {
      const feed = await readFeed(...args);
      if (args[1] === ben.user.id && feed.kind === 'events') delivered.push(...feed.units.map((u) => u.ops.map((op) => op.type)));
      return feed;
    };
    const b = await openClient(ben, fixture);

    a.doc.batch(() => markups.forEach((m) => a.doc.update(m.id, { status: 'actioned' })));
    await waitFor(() => markups.every((m) => !!b.doc.get(m.id)?.seq && !!a.doc.get(m.id)?.seq), 'all three numbers');

    assert.deepEqual(
      delivered.filter((types) => types.includes('issue.number')),
      [['issue.number', 'issue.number', 'issue.number']],
    );
    assert.deepEqual(markups.map((m) => b.doc.get(m.id)!.seq).sort(), [1, 2, 3]);
    assert.deepEqual(a.doc.confirmedState().issues, b.doc.confirmedState().issues);
  });

  it('lets only the closing list close, records the revision checked, and numbers nothing twice', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    a.doc.update(markup.id, { status: 'open' });
    await waitFor(() => b.doc.get(markup.id)?.seq === 1, 'Ben to see the issue');

    // The document itself asks nothing, so the server is what refuses.
    b.doc.update(markup.id, { status: 'closed' });
    await waitFor(() => b.doc.sync.inbox.length === 1 && settled(b), 'the reviewer to be refused');
    assert.equal(b.doc.sync.inbox[0]!.reason.code, 'forbidden');
    assert.equal(b.doc.get(markup.id)!.status, 'open');

    // Raising and closing in one go is refused as a whole: no issue, no number.
    const fresh = rectangle(ben.user.name);
    b.doc.add(fresh);
    b.doc.update(fresh.id, { status: 'closed' });
    await waitFor(() => b.doc.sync.inbox.length === 2 && settled(b), 'the whole batch to be refused');
    assert.equal(b.doc.get(fresh.id)!.status, 'none');
    assert.equal((await storedIssues()).length, 1);

    a.doc.update(markup.id, { status: 'closed' });
    await waitFor(() => b.doc.get(markup.id)?.status === 'closed', 'Ben to see it closed');
    const [event] = await dbHandle.db.selectFrom('status_events').selectAll().where('to_status', '=', 'closed').execute();
    assert.equal(event!.revision_seen_id, fixture.revisionId);
    assert.equal(event!.actor_user_id, ada.user.id);

    // A closed issue whose markup is deleted keeps its number.
    a.doc.remove([markup.id]);
    const next = rectangle(ada.user.name);
    a.doc.add(next);
    a.doc.update(next.id, { status: 'open' });
    await waitFor(() => a.doc.get(next.id)?.seq === 2, 'number 2');
  });

  it('refuses every status and tick operation from a viewer', async () => {
    const { ada, fixture } = await team();
    const vic = await person('Vic Viewer');
    await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
    const a = await openClient(ada, fixture);
    const [raised, plain] = [rectangle(ada.user.name), rectangle(ada.user.name)];
    a.doc.add(raised);
    a.doc.add(plain);
    a.doc.update(raised.id, { status: 'open' });
    await waitFor(() => settled(a) && a.doc.get(raised.id)?.seq === 1, 'the issue');
    const issueId = a.doc.issueFor(raised.id)!.id;
    const attempts: Operation[] = [
      rawOp(fixture, 'issue.create', randomUUID(), { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [plain.id] }),
      rawOp(fixture, 'issue.link', issueId, { markupId: plain.id }),
      rawOp(fixture, 'issue.patch', issueId, { checked: true }, { checked: 0 }),
      rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'actioned' }),
      rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'closed', revisionSeenId: fixture.revisionId }),
    ];
    for (const op of attempts) assert.equal((await refusal(vic, op))!.code, 'forbidden', op.type);
    assert.equal((await storedIssues()).length, 1);
    assert.equal((await storedIssues())[0]!.ticked, false);
    assert.equal((await dbHandle.db.selectFrom('status_events').select('id').execute()).length, 0);
  });

  it('checks what a modified client could send about issues', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const sections = await secondDocument(fixture, ada.user);
    const outsider = await person('Olive Outsider');
    const elsewhere = await createDocumentFixture(dbHandle.db, outsider.user);
    const a = await openClient(ada, fixture);
    const other = await openClient(ada, sections);
    const theirs = await openClient(outsider, elsewhere);
    const [markup, spare, gone] = [rectangle(ada.user.name), rectangle(ada.user.name), rectangle(ada.user.name)];
    for (const m of [markup, spare, gone]) a.doc.add(m);
    a.doc.update(markup.id, { status: 'open' });
    a.doc.remove([gone.id]);
    const onSections = rectangle(ada.user.name);
    other.doc.add(onSections);
    const foreign = rectangle(outsider.user.name);
    theirs.doc.add(foreign);
    theirs.doc.update(foreign.id, { status: 'open' });
    await waitFor(() => settled(a) && settled(other) && a.doc.get(markup.id)?.seq === 1, 'the set-up');
    await waitFor(() => settled(theirs) && theirs.doc.get(foreign.id)?.seq === 1, 'the other project to be set up');
    const issueId = a.doc.issueFor(markup.id)!.id;
    const foreignIssueId = theirs.doc.issueFor(foreign.id)!.id;

    const create = (markupIds: string[] | undefined, status = 'open', id: string = randomUUID()) =>
      rawOp(fixture, 'issue.create', id, { scopeId: fixture.scopeId, title: '', status, ...(markupIds ? { markupIds } : {}) });
    const transition = (patch: Record<string, unknown>) =>
      rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'actioned', ...patch });

    // Numbers are the server's alone.
    const numbering = { ...rawOp(fixture, 'issue.patch', issueId, {}), type: 'issue.number', payload: { number: 99 } } as unknown as Operation;
    assert.equal((await refusal(ada, numbering))!.code, 'invalid');
    assert.equal((await refusal(ben, create(undefined)))!.code, 'invalid');
    assert.equal((await refusal(ben, create([])))!.code, 'invalid');
    assert.equal((await refusal(ben, create([spare.id], 'signed-off')))!.code, 'invalid');
    assert.equal((await refusal(ben, create([gone.id])))!.code, 'deleted');
    // Another project's markup, and an unknown one, answer alike.
    assert.deepEqual(
      [(await refusal(ben, create([foreign.id])))!.code, (await refusal(ben, create([randomUUID()])))!.code],
      ['not_found', 'not_found'],
    );
    // An issue's markups are on one document, whether named together or linked later.
    assert.match((await refusal(ada, create([spare.id, onSections.id])))!.message ?? '', /one document/);
    assert.match((await refusal(ada, rawOp(fixture, 'issue.link', issueId, { markupId: onSections.id })))!.message ?? '', /one document/);
    // A markup has one issue: whoever raises it second decides again.
    assert.equal((await refusal(ben, create([markup.id])))!.code, 'conflict');
    // An issue id in use cannot be taken over. One used by another project reads as unusable,
    // without saying that it is taken.
    assert.equal((await refusal(ben, create([spare.id], 'open', issueId)))!.code, 'exists');
    assert.equal((await refusal(ben, create([spare.id], 'open', foreignIssueId)))!.code, 'invalid');
    // Another project's issue is not found here.
    assert.equal((await refusal(ben, transition({ issueId: foreignIssueId })))!.code, 'not_found');
    assert.equal((await refusal(ben, transition({ from: 'actioned', to: 'answered' })))!.code, 'conflict');
    assert.equal((await refusal(ben, transition({ to: 'signed-off' })))!.code, 'invalid');
    assert.equal((await refusal(ada, transition({ to: 'closed' })))!.code, 'invalid', 'closing names the revision checked');
    // The revision checked is one of the document the issue is about.
    for (const revisionSeenId of [sections.revisionId, elsewhere.revisionId]) {
      assert.match((await refusal(ada, transition({ to: 'closed', revisionSeenId })))!.message ?? '', /revision or page/);
    }
    assert.equal((await refusal(ben, transition({ to: 'closed', revisionSeenId: fixture.revisionId })))!.code, 'forbidden');
    assert.equal((await refusal(outsider, transition({})))!.code, 'forbidden');
    // Each kind of operation has its own kind of stream.
    for (const op of [
      { ...transition({}), streamId: fixture.documentId },
      { ...create([spare.id]), streamId: sections.documentId },
      { ...rawOp(fixture, 'markup.delete', spare.id, {}), streamId: fixture.projectId },
    ] as Operation[]) {
      assert.equal((await refusal(ada, op))!.code, 'unsupported_operation', op.type);
    }
    const nowhere = { ...transition({}), streamId: 'not-a-stream' } as Operation;
    const unlisted = await server.pipeline.submitOperation(nowhere, actorOf(ben));
    assert.equal(!unlisted.ok && unlisted.rejection.code, 'unsupported_operation');

    const mine = (await storedIssues()).filter((i) => i.project_id === fixture.projectId);
    assert.deepEqual(mine.map((i) => i.number), [1]);
    assert.equal((await dbHandle.db.selectFrom('status_events').select('id').execute()).length, 0);
  });

  it('takes over an open document only operations for its stream or its project’s', async () => {
    const { ada, fixture } = await team();
    const outsider = await person('Olive Outsider');
    const elsewhere = await createDocumentFixture(dbHandle.db, outsider.user);
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie: ada.cookie, origin: baseUrl } });
    const inbox = new FrameInbox(ws);
    const send = (frame: unknown) => ws.send(JSON.stringify(frame));
    try {
      await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
      send({ type: 'hello', protocol: { min: 1, max: 1 } });
      await inbox.next((f) => f.type === 'welcome', 'the welcome');
      send({ type: 'open', streamId: fixture.documentId, cursor: null, pendingOpIds: [] });
      await inbox.sync('welcome');
      const tick = (streamId: string) => ({ ...rawOp(fixture, 'issue.patch', randomUUID(), { checked: true }), streamId });
      send({ type: 'send', streamId: fixture.documentId, ops: [tick(elsewhere.projectId)] });
      assert.equal((await inbox.next((f) => f.type === 'error', 'an error')).code, 'invalid_frame');
      // One unit is for one stream.
      send({ type: 'send', streamId: fixture.documentId, ops: [tick(fixture.projectId), markupCreate(fixture, randomUUID())] });
      assert.equal((await inbox.next((f) => f.type === 'error', 'an error')).code, 'invalid_frame');
    } finally {
      ws.terminate();
    }
  });

  it('keeps an issue on the project’s stream, linked to its markup’s document, page and place', async () => {
    const { ada, fixture } = await team();
    const a = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name, { pageIndex: 1 });
    a.doc.add(markup);
    a.doc.update(markup.id, { status: 'actioned' });
    await waitFor(() => settled(a) && a.doc.get(markup.id)?.seq === 1, 'the issue');

    assert.deepEqual(await streamOps(fixture.documentId), ['markup.create', 'placement.create']);
    assert.deepEqual(await streamOps(fixture.projectId), ['issue.create', 'status.transition', 'issue.number']);
    assert.deepEqual(
      [await streamRow(fixture.documentId), await streamRow(fixture.projectId)].map((r) => [r.kind, r.project_id, Number(r.seq)]),
      [
        ['document', fixture.projectId, 2],
        ['project', fixture.projectId, 3],
      ],
    );
    const where = await dbHandle.db
      .selectFrom('issues')
      .innerJoin('issue_links', 'issue_links.issue_id', 'issues.id')
      .innerJoin('markups', 'markups.id', 'issue_links.markup_id')
      .innerJoin('placements', 'placements.markup_id', 'markups.id')
      .select(['issues.project_id', 'markups.stream_id', 'placements.page_id', 'placements.record_json'])
      .executeTakeFirstOrThrow();
    assert.deepEqual([where.project_id, where.stream_id, where.page_id], [fixture.projectId, fixture.documentId, fixture.pageIds[1]]);
    assert.deepEqual((where.record_json as { geometry: { points: unknown } }).geometry.points, markup.points);
  });

  it('records the markup’s author as who raised its issue, whoever sets the first status or tick', async () => {
    const { ada, ben, fixture } = await team();
    const cara = await person('Cara Reviewer');
    await addMember(dbHandle.db, fixture, cara.user.id, 'reviewer');
    // The closing list names whoever raised an issue.
    await dbHandle.db
      .updateTable('scopes')
      .set({ closing_json: JSON.stringify({ allowedClosers: [{ kind: 'author' }] }) })
      .where('id', '=', fixture.scopeId)
      .execute();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const c = await openClient(cara, fixture);
    const [ticked, set] = [rectangle(ben.user.name), rectangle(ben.user.name)];
    b.doc.add(ticked);
    b.doc.add(set);
    await waitFor(() => !!c.doc.get(set.id) && settled(b), 'Cara to see Ben’s markups');

    // Ticking a plain markup raises a numbered, open issue. So does setting a status.
    c.doc.update(ticked.id, { checked: true });
    c.doc.update(set.id, { status: 'actioned' });
    await waitFor(() => settled(c) && !!a.doc.get(set.id)?.seq && !!a.doc.get(ticked.id)?.seq, 'both numbers');
    assert.deepEqual([a.doc.get(ticked.id)!.status, a.doc.get(ticked.id)!.checked], ['open', true]);

    // The issues are Cara's, who made them. They count as raised by Ben, whose markups they are.
    const issues = await storedIssues();
    assert.deepEqual(issues.map((i) => i.owner_user_id), [cara.user.id, cara.user.id]);
    // Each client hears of them in its own time.
    await waitFor(() => [a, b, c].every((client) => [ticked, set].every((m) => !!client.doc.issueFor(m.id))), 'all three to have both issues');
    for (const client of [a, b, c]) {
      for (const markup of [ticked, set]) {
        const issue = client.doc.issueFor(markup.id)!;
        assert.deepEqual([issue.owner.userId, issue.raisedBy.userId], [cara.user.id, ben.user.id]);
      }
    }
    // Who did each thing is still recorded: the history and the events are Cara's.
    assert.equal(a.doc.get(ticked.id)!.statusHistory![0]!.author, cara.user.id);
    const actors = await dbHandle.db.selectFrom('events').select('actor_id').where('stream_id', '=', fixture.projectId).execute();
    assert.deepEqual([...new Set(actors.map((e) => e.actor_id))], [cara.user.id]);

    // The closing list's "whoever raised it" is therefore the markup's author, not the issue's owner.
    const issueId = a.doc.issueFor(set.id)!.id;
    const close = () =>
      rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'actioned', to: 'closed', revisionSeenId: fixture.revisionId });
    assert.equal((await refusal(cara, close()))!.code, 'forbidden');
    assert.equal((await submit(ben, close())).ok, true);
  });

  it('raises an issue and its first status in one transaction, once however often it is sent', async () => {
    const { ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    await waitFor(() => settled(b), 'the markup');
    const batch = (to: string) => {
      const issueId = randomUUID();
      return asBatch([
        rawOp(fixture, 'issue.create', issueId, { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [markup.id] }),
        rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to, revisionSeenId: fixture.revisionId }),
      ]);
    };

    // The status is refused, so no issue, link, number or event is left behind.
    const refused = await server.pipeline.submitBatch(batch('closed'), actorOf(ben), undefined, { clientWrite: true });
    assert.deepEqual(!refused.ok && [refused.index, refused.rejection.code], [1, 'forbidden']);
    assert.equal((await storedIssues()).length, 0);
    assert.equal((await dbHandle.db.selectFrom('issue_links').selectAll().execute()).length, 0);
    assert.deepEqual(await streamOps(fixture.projectId), []);

    const good = batch('actioned');
    const first = await server.pipeline.submitBatch(good, actorOf(ben), undefined, { clientWrite: true });
    const again = await server.pipeline.submitBatch(good, actorOf(ben), undefined, { clientWrite: true });
    assert.ok(first.ok && again.ok);
    assert.deepEqual(again.results.map((r) => [r.opId, r.seq, r.replayed]), first.results.map((r) => [r.opId, r.seq, true]));
    assert.deepEqual((await storedIssues()).map((i) => i.number), [1]);
    assert.deepEqual(await streamOps(fixture.projectId), ['issue.create', 'status.transition', 'issue.number']);
  });

  it('holds the document’s stream as well as the project’s while it raises an issue', async () => {
    const { ada, fixture } = await team();
    const a = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    await waitFor(() => settled(a), 'the markup');
    const raise = () =>
      rawOp(fixture, 'issue.create', randomUUID(), { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [markup.id] });

    // While something else holds the document's stream, as a change to the markup would, the issue waits.
    const holder = await dbHandle.pool.connect();
    let answered = false;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM streams WHERE id = $1 FOR UPDATE', [fixture.documentId]);
      const pending = submit(ada, raise()).then((ack) => {
        answered = true;
        return ack;
      });
      await pause(300);
      assert.equal(answered, false, 'the issue waits for the document');
      assert.equal((await storedIssues()).length, 0);
      // Deleted while the issue was waiting: it is not raised for a markup that is gone.
      await holder.query(`UPDATE markups SET record_json = jsonb_set(record_json, '{deleted}', 'true'), deleted = TRUE WHERE id = $1`, [markup.id]);
      await holder.query('COMMIT');
      const ack = await pending;
      assert.equal(!ack.ok && ack.rejection.code, 'deleted');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }

    // Deleting markups while issues are raised for them: neither waits for ever on the other.
    const many = Array.from({ length: 12 }, () => rectangle(ada.user.name));
    for (const m of many) a.doc.add(m);
    await waitFor(() => settled(a), 'the markups');
    const answers = await Promise.all(
      many.flatMap((m) => [
        submit(ada, rawOp(fixture, 'issue.create', randomUUID(), { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [m.id] })),
        submit(ada, rawOp(fixture, 'markup.delete', m.id, {})),
      ]),
    );
    for (const ack of answers) assert.ok(ack.ok || ack.rejection.code === 'deleted', JSON.stringify(ack));
    const numbers = (await storedIssues()).map((i) => i.number);
    assert.deepEqual(numbers, numbers.map((_, i) => i + 1), 'numbered without gaps or repeats');
  });

  it('locks the streams of one write in id order, so writes that share them cannot deadlock', async () => {
    const { ada, fixture } = await team();
    /** Waits until some transaction is waiting for a lock another holds. */
    const aWriteWaits = async () => {
      for (let i = 0; i < 400; i++) {
        const res = await dbHandle.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (res.rowCount) return;
        await pause(10);
      }
      assert.fail('Nothing waited for a lock');
    };
    // A document whose stream comes before the project's in id order, and one whose comes after, so
    // that neither "the document first" nor "the project first" passes for id order.
    for (const documentId of [`00000000${randomUUID().slice(8)}`, `ffffffff${randomUUID().slice(8)}`]) {
      const sheet = await secondDocument(fixture, ada.user, documentId);
      const a = await openClient(ada, sheet);
      const [markup, raised] = [rectangle(ada.user.name), rectangle(ada.user.name)];
      a.doc.add(markup);
      a.doc.add(raised);
      // The project's stream has a row to lock from its first issue on.
      a.doc.update(raised.id, { status: 'open' });
      await waitFor(() => settled(a) && !!a.doc.get(raised.id)?.seq, 'the set-up');
      const [first, second] = (
        await dbHandle.db.selectFrom('streams').select('id').where('id', 'in', [documentId, fixture.projectId]).orderBy('id', 'asc').execute()
      ).map((row) => row.id);

      // Another transaction takes the same two streams in id order, one at a time, while the server
      // raises an issue, which takes both. Had the server taken the later one first, each would now
      // hold what the other waits for, and Postgres would end one of them as a deadlock.
      const other = await dbHandle.pool.connect();
      try {
        const lock = (id: string) => other.query('SELECT 1 FROM streams WHERE id = $1 FOR UPDATE', [id]);
        await other.query('BEGIN');
        await lock(first!);
        const write = submit(
          ada,
          rawOp(sheet, 'issue.create', randomUUID(), { scopeId: sheet.scopeId, title: '', status: 'open', markupIds: [markup.id] }),
        ).then(
          (ack) => ({ ack, error: null }),
          (error: unknown) => ({ ack: null, error }),
        );
        await aWriteWaits();
        await lock(second!);
        await other.query('COMMIT');
        const { ack, error } = await write;
        assert.equal(error, null);
        assert.equal(ack!.ok, true, JSON.stringify(ack));
      } finally {
        await other.query('ROLLBACK').catch(() => undefined);
        other.release();
      }
    }
  });

  // ---- Who may raise, link and unlink ------------------------------------------------------

  it('raises every issue in the first open status, so none is born closed or past the rules', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const a = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    await waitFor(() => settled(a), 'the markup');
    const create = (status: string, id: string = randomUUID()) =>
      rawOp(fixture, 'issue.create', id, { scopeId: fixture.scopeId, title: '', status, markupIds: [markup.id] });

    // A reviewer, who may not close, and an admin, who may: neither makes an issue anywhere else.
    for (const who of [ben, ada]) {
      for (const status of ['closed', 'void', 'actioned', 'answered']) {
        assert.equal((await refusal(who, create(status)))!.code, 'invalid', `${who.user.name}: ${status}`);
      }
      const batch = await server.pipeline.submitBatch(asBatch([create('closed')]), actorOf(who), undefined, { clientWrite: true });
      assert.equal(!batch.ok && batch.rejection.code, 'invalid');
    }
    assert.equal((await storedIssues()).length, 0);
    assert.equal((await dbHandle.db.selectFrom('issue_lane_state').select('issue_id').execute()).length, 0);
    assert.deepEqual(await streamOps(fixture.projectId), []);

    // Closing is a change of its own: it is for the closing list, and records what was checked.
    const issueId = randomUUID();
    assert.equal((await submit(ben, create('open', issueId))).ok, true);
    const close = () =>
      rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'closed', revisionSeenId: fixture.revisionId });
    assert.equal((await refusal(ben, close()))!.code, 'forbidden');
    assert.equal((await submit(ada, close())).ok, true);
    const events = await dbHandle.db.selectFrom('status_events').select(['to_status', 'revision_seen_id']).execute();
    assert.deepEqual(events, [{ to_status: 'closed', revision_seen_id: fixture.revisionId }]);
  });

  it('links a markup to an issue only for someone who may edit it, and keeps who raised the issue', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const [bens, bens2, bens3] = [rectangle(ben.user.name), rectangle(ben.user.name), rectangle(ben.user.name)];
    const [adas, adas2, adas3, adas4] = [0, 1, 2, 3].map(() => rectangle(ada.user.name));
    for (const m of [adas, adas2, adas3, adas4]) a.doc.add(m!);
    for (const m of [bens, bens2, bens3]) b.doc.add(m);
    await waitFor(() => settled(a) && settled(b), 'the markups');
    const create = (markupIds: string[], id: string = randomUUID()) =>
      rawOp(fixture, 'issue.create', id, { scopeId: fixture.scopeId, title: '', status: 'open', markupIds });
    const link = (issueId: string, markupId: string) => rawOp(fixture, 'issue.link', issueId, { markupId });
    const refusedFor = async (who: Person, op: Operation) => (await refusal(who, op))!.code;

    // Ben raises an issue on his own markup, then tries to put Ada's on it.
    const issueId = randomUUID();
    assert.equal((await submit(ben, create([bens.id], issueId))).ok, true);
    assert.equal(await refusedFor(ben, link(issueId, adas!.id)), 'forbidden');
    // Nor may he raise one for his markup and hers, or for two of hers that are not one comment.
    assert.equal(await refusedFor(ben, create([bens2.id, adas!.id])), 'forbidden');
    assert.equal(await refusedFor(ben, create([adas!.id, adas2!.id])), 'forbidden');

    // Moving his own markup into her group does not get round it.
    for (const m of [adas, adas2]) a.doc.update(m!.id, { groupId: 'g-ada' });
    b.doc.update(bens2.id, { groupId: 'g-ada' });
    await waitFor(() => settled(a) && settled(b), 'the group');
    assert.equal(await refusedFor(ben, create([bens2.id, adas!.id])), 'forbidden');
    assert.equal((await storedIssues()).length, 1);

    // Her own grouped comment is hers throughout, so whoever may comment can raise it as a whole,
    // and it counts as raised by her.
    const adasIssue = randomUUID();
    assert.equal((await submit(ben, create([adas!.id, adas2!.id], adasIssue))).ok, true);
    // He did not raise it, so it is not his to add to.
    assert.equal(await refusedFor(ben, link(adasIssue, bens3.id)), 'forbidden');

    // An admin may link anyone's markup. Who raised the issue stays the author of its first one.
    assert.equal((await submit(ada, link(issueId, adas3!.id))).ok, true);
    assert.equal((await submit(ada, link(adasIssue, bens3.id))).ok, true);
    // Ben made both issues, so both are his. Only the one for his own markup counts as raised by him.
    const stored = new Map(
      (await storedIssues()).map((i) => [i.id, [i.owner_user_id, (i.record_json as { raisedBy: { userId: string } }).raisedBy.userId]]),
    );
    assert.deepEqual(stored.get(issueId), [ben.user.id, ben.user.id]);
    assert.deepEqual(stored.get(adasIssue), [ben.user.id, ada.user.id]);
    await waitFor(() => !!b.doc.issueFor(adas3!.id), 'Ben to see the link');
    assert.equal(b.doc.raiserOf(adas3!.id)!.userId, ben.user.id);
    assert.equal(b.doc.issueFor(adas4!.id), undefined);
  });

  it('lets whoever may edit a markup take it off an issue, which keeps at least one', async () => {
    const { ada, ben, fixture } = await team();
    await lockDown(fixture.scopeId);
    const cara = await person('Cara Reviewer');
    await addMember(dbHandle.db, fixture, cara.user.id, 'reviewer');
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const c = await openClient(cara, fixture);
    const [bens, caras] = [rectangle(ben.user.name), rectangle(cara.user.name)];
    b.doc.add(bens);
    c.doc.add(caras);
    await waitFor(() => settled(b) && settled(c) && !!a.doc.get(bens.id) && !!a.doc.get(caras.id), 'the markups');
    const issueId = randomUUID();
    const create = (markupIds: string[], id: string = randomUUID()) =>
      rawOp(fixture, 'issue.create', id, { scopeId: fixture.scopeId, title: '', status: 'open', markupIds });
    const unlink = (markupId: string) => rawOp(fixture, 'issue.unlink', issueId, { markupId });
    assert.equal((await submit(cara, create([caras.id], issueId))).ok, true);
    assert.equal((await submit(ada, rawOp(fixture, 'issue.link', issueId, { markupId: bens.id }))).ok, true);
    await waitFor(() => b.doc.get(bens.id)?.status === 'open', 'Ben to see his markup on the issue');

    // Cara raised the issue, but Ben's markup is not hers to change. It is his, whoever raised it.
    assert.equal((await refusal(cara, unlink(bens.id)))!.code, 'forbidden');
    assert.equal((await submit(ben, unlink(bens.id))).ok, true);
    await waitFor(() => b.doc.get(bens.id)?.status === 'none' && a.doc.get(bens.id)?.status === 'none', 'both to see it gone');
    assert.equal(a.doc.get(caras.id)!.status, 'open');
    const links = async () => (await dbHandle.db.selectFrom('issue_links').select(['issue_id', 'markup_id']).execute()).map((l) => l.markup_id);
    assert.deepEqual(await links(), [caras.id]);

    // The last markup stays: it is how a document finds the issue.
    for (const who of [cara, ada]) assert.match((await refusal(who, unlink(caras.id)))!.message ?? '', /at least one markup/);
    assert.deepEqual(await links(), [caras.id]);

    // The markup taken off is free to have an issue of its own, and a snapshot says the same.
    const next = randomUUID();
    assert.equal((await submit(ben, create([bens.id], next))).ok, true);
    const late = await openClient(ben, fixture);
    await waitFor(() => late.doc.issueFor(bens.id)?.id === next, 'the snapshot');
    assert.deepEqual(late.doc.issueFor(caras.id)!.markupIds, [caras.id]);
    assert.equal(late.doc.issueFor(caras.id)!.owner.userId, cara.user.id);
    for (const client of [a, b, c, late]) assert.equal(client.doc.sync.inbox.length, 0);
  });

  // ---- Falling behind ---------------------------------------------------------------------

  it('answers an accepted status change as accepted when its sender is far enough behind for a snapshot', async () => {
    const { ben, fixture } = await team();
    const b = await openClient(ben, fixture);
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    b.doc.update(markup.id, { status: 'open' });
    await waitFor(() => settled(b) && !!b.doc.get(markup.id)?.seq, 'the issue');

    // From here, a catch-up with anything to bring is too long, as after others' bulk changes.
    const reads: { kind: string; applied: number }[] = [];
    feedReader = async (db, userId, streamId, position, pending) => {
      const feed = await readFeed(db, userId, streamId, position, pending, 0);
      reads.push({ kind: feed.kind, applied: feed.kind === 'snapshot' ? feed.appliedOpIds.length : 0 });
      return feed;
    };
    b.doc.update(markup.id, { status: 'actioned' });
    await waitFor(() => settled(b) && reads.some((r) => r.kind === 'snapshot'), 'the answer');
    await pause(100);

    assert.ok(reads.some((r) => r.kind === 'snapshot' && r.applied === 1), JSON.stringify(reads));
    assert.deepEqual(b.doc.sync.inbox, []);
    assert.equal(b.doc.get(markup.id)!.status, 'actioned');
    assert.equal((await dbHandle.db.selectFrom('status_events').select('id').where('to_status', '=', 'actioned').execute()).length, 1);
    // Undo still stops once at the status change.
    assert.equal(b.doc.undoHistory()[0]!.label, 'Set status (cannot be undone)');
    assert.deepEqual(await b.doc.undo(), { ok: false, reason: 'permanent' });
  });

  it('answers a status change as accepted when it commits while a live read that ends in a snapshot is starting', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    b.doc.update(markup.id, { status: 'open' });
    await waitFor(() => settled(b) && !!b.doc.get(markup.id)?.seq && !!a.doc.get(markup.id)?.seq, 'the issue');

    // Ben's next live read waits before it starts, and ends in a snapshot.
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let waiting = false;
    const reads: { kind: string; applied: number }[] = [];
    feedReader = async (db, userId, streamId, position, pending) => {
      if (userId !== ben.user.id) return readFeed(db, userId, streamId, position, pending);
      const first = !waiting && !reads.length;
      if (first) {
        waiting = true;
        await released;
      }
      const feed = await readFeed(db, userId, streamId, position, pending, first ? 0 : undefined);
      reads.push({ kind: feed.kind, applied: feed.kind === 'snapshot' ? feed.appliedOpIds.length : 0 });
      return feed;
    };
    // Ada's change wakes it. Ben's status change then commits before that read has begun.
    a.doc.add(rectangle(ada.user.name));
    await waitFor(() => waiting, 'the read to be asked for');
    b.doc.update(markup.id, { status: 'actioned' });
    const deadline = Date.now() + 8000;
    while (!(await dbHandle.db.selectFrom('status_events').select('id').where('to_status', '=', 'actioned').execute()).length) {
      assert.ok(Date.now() < deadline, 'the status change was not committed');
      await pause(10);
    }
    release();
    await waitFor(() => settled(b) && reads.length > 1, 'the answer');
    await pause(100);

    assert.deepEqual(reads[0], { kind: 'snapshot', applied: 1 }, JSON.stringify(reads));
    assert.deepEqual(b.doc.sync.inbox, []);
    assert.equal(b.doc.get(markup.id)!.status, 'actioned');
    assert.equal(b.doc.undoHistory()[0]!.label, 'Set status (cannot be undone)');
    assert.deepEqual(await b.doc.undo(), { ok: false, reason: 'permanent' });
  });

  it('weighs a catch-up only by the events its reader would be sent', async () => {
    const { ada, ben, fixture } = await team();
    const sections = await secondDocument(fixture, ada.user);
    const a = await openClient(ada, fixture);
    const other = await openClient(ada, sections);
    const start = await readFeed(dbHandle.db, ben.user.id, fixture.documentId, null);
    assert.ok(start.kind === 'snapshot');

    // Much happens on another document of the project, to its markups and to their issues.
    const elsewhere = [0, 1, 2].map(() => rectangle(ada.user.name));
    for (const m of elsewhere) other.doc.add(m);
    for (const m of elsewhere) other.doc.update(m.id, { status: 'actioned' });
    await waitFor(() => settled(other) && !!other.doc.get(elsewhere[2]!.id)?.seq, 'the other document');

    // And events of this document that nobody has been given, as in a lane hidden from the reader.
    const head = Number((await streamRow(fixture.documentId).catch(() => ({ seq: '0' }))).seq);
    await dbHandle.db
      .insertInto('streams')
      .values({ id: fixture.documentId, kind: 'document', seq: '0' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    for (let seq = head + 1; seq <= head + 10; seq++) {
      await dbHandle.db
        .insertInto('events')
        .values({
          stream_id: fixture.documentId,
          seq: String(seq),
          op_id: randomUUID(),
          actor_id: ada.user.id,
          op_type: 'markup.delete',
          entity_id: randomUUID(),
          payload_json: sql`'{}'::jsonb`,
          received_at: new Date(),
          client_time: null,
          item_kind: 'markup',
          version_rev: 1,
          lane_id: fixture.laneId,
        })
        .execute();
    }
    await dbHandle.db.updateTable('streams').set({ seq: String(head + 10) }).where('id', '=', fixture.documentId).execute();

    // One markup here: two events this reader would be sent.
    const here = rectangle(ada.user.name);
    a.doc.add(here);
    await waitFor(() => settled(a), 'the markup here');
    const within = await readFeed(dbHandle.db, ben.user.id, fixture.documentId, start.head, [], 2);
    assert.ok(within.kind === 'events', within.kind);
    assert.deepEqual(within.units.flatMap((u) => u.ops.map((op) => op.type)), ['markup.create', 'placement.create']);
    assert.equal((await readFeed(dbHandle.db, ben.user.id, fixture.documentId, start.head, [], 1)).kind, 'snapshot');
    // A position ahead of the stream, as after a restore from a backup, starts again.
    const ahead = { ...within.head, document: within.head.document + 1 };
    assert.equal((await readFeed(dbHandle.db, ben.user.id, fixture.documentId, ahead)).kind, 'snapshot');
  });

  /**
   * Adds events to the project's stream that no one is sent, as work hidden from a reader would,
   * far faster than making them.
   */
  async function hiddenProjectEvents(fixture: DocumentFixture, actorId: string, count: number): Promise<void> {
    const { db } = dbHandle;
    await db.insertInto('streams').values({ id: fixture.projectId, kind: 'document', seq: '0' }).onConflict((oc) => oc.doNothing()).execute();
    const head = Number((await streamRow(fixture.projectId)).seq);
    await sql`INSERT INTO events (stream_id, seq, op_id, actor_id, op_type, entity_id, payload_json, received_at, client_time, item_kind, version_rev, lane_id)
      SELECT ${fixture.projectId}, ${head}::bigint + n, gen_random_uuid()::text, ${actorId}, 'issue.patch', gen_random_uuid()::text, '{}'::jsonb, now(), NULL, 'issue', 1, ${fixture.laneId}
      FROM generate_series(1, ${count}::int) AS n`.execute(db);
    await db.updateTable('streams').set({ seq: String(head + count) }).where('id', '=', fixture.projectId).execute();
  }

  /** Notes where each read for one person starts, how far it reaches and what it brings. */
  function watchReads(userId: string) {
    const reads: { from: FeedPosition | null; head: FeedPosition; kind: string; units: number }[] = [];
    feedReader = async (...args) => {
      const feed = await readFeed(...args);
      if (args[1] === userId && feed.kind !== 'denied') {
        reads.push({ from: args[3], head: feed.head, kind: feed.kind, units: feed.kind === 'events' ? feed.units.length : 0 });
      }
      return feed;
    };
    return reads;
  }

  it('does not look through more than a set number of events to catch a reader up', async () => {
    const { ada, ben, fixture } = await team();
    const start = await readFeed(dbHandle.db, ben.user.id, fixture.documentId, null);
    assert.ok(start.kind === 'snapshot');
    await hiddenProjectEvents(fixture, ada.user.id, 12);
    const read = (maxScan?: number) => readFeed(dbHandle.db, ben.user.id, fixture.documentId, start.head, [], undefined, maxScan);
    const within = await read(12);
    assert.ok(within.kind === 'events' && within.units.length === 0, within.kind);
    assert.equal((await read(11)).kind, 'snapshot');

    // As the server reads: it allows for more than it would send, and no more than its limit.
    assert.ok(MAX_CATCH_UP_SCAN > MAX_CATCH_UP_EVENTS);
    await hiddenProjectEvents(fixture, ada.user.id, MAX_CATCH_UP_SCAN - 11);
    assert.equal((await read()).kind, 'snapshot');
  });

  it('does not look again, on the next reconnect, at events that brought a reader nothing', async () => {
    const { ada, ben, fixture } = await team();
    const b = await openClient(ben, fixture);
    await b.doc.disconnect();
    await hiddenProjectEvents(fixture, ada.user.id, 25);

    const reads = watchReads(ben.user.id);
    for (const count of [1, 2]) {
      await b.doc.connect();
      await waitFor(() => b.doc.sync.connection === 'connected' && reads.length === count, `reconnect ${count}`);
      await b.doc.disconnect();
    }
    assert.deepEqual(reads.map((r) => [r.kind, r.units]), [['events', 0], ['events', 0]]);
    assert.notDeepEqual(reads[0]!.from, reads[0]!.head, 'the first looked through them');
    assert.deepEqual(reads[1]!.from, reads[0]!.head, 'the second began where the first ended');
  });

  it('sends an open document a newer cursor once enough has happened that it is not sent', async () => {
    const { ada, ben, fixture } = await team();
    const sections = await secondDocument(fixture, ada.user);
    const other = await openClient(ada, sections);
    const b = await openClient(ben, fixture);
    const reads = watchReads(ben.user.id);

    /** Raises an issue on the other document, which wakes Ben's with nothing for it. */
    const elsewhere = async () => {
      const read = reads.length;
      const markup = rectangle(ada.user.name);
      other.doc.add(markup);
      other.doc.update(markup.id, { status: 'actioned' });
      await waitFor(() => settled(other) && !!other.doc.get(markup.id)?.seq && reads.length > read, 'the other document');
      await pause(100);
    };
    const before = b.doc.sync.cursor;
    await elsewhere();
    assert.equal(b.doc.sync.cursor, before, 'a little is not worth a message');

    await hiddenProjectEvents(fixture, ada.user.id, MAX_UNREPORTED_EVENTS);
    await elsewhere();
    await waitFor(() => b.doc.sync.cursor !== before, 'a newer cursor');
    assert.ok(reads.every((r) => r.kind === 'events' && r.units === 0), JSON.stringify(reads));
    const head = reads.at(-1)!.head;

    await b.doc.disconnect();
    const read = reads.length;
    await b.doc.connect();
    await waitFor(() => b.doc.sync.connection === 'connected' && reads.length > read, 'the reconnect');
    assert.deepEqual(reads[read]!.from, head, 'nothing is looked through again');
  });

  it('sends a snapshot once what a reader may see changes, so nothing it was moved past is lost', async () => {
    const { ada, ben, fixture } = await team();
    const { db } = dbHandle;
    // A second lane Ben is not in. The server makes one lane a project, so this one is set up by hand.
    const walled = randomUUID();
    await db
      .insertInto('lanes')
      .values({ id: walled, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Checkers', position: 1, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    const join = () => db.insertInto('lane_members').values({ lane_id: walled, subject_kind: 'user', subject_id: ben.user.id }).execute();
    const leave = () => db.deleteFrom('lane_members').where('lane_id', '=', walled).where('subject_id', '=', ben.user.id).execute();

    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    await b.doc.disconnect();
    const hidden = rectangle(ada.user.name);
    a.doc.add(hidden);
    await waitFor(() => settled(a), 'the hidden markup');
    await db.updateTable('item_access').set({ lane_id: walled }).where('lane_id', '=', fixture.laneId).execute();

    const reads = watchReads(ben.user.id);
    /** What Ben's reconnect reads. */
    const reconnect = async () => {
      await b.doc.disconnect();
      const read = reads.length;
      await b.doc.connect();
      await waitFor(() => b.doc.sync.connection === 'connected' && reads.length > read, 'the reconnect');
      return reads[read]!;
    };
    assert.deepEqual([(await reconnect()).kind, b.doc.get(hidden.id)], ['events', undefined]);
    // Ben now stands past the events that made the markup.
    const passed = await reconnect();
    assert.deepEqual([passed.kind, passed.from], ['events', passed.head]);

    await join();
    assert.equal((await reconnect()).kind, 'snapshot');
    assert.ok(b.doc.get(hidden.id), 'what the new lane holds arrives');
    assert.equal((await reconnect()).kind, 'events', 'and the new position stands');

    // The same for a document that stays open, on the next change that wakes it.
    for (const [change, kind, seen] of [[leave, 'snapshot', false], [join, 'snapshot', true]] as const) {
      await change();
      const read = reads.length;
      const next = rectangle(ada.user.name);
      a.doc.add(next);
      await waitFor(() => !!b.doc.get(next.id), 'the next change');
      assert.deepEqual([reads[read]!.kind, !!b.doc.get(hidden.id)], [kind, seen]);
    }

    // A release would add access to a version already written, which a position does not count
    // (see `sightOf`). Whatever makes the server take one has to deal with that first.
    const release = rawOp(fixture, 'release.create', randomUUID(), { gateId: null, toLaneIds: [walled], items: [{ kind: 'markup', id: hidden.id, rev: 1 }] });
    const released = await server.pipeline.submitOperation(release, { userId: ada.user.id, partyId: null, groupId: null });
    assert.equal(!released.ok && released.rejection.code, 'unsupported_operation');
  });

  it('brings a document its own issues from the project’s stream, live and after a reconnect', async () => {
    const { ada, ben, fixture } = await team();
    const sections = await secondDocument(fixture, ada.user);
    const a = await openClient(ada, fixture);
    const other = await openClient(ada, sections);
    const b = await openClient(ben, fixture);
    const [here, there] = [rectangle(ada.user.name), rectangle(ada.user.name)];
    a.doc.add(here);
    other.doc.add(there);
    await waitFor(() => !!b.doc.get(here.id) && settled(other), 'both documents to have their markup');
    await b.doc.disconnect();

    a.doc.update(here.id, { status: 'actioned' });
    other.doc.update(there.id, { status: 'open' });
    await waitFor(() => settled(a) && settled(other) && !!a.doc.get(here.id)?.seq, 'both issues');
    a.doc.update(here.id, { checked: true });
    await waitFor(() => settled(a), 'the tick');

    // Reconnecting with its cursor, it catches up by events from both streams, not a new snapshot.
    const reads: string[] = [];
    feedReader = async (...args) => {
      const feed = await readFeed(...args);
      reads.push(feed.kind);
      return feed;
    };
    await b.doc.connect();
    await waitFor(() => b.doc.get(here.id)?.checked === true, 'Ben to catch up');
    assert.equal(reads[0], 'events');
    assert.deepEqual([b.doc.get(here.id)!.status, b.doc.get(here.id)!.seq], ['actioned', a.doc.get(here.id)!.seq]);
    assert.deepEqual(Object.values(b.doc.viewState().issues).map((i) => i.markupIds), [[here.id]]);
    assert.equal(Object.values(b.doc.viewState().statusEvents).length, 1);

    // Live: the other document's change is not this one's to hear.
    other.doc.update(there.id, { status: 'answered' });
    a.doc.update(here.id, { status: 'answered' });
    await waitFor(() => b.doc.get(here.id)?.status === 'answered', 'Ben to see the change here');
    assert.equal(Object.values(b.doc.viewState().issues).length, 1);
    assert.equal(b.doc.sync.inbox.length, 0);
  });

  it('lets row-level security hand the project’s issue events only to those who may see them', async () => {
    const { ada, ben, fixture } = await team();
    const outsider = await person('Olive Outsider');
    await createDocumentFixture(dbHandle.db, outsider.user);
    const a = await openClient(ada, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    a.doc.update(markup.id, { status: 'actioned' });
    await waitFor(() => settled(a) && !!a.doc.get(markup.id)?.seq, 'the issue');

    /** What a query with no conditions of its own returns, read as that person. */
    const visibleTo = async (userId: string) => {
      const client = await dbHandle.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
        await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
        const count = async (sqlText: string) => (await client.query(sqlText, [fixture.projectId])).rowCount;
        return [
          await count('SELECT 1 FROM events WHERE stream_id = $1'),
          await count('SELECT 1 FROM issues WHERE project_id = $1'),
          await count('SELECT 1 FROM status_events WHERE project_id = $1'),
          await count('SELECT 1 FROM issue_links WHERE issue_id IN (SELECT id FROM issues WHERE project_id = $1)'),
        ];
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    assert.deepEqual(await visibleTo(ben.user.id), [3, 1, 1, 1]);
    assert.deepEqual(await visibleTo(outsider.user.id), [0, 0, 0, 0]);
    assert.equal((await readFeed(dbHandle.db, outsider.user.id, fixture.documentId, null)).kind, 'denied');
    // Each issue version has the audience rows a markup's has: released within the one lane.
    const kinds = await dbHandle.db
      .selectFrom('item_access')
      .select(['item_kind', 'lane_id'])
      .where('item_kind', 'in', ['issue', 'statusEvent'])
      .execute();
    assert.ok(kinds.length >= 3 && kinds.every((k) => k.lane_id === fixture.laneId));
  });

  it('gives an issue its maker’s firm and lane, and shows it by them, whoever drew the markup', async () => {
    const { ada, ben, fixture } = await team();
    const { db } = dbHandle;
    const abe = await person('Abe Reviewer');
    const bea = await person('Bea Reviewer');
    for (const who of [abe, bea]) await addMember(db, fixture, who.user.id, 'reviewer');
    // The server has no way to put people in firms yet, so this sets two up by hand: Southbank
    // sees what Northgate drafts, and not the other way about.
    const [north, south] = [randomUUID(), randomUUID()];
    await db
      .insertInto('parties')
      .values([
        { id: north, project_id: fixture.projectId, company_id: null, name: 'Northgate Civil', contract_role: 'lead_consultant' },
        { id: south, project_id: fixture.projectId, company_id: null, name: 'Southbank Services', contract_role: 'subconsultant' },
      ])
      .execute();
    for (const [firm, people] of [[north, [ada, abe]], [south, [ben, bea]]] as const) {
      await db.updateTable('project_members').set({ party_id: firm }).where('user_id', 'in', people.map((p) => p.user.id)).execute();
    }
    await db.updateTable('lanes').set({ party_visibility_mode: 'custom' }).where('id', '=', fixture.laneId).execute();
    await db.insertInto('party_visibility').values({ lane_id: fixture.laneId, viewer_party_id: south, owner_party_id: north }).execute();
    // Drafts only, so that who sees what goes by the firms and not by a release to the lane.
    await db.updateTable('scopes').set({ auto_release_on_create: false }).where('id', '=', fixture.scopeId).execute();

    const actingFor = (who: Person, firm: string) => ({ userId: who.user.id, partyId: firm, groupId: null });
    const submitFor = async (who: Person, firm: string, op: Operation) => {
      const ack = await server.pipeline.submitOperation(op, actingFor(who, firm), undefined, { clientWrite: true });
      assert.ok(ack.ok, `${op.type}: ${JSON.stringify(!ack.ok && ack.rejection)}`);
    };
    const [markupId, issueId] = [randomUUID(), randomUUID()];
    const style = { stroke: '#d00000', fill: null, width: 2, opacity: 1 };
    await submitFor(ada, north, rawOp(fixture, 'markup.create', markupId, { scopeId: fixture.scopeId, type: 'rect', content: { style } }));
    await submitFor(ben, south, rawOp(fixture, 'issue.create', issueId, { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [markupId] }));
    await submitFor(ben, south, rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'actioned' }));
    // A later version stays the owner's, whoever makes it.
    await submitFor(bea, south, rawOp(fixture, 'issue.patch', issueId, { checked: true }, { checked: 0 }));

    const [row] = await storedIssues();
    assert.deepEqual(
      [row!.owner_user_id, row!.owner_party_id, row!.owner_group_id, row!.origin_lane_id],
      [ben.user.id, south, null, fixture.laneId],
    );
    const record = row!.record_json as { owner: unknown; raisedBy: unknown };
    assert.deepEqual([record.owner, record.raisedBy], [actingFor(ben, south), actingFor(ada, north)]);

    const audience = async (itemId: string) => {
      const rows = await db
        .selectFrom('item_access')
        .select(['version_rev', 'lane_id', 'kind', 'owner_party_id'])
        .where('item_id', '=', itemId)
        .orderBy('version_rev', 'asc')
        .execute();
      return rows.map((r) => [r.version_rev, r.lane_id, r.kind, r.owner_party_id]);
    };
    assert.deepEqual(await audience(markupId), [[1, fixture.laneId, 'internal', north]]);
    // Made, numbered and ticked: three versions.
    assert.deepEqual(await audience(issueId), [1, 2, 3].map((rev) => [rev, fixture.laneId, 'internal', south]));

    /** Whether this person sees the markup, and the issue, by row-level security alone. */
    const sees = async (who: Person) => {
      const client = await dbHandle.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [who.user.id]);
        await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
        const count = async (table: string, id: string) => (await client.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount;
        return [await count('markups', markupId), await count('issues', issueId)];
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    // The maker's firm sees the issue. The markup's author and their firm see only the markup.
    for (const who of [ben, bea]) assert.deepEqual(await sees(who), [1, 1], who.user.name);
    for (const who of [ada, abe]) assert.deepEqual(await sees(who), [1, 0], who.user.name);
  });

  it('gives one markup one issue when two people set its first status at once', async () => {
    const { ada, ben, fixture } = await team();
    const a = await openClient(ada, fixture);
    const b = await openClient(ben, fixture);
    const markup = rectangle(ada.user.name);
    a.doc.add(markup);
    await waitFor(() => !!b.doc.get(markup.id) && settled(a), 'both to have the markup');

    a.doc.update(markup.id, { status: 'actioned' });
    b.doc.update(markup.id, { status: 'answered' });
    await waitFor(() => settled(a) && settled(b), 'both to be answered');
    await waitFor(() => a.doc.sync.inbox.length + b.doc.sync.inbox.length === 1, 'one to be rejected');
    const loser = a.doc.sync.inbox.length ? a : b;
    const winning = loser === a ? 'answered' : 'actioned';
    await waitFor(() => loser.doc.get(markup.id)?.status === winning, 'the loser to show the other status');
    assert.deepEqual((await storedIssues()).map((i) => i.number), [1]);
  });

  it('applies offline work in order, and raises its issue once even if the answer is lost', async () => {
    const { ada, ben, fixture } = await team();
    const persistence = new MemorySyncPersistence();
    const b = await openClient(ben, fixture, { persistence });
    await b.doc.disconnect();
    // A markup drawn offline, raised, and then worked on, with a later edit to the markup between.
    const markup = rectangle(ben.user.name);
    b.doc.add(markup);
    b.doc.update(markup.id, { status: 'actioned' });
    b.doc.update(markup.id, { comment: 'Bolt grade 8.8 confirmed' });
    b.doc.update(markup.id, { status: 'answered' });
    b.doc.update(markup.id, { checked: true });
    b.doc.update(markup.id, { checked: undefined });
    assert.deepEqual([b.doc.get(markup.id)!.status, b.doc.get(markup.id)!.seq], ['answered', undefined]);
    await b.doc.whenPersisted();

    let failures = 1;
    hooks.onAfterCommitBeforeAck = (ctx) => {
      // The batch that raises the issue: the markup's own goes first.
      if (ctx.events.some((e) => e.opType === 'issue.create') && failures-- > 0) throw new Error('simulated crash between commit and answer');
    };
    // Opened again from what was saved on the device, as after a restart.
    const again = await openClient(ben, fixture, { persistence });
    await waitFor(() => settled(again) && again.doc.get(markup.id)?.seq === 1, 'Ben to see number 1');
    assert.ok(failures <= 0, 'the answer was lost once');
    assert.equal(again.doc.sync.inbox.length, 0);
    const looking = await openClient(ada, fixture);
    await waitFor(() => looking.doc.get(markup.id)?.seq === 1, 'Ada to see number 1');
    for (const client of [again, looking]) {
      const seen = client.doc.get(markup.id)!;
      assert.deepEqual([seen.status, seen.checked, seen.comment], ['answered', undefined, 'Bolt grade 8.8 confirmed']);
      assert.deepEqual(seen.statusHistory!.map((h) => h.state), ['Actioned', 'Answered']);
    }
    assert.deepEqual((await storedIssues()).map((i) => i.number), [1]);
    assert.deepEqual(await streamOps(fixture.documentId), ['markup.create', 'placement.create', 'markup.patch']);
    assert.deepEqual(await streamOps(fixture.projectId), [
      'issue.create',
      'status.transition',
      'issue.number',
      'status.transition',
      'issue.patch',
      'issue.patch',
    ]);
    // Each was received after what it was made on top of, across both streams.
    const inOrder = await dbHandle.db.selectFrom('events').select(['op_type', 'stream_id']).orderBy('received_at', 'asc').orderBy('seq', 'asc').execute();
    assert.equal(inOrder[0]!.stream_id, fixture.documentId);
  });

  it('says what each role may do when a revision opens and when the role changes', async () => {
    const { ada, ben, fixture } = await team();
    const open = async (who: Person) => {
      const res = await api(who, `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/open`);
      assert.equal(res.status, 200);
      return (await res.json()) as { statuses: { id: string; category: string }[]; rules: unknown };
    };
    const asAdmin = await open(ada);
    const defaultClosers = [
      { kind: 'role', role: 'project_admin' },
      { kind: 'role', role: 'reviewer' },
    ];
    assert.deepEqual(asAdmin.statuses.map((s) => [s.id, s.category]), DEFAULT_STATUSES.map((s) => [s.id, s.category]));
    assert.deepEqual(asAdmin.rules, { changeStatus: true, tick: true, close: 'any', editAny: true, closers: defaultClosers });
    assert.deepEqual((await open(ben)).rules, { changeStatus: true, tick: true, close: 'any', editAny: true, closers: defaultClosers });

    const b = await openClient(ben, fixture);
    const heard: unknown[] = [];
    b.transport.onAccess((role, rules) => heard.push([role, rules]));
    const res = await api(ada, `/api/projects/${fixture.projectId}/members/${ben.user.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'viewer' }),
    });
    assert.equal(res.status, 200);
    await waitFor(() => heard.length === 1, 'the new role');
    assert.deepEqual(heard[0], ['viewer', { changeStatus: false, tick: false, close: 'none', editAny: false, closers: defaultClosers }]);
  });

  describe('responses and history', () => {
    /** A markup raised as an issue by Ada, with its issue's id. */
    async function raised(a: Client, who: Person) {
      const markup = rectangle(who.user.name);
      a.doc.add(markup);
      a.doc.update(markup.id, { status: 'open' });
      await waitFor(() => settled(a) && a.doc.get(markup.id)?.seq !== undefined, 'the issue');
      return { markup, issueId: a.doc.issueFor(markup.id)!.id };
    }
    const reply = (author: string, text: string, parentId?: string) => ({
      id: randomUUID(),
      author,
      text,
      createdAt: Date.now(),
      ...(parentId ? { parentId } : {}),
    });
    const respond = (fixture: DocumentFixture, issueId: string, body: string, extra: Record<string, unknown> = {}) =>
      rawOp(fixture, 'response.create', randomUUID(), { parent: { kind: 'issue', id: issueId }, kind: 'reply', body, ...extra });
    const storedResponses = () => dbHandle.db.selectFrom('responses').selectAll().orderBy('created_at', 'asc').execute();
    /** What a query with no conditions of its own returns, read as that person. */
    const countsFor = async (userId: string, projectId: string) => {
      const client = await dbHandle.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
        await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
        const count = async (sqlText: string) => (await client.query(sqlText, [projectId])).rowCount;
        return [
          await count(`SELECT 1 FROM responses WHERE project_id = $1`),
          await count(`SELECT 1 FROM events WHERE stream_id = $1 AND op_type LIKE 'response.%'`),
        ];
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    interface HistoryBody {
      entries?: { id: string; at: number; type: string; actor: { name: string | null }; markupId: string | null; issueId: string | null; detail: Record<string, unknown> }[];
      next?: string | null;
    }
    const history = async (who: Person, fixture: DocumentFixture, query = '') => {
      const res = await api(who, `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history${query}`);
      return { status: res.status, body: (await res.json()) as HistoryBody };
    };

    it('saves a reply as a response to the markup issue, and shows it to everyone who may see the issue', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const markup = rectangle(ada.user.name);
      a.doc.add(markup);
      const first = reply(ada.user.name, 'Which bolt?');
      a.doc.addReply(markup.id, first);
      await waitFor(() => settled(a) && a.doc.get(markup.id)?.seq === 1, 'the reply to be saved');
      await waitFor(() => b.doc.get(markup.id)?.replies?.length === 1, 'Ben to see the reply');

      const [issue] = await storedIssues();
      const [row] = await storedResponses();
      assert.deepEqual(
        [row!.id, row!.issue_id, row!.markup_id, row!.parent_response_id, row!.kind, row!.owner_user_id, row!.origin_lane_id, row!.project_id],
        [first.id, issue!.id, null, null, 'reply', ada.user.id, fixture.laneId, fixture.projectId],
      );
      assert.equal((row!.record_json as { body: string }).body, 'Which bolt?');
      // The first reply raised the issue, in one write with it, on the project's stream.
      assert.deepEqual(
        (await streamOps(fixture.projectId)).filter((op) => op !== 'issue.number'),
        ['issue.create', 'response.create'],
      );
      assert.deepEqual(await streamOps(fixture.documentId), ['markup.create', 'placement.create']);

      // Ben answers it, then edits his answer.
      const second = reply(ben.user.name, 'M20 grade 8.8', first.id);
      b.doc.addReply(markup.id, second);
      await waitFor(() => settled(b) && a.doc.get(markup.id)?.replies?.length === 2, 'Ada to see the answer');
      b.doc.editReply(markup.id, second.id, 'M20 grade 10.9');
      await waitFor(() => settled(b) && a.doc.get(markup.id)?.replies?.[1]?.text === 'M20 grade 10.9', 'Ada to see the edit');
      assert.deepEqual(
        a.doc.get(markup.id)!.replies!.map((r) => [r.id, r.author, r.parentId ?? null]),
        [
          [first.id, ada.user.id, null],
          [second.id, ben.user.id, first.id],
        ],
      );
      assert.equal(a.doc.sync.inbox.length + b.doc.sync.inbox.length, 0);

      // Each version has audience rows, as an issue's does.
      const versions = await dbHandle.db
        .selectFrom('item_versions')
        .select(['item_id', 'version_rev'])
        .where('item_kind', '=', 'response')
        .execute();
      assert.equal(versions.length, 3);
      const access = await dbHandle.db.selectFrom('item_access').select('lane_id').where('item_kind', '=', 'response').execute();
      assert.ok(access.length >= 3 && access.every((r) => r.lane_id === fixture.laneId));

      // A reply deleted by someone allowed to goes for everyone; the replies under it stay, at the top.
      a.doc.deleteReply(markup.id, first.id);
      await waitFor(() => settled(a) && b.doc.get(markup.id)?.replies?.length === 1, 'the reply to be gone');
      assert.deepEqual((await storedResponses()).map((r) => r.deleted), [true, false]);
      assert.equal(b.doc.get(markup.id)!.replies![0]!.parentId, undefined);
    });

    it('lets a reviewer delete their own reply that someone else has answered', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const { markup } = await raised(a, ada);
      await waitFor(() => !!b.doc.issueFor(markup.id), 'Ben to see the issue');
      const mine = reply(ben.user.name, 'Which bolt?');
      b.doc.addReply(markup.id, mine);
      await waitFor(() => settled(b) && a.doc.get(markup.id)?.replies?.length === 1, 'Ada to see the reply');
      const answer = reply(ada.user.name, 'M20', mine.id);
      a.doc.addReply(markup.id, answer);
      await waitFor(() => settled(a) && b.doc.get(markup.id)?.replies?.length === 2, 'Ben to see the answer');

      // This client has no edit rule of its own, so the server is what keeps the answer.
      b.doc.deleteReply(markup.id, mine.id);
      await waitFor(() => settled(b) && a.doc.get(markup.id)?.replies?.length === 1, 'Ada to see it gone');
      assert.equal(b.doc.sync.inbox.length, 0);
      assert.deepEqual((await storedResponses()).map((r) => [r.id, r.deleted]), [[mine.id, true], [answer.id, false]]);
      // Ada's answer is now a reply to the markup, for both of them.
      assert.deepEqual(b.doc.get(markup.id)!.replies!.map((r) => [r.id, r.parentId ?? null]), [[answer.id, null]]);
    });

    it('refuses an answer to a reply that was deleted meanwhile', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const { issueId } = await raised(a, ada);
      const first = respond(fixture, issueId, 'Which bolt?');
      assert.ok((await submit(ada, first)).ok);
      assert.ok((await submit(ada, rawOp(fixture, 'response.delete', first.entityId, {}))).ok);
      assert.equal((await refusal(ben, respond(fixture, issueId, 'M20', { inReplyTo: first.entityId })))!.code, 'deleted');
    });

    it('adds a reply again to the issue someone else raised first', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const markup = rectangle(ada.user.name);
      a.doc.add(markup);
      await waitFor(() => settled(a) && !!b.doc.get(markup.id), 'Ben to see the markup');
      // Ben replies without an issue to answer, and Ada raises it before his reply arrives.
      await b.doc.disconnect();
      const note = reply(ben.user.name, 'Seen, will fix');
      b.doc.addReply(markup.id, note);
      a.doc.update(markup.id, { status: 'open' });
      await waitFor(() => settled(a) && !!a.doc.issueFor(markup.id), 'Ada’s issue');
      await b.doc.connect();
      await waitFor(() => settled(b) && b.doc.sync.inbox.length === 1, 'the reply to be refused');
      assert.equal(b.doc.sync.inbox[0]!.reason.code, 'conflict');
      assert.equal((await storedResponses()).length, 0);

      assert.equal(b.doc.sync.retryInboxAsNew(b.doc.sync.inbox[0]!.id), true);
      await waitFor(() => settled(b) && b.doc.sync.inbox.length === 0 && a.doc.get(markup.id)?.replies?.length === 1, 'the reply to be saved');
      const [issue, ...rest] = await storedIssues();
      assert.equal(rest.length, 0);
      assert.deepEqual((await storedResponses()).map((r) => [r.id, r.issue_id, r.owner_user_id]), [[note.id, issue!.id, ben.user.id]]);
    });

    it('keeps a refused reply in the inbox when its markup is gone', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const markup = rectangle(ada.user.name);
      a.doc.add(markup);
      await waitFor(() => settled(a) && !!b.doc.get(markup.id), 'Ben to see the markup');
      await b.doc.disconnect();
      b.doc.addReply(markup.id, reply(ben.user.name, 'Seen, will fix'));
      a.doc.update(markup.id, { status: 'open' });
      await waitFor(() => settled(a) && !!a.doc.issueFor(markup.id), 'Ada’s issue');
      a.doc.remove([markup.id]);
      await waitFor(() => settled(a), 'the markup to be deleted');
      await b.doc.connect();
      await waitFor(() => settled(b) && b.doc.sync.inbox.length === 1, 'the reply to be refused');

      assert.equal(b.doc.sync.retryInboxAsNew(b.doc.sync.inbox[0]!.id), false);
      assert.equal(b.doc.sync.inbox.length, 1);
      assert.equal((await storedResponses()).length, 0);
    });

    it('keeps an entry that raised an issue and changed its status when it is refused', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const markup = rectangle(ada.user.name);
      a.doc.add(markup);
      await waitFor(() => settled(a) && !!b.doc.get(markup.id), 'Ben to see the markup');
      await b.doc.disconnect();
      // One change by Ben: his reply raises the issue and the status is set on it.
      b.doc.update(markup.id, { status: 'actioned', replies: [reply(ben.user.name, 'Done on site')] });
      a.doc.update(markup.id, { status: 'open' });
      await waitFor(() => settled(a) && !!a.doc.issueFor(markup.id), 'Ada’s issue');
      await b.doc.connect();
      await waitFor(() => settled(b) && b.doc.sync.inbox.length > 0, 'the change to be refused');
      const entry = b.doc.sync.inbox[0]!;
      const types = entry.ops.map((op) => op.type);
      assert.ok(types.includes('issue.create') && types.includes('status.transition') && types.includes('response.create'), types.join());

      assert.equal(b.doc.sync.retryInboxAsNew(entry.id), false);
      assert.ok(b.doc.sync.inbox.some((e) => e.id === entry.id));
      assert.equal((await storedResponses()).length, 0);
    });

    it('lets a reviewer change only their own replies, and an admin anyone', async () => {
      const { ada, ben, fixture } = await team();
      await lockDown(fixture.scopeId);
      const a = await openClient(ada, fixture);
      const { issueId } = await raised(a, ada);
      const byAda = respond(fixture, issueId, 'Ada answer');
      assert.ok((await submit(ada, byAda)).ok);
      const byBen = respond(fixture, issueId, 'Ben answer');
      assert.ok((await submit(ben, byBen)).ok);

      const edit = (id: string, body: string) => rawOp(fixture, 'response.patch', id, { body }, { body: 0 });
      assert.equal((await refusal(ben, edit(byAda.entityId, 'Rewritten')))!.code, 'forbidden');
      assert.equal((await refusal(ben, rawOp(fixture, 'response.delete', byAda.entityId, {})))!.code, 'forbidden');
      assert.ok((await submit(ada, edit(byBen.entityId, 'Corrected by Ada'))).ok);
      assert.equal((await refusal(ben, edit(byBen.entityId, 'Stale wording')))!.code, 'conflict');
      assert.ok((await submit(ben, rawOp(fixture, 'response.delete', byBen.entityId, {}))).ok);
      assert.equal((await refusal(ben, edit(byBen.entityId, 'After deleting')))!.code, 'deleted');
      assert.ok((await submit(ben, rawOp(fixture, 'response.restore', byBen.entityId, {}))).ok);
    });

    it('keeps a responder from closing the issue when the closing list says so, even after deleting the response', async () => {
      const { ada, fixture } = await team();
      const { db } = dbHandle;
      const abe = await person('Abe Admin');
      await addMember(db, fixture, abe.user.id, 'project_admin');
      await db
        .updateTable('scopes')
        .set({ closing_json: JSON.stringify({ allowedClosers: [{ kind: 'role', role: 'project_admin' }], closerNotResponder: true }) })
        .where('id', '=', fixture.scopeId)
        .execute();
      const a = await openClient(ada, fixture);
      const { issueId } = await raised(a, ada);
      const close = () => rawOp(fixture, 'status.transition', randomUUID(), { issueId, from: 'open', to: 'closed', revisionSeenId: fixture.revisionId });

      // Before anyone responds, either admin may close.
      const answer = respond(fixture, issueId, 'Checked on site');
      assert.ok((await submit(ada, answer)).ok);
      assert.equal((await refusal(ada, close()))!.code, 'forbidden');
      // Taking the response back does not make the responder a closer.
      assert.ok((await submit(ada, rawOp(fixture, 'response.delete', answer.entityId, {}))).ok);
      assert.equal((await refusal(ada, close()))!.code, 'forbidden');
      assert.ok((await submit(abe, close())).ok);
    });

    it('checks what a modified client could send about responses', async () => {
      const { ada, fixture } = await team();
      const vic = await person('Vic Viewer');
      await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
      const outsider = await person('Olive Outsider');
      const elsewhere = await createDocumentFixture(dbHandle.db, outsider.user);
      const a = await openClient(ada, fixture);
      const o = await openClient(outsider, elsewhere);
      const { markup, issueId } = await raised(a, ada);
      const other = await raised(o, outsider);

      // Not for a viewer, a stranger, or an issue that is not in the project the stream belongs to.
      assert.equal((await refusal(vic, respond(fixture, issueId, 'Hello')))!.code, 'forbidden');
      assert.equal((await refusal(outsider, respond(fixture, issueId, 'Hello')))!.code, 'forbidden');
      assert.equal((await refusal(ada, respond(fixture, other.issueId, 'Hello')))!.code, 'not_found');
      assert.equal((await refusal(ada, respond(fixture, randomUUID(), 'Hello')))!.code, 'not_found');
      // A response answers an issue, not a markup, and belongs to the project's stream.
      const toMarkup = rawOp(fixture, 'response.create', randomUUID(), { parent: { kind: 'markup', id: markup.id }, kind: 'reply', body: 'Hello' });
      assert.equal((await refusal(ada, toMarkup))!.code, 'invalid');
      const misplaced = { ...respond(fixture, issueId, 'Hello'), streamId: fixture.documentId } as Operation;
      assert.equal((await refusal(ada, misplaced))!.code, 'unsupported_operation');
      // Only to a reply on the same issue, and to one that exists.
      const second = await raised(a, ada);
      const onSecond = respond(fixture, second.issueId, 'Elsewhere');
      assert.ok((await submit(ada, onSecond)).ok);
      assert.equal((await refusal(ada, respond(fixture, issueId, 'Wrong thread', { inReplyTo: onSecond.entityId })))!.code, 'invalid');
      assert.equal((await refusal(ada, respond(fixture, issueId, 'Nothing there', { inReplyTo: randomUUID() })))!.code, 'not_found');
      // A response id another project uses is not usable, and does not say why.
      const theirs = reply(outsider.user.name, 'Their reply');
      o.doc.addReply(other.markup.id, theirs);
      await waitFor(() => settled(o), 'the stranger reply');
      const reused = rawOp(fixture, 'response.create', theirs.id, { parent: { kind: 'issue', id: issueId }, kind: 'reply', body: 'Mine' });
      assert.deepEqual(await refusal(ada, reused), { code: 'invalid', message: 'The server could not accept this operation' });
      // Nor can someone read or change it from this project.
      assert.equal((await refusal(ada, rawOp(fixture, 'response.patch', theirs.id, { body: 'Mine now' }, { body: 0 })))!.code, 'not_found');
      assert.equal((await refusal(ada, rawOp(fixture, 'response.delete', theirs.id, {})))!.code, 'not_found');
      assert.equal((await storedResponses()).length, 2);
    });

    it('shows a response only to those whose lane can see it', async () => {
      const { ada, ben, fixture } = await team();
      const { db } = dbHandle;
      const outsider = await person('Olive Outsider');
      await createDocumentFixture(db, outsider.user);
      const cy = await person('Cy Checker');
      await addMember(db, fixture, cy.user.id, 'reviewer');
      // A second lane, with only Cy in it, takes the response away from the first.
      const walled = randomUUID();
      await db
        .insertInto('lanes')
        .values({ id: walled, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Checkers', position: 1, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
        .execute();
      await db.insertInto('lane_members').values({ lane_id: walled, subject_kind: 'user', subject_id: cy.user.id }).execute();
      await db.deleteFrom('lane_members').where('lane_id', '=', fixture.laneId).where('subject_id', '=', cy.user.id).execute();

      const a = await openClient(ada, fixture);
      const { markup, issueId } = await raised(a, ada);
      a.doc.addReply(markup.id, reply(ada.user.name, 'Internal note'));
      await waitFor(() => settled(a) && a.doc.get(markup.id)?.replies?.length === 1, 'the reply');
      await db.updateTable('item_access').set({ lane_id: walled }).where('item_kind', '=', 'response').execute();
      await db
        .insertInto('item_access')
        .values([
          { item_kind: 'issue', item_id: issueId, version_rev: 1, lane_id: walled, kind: 'released', owner_party_id: null },
          { item_kind: 'markup', item_id: markup.id, version_rev: 1, lane_id: walled, kind: 'released', owner_party_id: null },
        ])
        .onConflict((oc) => oc.doNothing())
        .execute();

      // Nobody in the first lane has it, the stranger has nothing at all, and Cy's lane has it.
      assert.deepEqual(await countsFor(ada.user.id, fixture.projectId), [0, 0]);
      assert.deepEqual(await countsFor(ben.user.id, fixture.projectId), [0, 0]);
      assert.deepEqual(await countsFor(outsider.user.id, fixture.projectId), [0, 0]);
      assert.deepEqual(await countsFor(cy.user.id, fixture.projectId), [1, 1]);

      const snapshotOf = async (who: Person) => {
        const read = await readFeed(db, who.user.id, fixture.documentId, null);
        return read.kind === 'snapshot' ? Object.keys(read.state.responses).length : read.kind;
      };
      assert.equal(await snapshotOf(ada), 0);
      assert.equal(await snapshotOf(outsider), 'denied');
      assert.equal((await history(ada, fixture)).body.entries!.some((e) => e.type.startsWith('response.')), false);
      assert.equal((await history(outsider, fixture)).status, 404);
    });

    it('lists the history of a document for those who may see it', async () => {
      const { ada, ben, fixture } = await team();
      const vic = await person('Vic Viewer');
      await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
      const outsider = await person('Olive Outsider');
      await createDocumentFixture(dbHandle.db, outsider.user);
      const a = await openClient(ada, fixture);
      const b = await openClient(ben, fixture);
      const { markup, issueId } = await raised(a, ada);
      await waitFor(() => !!b.doc.issueFor(markup.id), 'Ben to see the issue');
      const note = reply(ben.user.name, 'See the bracket detail');
      b.doc.addReply(markup.id, note);
      await waitFor(() => settled(b), 'the reply of Ben');
      const quiet = rectangle(ada.user.name);
      a.doc.add(quiet);
      await waitFor(() => settled(a), 'the second markup');
      a.doc.update(markup.id, { status: 'actioned' });
      await waitFor(() => settled(a), 'the status');
      b.doc.editReply(markup.id, note.id, 'See the bracket detail on S-201');
      await waitFor(() => settled(b), 'the edit');

      const all = await history(vic, fixture);
      assert.equal(all.status, 200);
      const types = all.body.entries!.map((e) => e.type);
      // Newest first.
      assert.equal(types[0], 'response.patch');
      for (const type of ['markup.create', 'placement.create', 'issue.create', 'issue.number', 'status.transition', 'response.create', 'response.patch']) {
        assert.ok(types.includes(type), type);
      }
      const made = all.body.entries!.find((e) => e.type === 'response.create')!;
      assert.deepEqual([made.actor.name, made.issueId, made.detail.body], [ben.user.name, issueId, 'See the bracket detail']);
      assert.equal(all.body.entries!.find((e) => e.type === 'response.patch')!.issueId, issueId);
      assert.equal(all.body.next, null);
      // No stream positions leave the server.
      assert.ok(all.body.entries!.every((e) => !('seq' in e)));

      // One markup's history leaves out the other's, and what is about its issue is kept.
      const one = await history(ada, fixture, `?markupId=${encodeURIComponent(markup.id)}`);
      assert.ok(one.body.entries!.every((e) => e.markupId === null || e.markupId === markup.id));
      assert.ok(one.body.entries!.some((e) => e.type === 'response.create'));
      const other = await history(ada, fixture, `?markupId=${encodeURIComponent(quiet.id)}`);
      assert.deepEqual(other.body.entries!.map((e) => e.type).sort(), ['markup.create', 'placement.create']);

      // Not for a stranger, someone signed out, another project's document, or a markup id that is too long.
      assert.equal((await history(outsider, fixture)).status, 404);
      const anonymous = await fetch(`${baseUrl}/api/projects/${fixture.projectId}/documents/${fixture.documentId}/history`);
      assert.equal(anonymous.status, 401);
      const mismatched = await api(ada, `/api/projects/${randomUUID()}/documents/${fixture.documentId}/history`);
      assert.equal(mismatched.status, 404);
      assert.equal((await history(ada, fixture, `?markupId=${'x'.repeat(201)}`)).status, 400);

      // A markup of another document is not found in this one, as one that does not exist is not.
      const elsewhere = await createDocumentFixture(dbHandle.db, outsider.user);
      const o = await openClient(outsider, elsewhere);
      const foreign = rectangle(outsider.user.name);
      o.doc.add(foreign);
      o.doc.update(foreign.id, { status: 'open' });
      await waitFor(() => settled(o) && !!o.doc.issueFor(foreign.id), 'the other document’s issue');
      assert.equal((await history(ada, fixture, `?markupId=${encodeURIComponent(foreign.id)}`)).status, 404);
      assert.equal((await history(ada, fixture, `?markupId=${randomUUID()}`)).status, 404);

      // A markup in a lane the reader is not in is not found either, as one that does not exist is not.
      assert.equal((await history(ben, fixture, `?markupId=${encodeURIComponent(quiet.id)}`)).status, 200);
      const walled = randomUUID();
      await dbHandle.db
        .insertInto('lanes')
        .values({ id: walled, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Checkers', position: 1, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
        .execute();
      const hiddenIds = [quiet.id, ...(await dbHandle.db.selectFrom('placements').select('id').where('markup_id', '=', quiet.id).execute()).map((r) => r.id)];
      await dbHandle.db.updateTable('item_access').set({ lane_id: walled }).where('item_id', 'in', hiddenIds).execute();
      assert.equal((await history(ben, fixture, `?markupId=${encodeURIComponent(quiet.id)}`)).status, 404);
      assert.equal((await history(ben, fixture, `?markupId=${randomUUID()}`)).status, 404);
    });

    it('leaves out what a deleted reply said, for everyone, and brings it back with the reply', async () => {
      const { ada, ben, fixture } = await team();
      const vic = await person('Vic Viewer');
      await addMember(dbHandle.db, fixture, vic.user.id, 'viewer');
      const a = await openClient(ada, fixture);
      const { issueId } = await raised(a, ada);
      const edit = (id: string, body: string, seen: number) => rawOp(fixture, 'response.patch', id, { body }, { body: seen });
      const byBen = respond(fixture, issueId, 'Ben first wording');
      assert.ok((await submit(ben, byBen)).ok);
      assert.ok((await submit(ben, edit(byBen.entityId, 'Ben second wording', 0))).ok);
      const byAda = respond(fixture, issueId, 'Ada first wording', { inReplyTo: byBen.entityId });
      assert.ok((await submit(ada, byAda)).ok);
      assert.ok((await submit(ada, edit(byAda.entityId, 'Ada second wording', 0))).ok);

      for (const who of [ada, ben, vic]) {
        const text = JSON.stringify((await history(who, fixture)).body);
        for (const said of ['Ben first wording', 'Ben second wording', 'Ada first wording', 'Ada second wording']) assert.ok(text.includes(said), said);
      }

      assert.ok((await submit(ben, rawOp(fixture, 'response.delete', byBen.entityId, {}))).ok);
      for (const who of [ada, ben, vic]) {
        const read = await history(who, fixture);
        const text = JSON.stringify(read.body);
        // The words are not in what the server sent, whoever asks, and not only hidden by the page.
        assert.ok(!text.includes('Ben first wording') && !text.includes('Ben second wording'), who.user.name);
        const bens = read.body.entries!.filter((e) => e.actor.name === ben.user.name && e.type.startsWith('response.'));
        assert.deepEqual(bens.map((e) => e.type).sort(), ['response.create', 'response.delete', 'response.patch']);
        for (const entry of bens.filter((e) => e.type !== 'response.delete')) assert.equal(entry.detail.deleted, true);
        assert.ok(bens.every((e) => !('body' in e.detail)));
        // What is not deleted keeps every wording it had.
        assert.ok(text.includes('Ada first wording') && text.includes('Ada second wording'));
      }
      // The same through one markup's own history.
      const markupId = (await history(ada, fixture)).body.entries!.find((e) => e.type === 'markup.create')!.markupId!;
      assert.ok(!JSON.stringify((await history(ada, fixture, `?markupId=${encodeURIComponent(markupId)}`)).body).includes('Ben second wording'));

      // Restored, the reply is visible again, and so is what it said.
      assert.ok((await submit(ben, rawOp(fixture, 'response.restore', byBen.entityId, {}))).ok);
      const restored = await history(vic, fixture);
      const text = JSON.stringify(restored.body);
      assert.ok(text.includes('Ben first wording') && text.includes('Ben second wording'));
      assert.ok(restored.body.entries!.every((e) => e.detail.deleted !== true));
    });

    it('pages the history with a cursor that is the person\u2019s for this document and markup only', async () => {
      const { ada, ben, fixture } = await team();
      const a = await openClient(ada, fixture);
      const { markup, issueId } = await raised(a, ada);
      const style = { stroke: '#d00000', fill: null, width: 2, opacity: 1 };
      const addResponses = async (count: number) => {
        for (let i = 0; i < count; i++) assert.ok((await submit(ada, respond(fixture, issueId, `Note ${i}`))).ok);
      };
      const addMarkups = async (count: number) => {
        for (let i = 0; i < count; i++) {
          const op = rawOp(fixture, 'markup.create', randomUUID(), { scopeId: fixture.scopeId, type: 'rect', content: { style } });
          assert.ok((await submit(ada, op)).ok);
        }
      };
      const more = (cursor: string | null | undefined) => (cursor ? `?before=${encodeURIComponent(cursor)}` : '');

      // Exactly one page: nothing older.
      const start = (await history(ada, fixture)).body.entries!.length;
      await addResponses(HISTORY_PAGE - start);
      const exact = await history(ada, fixture);
      assert.deepEqual([exact.status, exact.body.entries!.length, exact.body.next], [200, HISTORY_PAGE, null]);

      // One more, and the oldest is on a second page.
      await addResponses(1);
      const first = await history(ada, fixture);
      assert.equal(first.body.entries!.length, HISTORY_PAGE);
      assert.equal(typeof first.body.next, 'string');
      const second = await history(ada, fixture, more(first.body.next));
      assert.deepEqual([second.status, second.body.entries!.length, second.body.next], [200, 1, null]);
      assert.equal(second.body.entries![0]!.type, 'markup.create');

      // Both streams, several pages: every change once, newest first, and cursors that look alike.
      await addMarkups(150);
      await addResponses(60);
      const seen: string[] = [];
      const lengths = new Set<number>();
      let at = Number.POSITIVE_INFINITY;
      let cursor: string | null = null;
      do {
        const page = await history(ada, fixture, more(cursor));
        assert.equal(page.status, 200);
        for (const entry of page.body.entries!) {
          assert.ok(!('seq' in entry));
          assert.ok(entry.at <= at);
          at = entry.at;
          seen.push(entry.id);
        }
        cursor = page.body.next ?? null;
        if (cursor !== null) lengths.add(cursor.length);
      } while (cursor !== null);
      assert.equal(seen.length, HISTORY_PAGE + 1 + 150 + 60);
      assert.equal(new Set(seen).size, seen.length);
      assert.equal(lengths.size, 1);

      // A cursor opens only for the person, document and markup it was made for; anything else is not found.
      const token = first.body.next!;
      const query = more(token);
      assert.equal((await history(ada, fixture, query)).status, 200);
      const flipped = `${token.slice(0, -3)}${token.endsWith('AAA') ? 'BBB' : 'AAA'}`;
      for (const bad of [flipped, 'x', token.slice(1), `${token}00`]) {
        assert.equal((await history(ada, fixture, more(bad))).status, 404, bad);
      }
      assert.equal((await history(ben, fixture, query)).status, 404);
      assert.equal((await history(ada, fixture, `${query}&markupId=${encodeURIComponent(markup.id)}`)).status, 404);
      const elsewhere = await createDocumentFixture(dbHandle.db, ada.user);
      assert.equal((await history(ada, elsewhere, query)).status, 404);
      const outsider = await person('Olive Outsider');
      await createDocumentFixture(dbHandle.db, outsider.user);
      assert.equal((await history(outsider, fixture, query)).status, 404);
    });
  });

  it('seals other text for a scope too, which opens for that scope only', () => {
    const sealer = new CursorSealer();
    const sealed = sealer.sealText(['a', 'b'], 'hello');
    assert.equal(sealer.openText(sealed, ['a', 'b']), 'hello');
    assert.equal(sealer.openText(sealed, ['a', 'c']), null);
    assert.equal(sealer.openText(`${sealed.slice(0, -2)}AA`, ['a', 'b']), null);
  });

  it('seals a cursor for one user and document, the same length wherever it points', () => {
    const sealer = new CursorSealer();
    const at = { document: 42, project: 7, sight: '0123456789abcdef'.repeat(2) };
    const cursor = sealer.seal('doc-1', 'user-1', at);
    assert.deepEqual(sealer.open(cursor, 'doc-1', 'user-1'), at);
    assert.equal(sealer.open(cursor, 'doc-2', 'user-1'), null);
    assert.equal(sealer.open(cursor, 'doc-1', 'user-2'), null);
    assert.equal(new CursorSealer().open(cursor, 'doc-1', 'user-1'), null);
    assert.notEqual(sealer.seal('doc-1', 'user-1', at), cursor);
    const far = { document: 1_000_000, project: 9_999_999, sight: 'f'.repeat(32) };
    assert.equal(sealer.seal('doc-1', 'user-1', far).length, cursor.length);
  });
});
