import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import pg from 'pg';
import {
  askForPlacement,
  httpPlacementProvider,
  MAX_ANSWER_BYTES,
  readPlacementAnswer,
  type PlacementProvider,
  type PlacementRequest,
  type PlacementShape,
} from './aiPlacement.ts';
import { boxOnPage, isAcceptableImage, MAX_IMAGE_BYTES } from './aiPlacementRoute.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import type { CarryList } from './carry.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { addMember, createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

/** The start of a PNG: its signature and a header saying how big it is. */
function pngHeader(width: number, height: number, bytes = 33): string {
  const png = Buffer.alloc(bytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(png);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png.toString('base64');
}

const PAGE = { width: 400, height: 300 };
const SOURCE = { points: [[10, 10], [60, 40]] as [number, number][] };
const good = { kind: 'suggested' as const, geometry: { points: [[100, 100], [150, 130]] as [number, number][] }, confidence: 0.8 };
const REQUEST: PlacementRequest = {
  markup: { type: 'cloud', text: 'Landing width', geometry: SOURCE },
  oldPage: { ...PAGE, region: { x: 0, y: 0, width: 200, height: 150 }, image: { mediaType: 'image/png', data: pngHeader(200, 150) } },
  newPage: { ...PAGE, image: { mediaType: 'image/png', data: pngHeader(400, 300) } },
};

// ---- Settings ---------------------------------------------------------------------------------

describe('turning AI placement on', () => {
  const load = (env: Record<string, string>) => loadConfig({ DATABASE_URL: 'postgres://localhost/redcolumn', ...env }).aiPlacement;
  const url = 'https://placement.northbridge.example/suggest';

  it('is off unless the operator names a provider', () => {
    assert.equal(load({}), null);
    assert.equal(load({ AI_PLACEMENT_PROVIDER: 'none', AI_PLACEMENT_URL: url }), null);
    // An address alone turns nothing on.
    assert.equal(load({ AI_PLACEMENT_URL: url, AI_PLACEMENT_TOKEN: 'secret' }), null);
  });

  it('takes the address, token and limits from the environment', () => {
    assert.deepEqual(load({ AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: url }), { url, token: null, timeoutMs: 60_000, rateLimitMax: 30 });
    assert.deepEqual(
      load({ AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: 'http://127.0.0.1:9000/', AI_PLACEMENT_TOKEN: 'secret', AI_PLACEMENT_TIMEOUT_MS: '5000', AI_PLACEMENT_RATE_LIMIT_MAX: '2' }),
      { url: 'http://127.0.0.1:9000/', token: 'secret', timeoutMs: 5000, rateLimitMax: 2 },
    );
  });

  it('refuses a token that cannot go in a header, without repeating it', () => {
    for (const token of ['fictional token', 'fictional\ntoken', 'fictional\ttoken', 'fictional-tok\u00e9n', 'fictional\u007ftoken']) {
      assert.throws(
        () => load({ AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: url, AI_PLACEMENT_TOKEN: token }),
        (err: unknown) => {
          assert.ok(err instanceof ConfigError);
          assert.match(err.message, /AI_PLACEMENT_TOKEN/);
          assert.equal(err.message.includes('fictional'), false);
          return true;
        },
        JSON.stringify(token),
      );
    }
    // A line break left at the end by an editor is trimmed, as before.
    assert.equal(load({ AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: url, AI_PLACEMENT_TOKEN: '!fictional~token+/=\n' })!.token, '!fictional~token+/=');
  });

  it('refuses a provider it does not know, and an address that would send drawings in the clear', () => {
    for (const env of [
      { AI_PLACEMENT_PROVIDER: 'acme' },
      { AI_PLACEMENT_PROVIDER: 'http' },
      { AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: 'http://placement.northbridge.example/' },
      { AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: 'https://user:pass@placement.northbridge.example/' },
    ] as Record<string, string>[]) {
      assert.throws(() => load(env), ConfigError, JSON.stringify(env));
    }
  });
});

// ---- What a provider says ---------------------------------------------------------------------

describe('reading an AI placement answer', () => {
  const read = (answer: unknown, source: PlacementShape = SOURCE) => readPlacementAnswer(answer, source, PAGE);
  const invalid = { kind: 'none', reason: 'invalid-answer' };

  it('keeps a position of the same shape on the page, and nothing else the provider added', () => {
    assert.deepEqual(read({ ...good, note: 'ignored', geometry: { ...good.geometry, connect: { to: 'x' } } }), good);
    // The page's own edges are on the page.
    assert.equal(read({ ...good, geometry: { points: [[0, 0], [400, 300]] } }).kind, 'suggested');
  });

  it('refuses a position off the page, one that is not numbers, and one of another shape', () => {
    const withPoints = (points: unknown) => read({ ...good, geometry: { points } });
    assert.deepEqual(withPoints([[100, 100], [401, 130]]), invalid);
    assert.deepEqual(withPoints([[-1, 100], [150, 130]]), invalid);
    assert.deepEqual(withPoints([[100, 100], [150, 301]]), invalid);
    assert.deepEqual(withPoints([[Number.NaN, 100], [150, 130]]), invalid);
    assert.deepEqual(withPoints([[Infinity, 100], [150, 130]]), invalid);
    assert.deepEqual(withPoints([['100', 100], [150, 130]]), invalid);
    assert.deepEqual(withPoints([[100, 100]]), invalid);
    assert.deepEqual(withPoints([[100, 100], [150, 130], [1, 1]]), invalid);
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, holes: [[[1, 1]]] } }), invalid);
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, rotation: Number.NaN } }, { ...SOURCE, rotation: 0 }), invalid);
    assert.deepEqual(read(null), invalid);
    assert.deepEqual(read({ kind: 'confirmed' }), invalid);
  });

  it('keeps holes only when each ring matches', () => {
    const source = { ...SOURCE, holes: [[[20, 20], [30, 20], [30, 30]] as [number, number][]] };
    const holes = [[[110, 110], [120, 110], [120, 120]]];
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, holes } }, source), { ...good, geometry: { ...good.geometry, holes } });
    assert.deepEqual(read(good, source), invalid);
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, holes: [[[110, 110]]] } }, source), invalid);
  });

  it('takes a rotation only for a shape that has one', () => {
    const turned = { ...good, geometry: { ...good.geometry, rotation: 90 } };
    assert.deepEqual(read(turned), invalid);
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, rotation: 0 } }), invalid);
    assert.deepEqual(read(turned, { ...SOURCE, rotation: 0 }), turned);
    assert.deepEqual(read({ ...good, geometry: { ...good.geometry, rotation: 361 } }, { ...SOURCE, rotation: 0 }), invalid);
  });

  it('suggests nothing below half confidence', () => {
    assert.deepEqual(read({ ...good, confidence: 0.49 }), { kind: 'none', reason: 'low-confidence' });
    assert.equal(read({ ...good, confidence: 0.5 }).kind, 'suggested');
    assert.deepEqual(read({ ...good, confidence: 1.5 }), invalid);
    assert.deepEqual(read({ ...good, confidence: Number.NaN }), invalid);
    assert.deepEqual(read({ kind: 'none' }), { kind: 'none', reason: 'no-match' });
  });

  it('turns a failure or a silence into a reason', async () => {
    const failing: PlacementProvider = { suggest: () => Promise.reject(new Error('connection refused')) };
    assert.deepEqual(await askForPlacement(failing, REQUEST, 1000), { kind: 'none', reason: 'unavailable' });
    let aborted = false;
    const silent: PlacementProvider = {
      suggest: (_request, signal) => {
        signal.addEventListener('abort', () => (aborted = true));
        return new Promise(() => {});
      },
    };
    assert.deepEqual(await askForPlacement(silent, REQUEST, 20), { kind: 'none', reason: 'timeout' });
    assert.equal(aborted, true);
  });
});

describe('the pictures a browser may send', () => {
  it('takes a PNG within the limits only', () => {
    assert.equal(isAcceptableImage(pngHeader(2048, 1448)), true);
    assert.equal(isAcceptableImage(pngHeader(4097, 10)), false);
    assert.equal(isAcceptableImage(pngHeader(10, 0)), false);
    assert.equal(isAcceptableImage(pngHeader(10, 10, MAX_IMAGE_BYTES + 3)), false);
    assert.equal(isAcceptableImage(Buffer.from('not a picture at all, just text').toString('base64')), false);
    assert.equal(isAcceptableImage('not base64!'), false);
    assert.equal(isAcceptableImage(undefined), false);
  });

  it('takes a region on the page only', () => {
    assert.deepEqual(boxOnPage({ x: 0, y: 0, width: 400, height: 300, extra: 1 }, PAGE), { x: 0, y: 0, width: 400, height: 300 });
    for (const box of [{ x: -1, y: 0, width: 10, height: 10 }, { x: 395, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: Number.NaN, height: 10 }, null]) {
      assert.equal(boxOnPage(box, PAGE), null, JSON.stringify(box));
    }
  });
});

// ---- The HTTP provider ------------------------------------------------------------------------

describe('the HTTP placement provider', () => {
  let answer: (req: IncomingMessage, res: ServerResponse, body: string) => void;
  const service = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => answer(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  let url: string;

  before(async () => {
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(service.address() as AddressInfo).port}/suggest`;
  });
  after(() => {
    service.closeAllConnections();
    service.close();
  });

  const ask = () => askForPlacement(httpPlacementProvider({ url, token: 'fictional-token' }), REQUEST, 2000);
  const reply = (status: number, body: string, headers: Record<string, string> = {}) => {
    answer = (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    };
  };

  it('posts the request as JSON with the token, and reads the answer', async () => {
    let seen: { authorization: string | undefined; body: unknown } | null = null;
    answer = (req, res, body) => {
      seen = { authorization: req.headers.authorization, body: JSON.parse(body) };
      res.end(JSON.stringify(good));
    };
    assert.deepEqual(await ask(), good);
    assert.deepEqual(seen, { authorization: 'Bearer fictional-token', body: { version: 1, ...REQUEST } });
  });

  it('rejects an answer that is too big or not JSON', async () => {
    reply(200, JSON.stringify({ ...good, padding: 'x'.repeat(MAX_ANSWER_BYTES) }));
    assert.deepEqual(await ask(), { kind: 'none', reason: 'invalid-answer' });
    reply(200, '<html>');
    assert.deepEqual(await ask(), { kind: 'none', reason: 'invalid-answer' });
  });

  it('reports an error, and does not follow a redirect elsewhere', async () => {
    reply(500, '{}');
    assert.deepEqual(await ask(), { kind: 'none', reason: 'unavailable' });
    let requests = 0;
    answer = (_req, res) => {
      requests += 1;
      res.writeHead(307, { location: '/elsewhere' });
      res.end();
    };
    assert.deepEqual(await ask(), { kind: 'none', reason: 'unavailable' });
    assert.equal(requests, 1);
  });
});

// ---- The route, and who may use it ------------------------------------------------------------

const PASSWORD = 'fictional-password-36';

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('asking the AI about a comment (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_aiplace_${randomBytes(4).toString('hex')}`;
  let adminPool: pg.Pool;
  let dbHandle: DbHandle;
  let blobDir: string;
  let dbUrl: string;
  let off: { server: ServerInstance; url: string };
  let on: { server: ServerInstance; url: string };

  const asked: PlacementRequest[] = [];
  let behave: PlacementProvider['suggest'] = async () => good;
  const fake: PlacementProvider = {
    suggest: (request, signal) => {
      asked.push(request);
      return behave(request, signal);
    },
  };

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    dbUrl = url.toString();
    dbHandle = createDb(dbUrl);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-aiplace-');
    const start = async (env: Record<string, string>) => {
      const config = loadConfig({
        DATABASE_URL: url.toString(),
        LOG_LEVEL: 'silent',
        COOKIE_SECURE: 'false',
        AUTO_MIGRATE: 'false',
        BLOB_DIR: blobDir,
        LOGIN_RATE_LIMIT_MAX: '1000',
        ...env,
      });
      // The fake is handed to both, so the one with AI off proves it is never reached.
      const server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, placementProvider: fake });
      return { server, url: await server.app.listen({ host: '127.0.0.1', port: 0 }) };
    };
    off = await start({});
    on = await start({ AI_PLACEMENT_PROVIDER: 'http', AI_PLACEMENT_URL: 'https://placement.northbridge.example/', AI_PLACEMENT_TIMEOUT_MS: '1000', AI_PLACEMENT_RATE_LIMIT_MAX: '30' });
  });

  after(async () => {
    await off?.server.app.close();
    await on?.server.app.close();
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
    const res = await fetch(`${off.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: off.url },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    return { user, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
  }

  it('sends nothing when off, and when on sends only a comment its asker may place', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const vic = await person('Vic Viewer');
    const carl = await person('Carl Otherside');
    const olive = await person('Olive Outsider');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: ben.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    // Carl is an admin of the project, but on the other side of the wall.
    const otherLane = randomUUID();
    await dbHandle.db
      .insertInto('lanes')
      .values({ id: otherLane, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Contractor', position: 1 })
      .execute();
    await addMember(dbHandle.db, { projectId: fixture.projectId, laneId: otherLane }, carl.user.id, 'project_admin');

    const oldPage = fixture.pageIds[0]!;
    await dbHandle.db.insertInto('sheets').values({ id: 'ai-101', document_id: fixture.documentId, sheet_number: 'S-101', title: null }).execute();
    await dbHandle.db.updateTable('pages').set({ sheet_id: 'ai-101' }).where('id', '=', oldPage).execute();
    const revisionId = randomUUID();
    const newPage = randomUUID();
    await dbHandle.db
      .insertInto('revisions')
      .values({
        id: revisionId, document_id: fixture.documentId, label: '2', file_sha256: 'b'.repeat(64), file_size: 1, page_count: 1,
        processing_status: 'ready', processing_error: null, issued_by: ada.user.id, issued_at: new Date(), created_at: new Date(Date.now() + 1000),
      })
      .execute();
    await dbHandle.db.insertInto('pages').values({ id: newPage, revision_id: revisionId, sheet_id: 'ai-101', position: 0, ...PAGE, rotation: 0 }).execute();

    const actor = { userId: ada.user.id, partyId: null, groupId: null };
    const submit = async (op: Record<string, unknown>) => {
      const ack = await on.server.pipeline.submitOperation({ schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, ...op } as Operation, actor);
      assert.equal(ack.ok, true, JSON.stringify(ack));
    };
    /** A comment of Ada's on revision 1, with what lining the sheets up made of it on revision 2. */
    async function comment(text: string, carried: Record<string, unknown> | null): Promise<string> {
      const markupId = randomUUID();
      const batchId = randomUUID();
      const batch = [
        { type: 'markup.create', entityId: markupId, payload: { scopeId: fixture.scopeId, type: 'cloud', content: { comment: text, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } } } },
        { type: 'placement.create', entityId: randomUUID(), payload: { markupId, revisionId: fixture.revisionId, pageId: oldPage, geometry: SOURCE, method: 'original', state: 'confirmed', confidence: null } },
      ].map((op) => ({ schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId: fixture.documentId, batchId, batchSize: 2, ...op }) as Operation);
      assert.equal((await on.server.pipeline.submitBatch(batch, actor)).ok, true);
      if (carried) await submit({ type: 'placement.create', entityId: randomUUID(), payload: { markupId, revisionId, pageId: newPage, ...carried } });
      return markupId;
    }
    const notFound = { geometry: { points: [] }, method: 'aligned', confidence: 0.1, state: 'not_found', reason: 'content-changed' };
    const unplaced = await comment('Landing width', notFound);
    await comment('Another comment nobody asked about', notFound);
    const found = await comment('Found by alignment', { geometry: SOURCE, method: 'aligned', confidence: 0.9, state: 'suggested' });
    const refused = await comment('Marked not here', { ...notFound, method: 'manual', confidence: null, reason: 'marked-not-here' });
    const untried = await comment('Not looked for yet', null);

    const revisionPath = `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${revisionId}`;
    const body = { oldRegion: { x: 0, y: 0, width: 200, height: 150 }, oldImage: pngHeader(200, 150), newImage: pngHeader(400, 300) };
    const ask = (base: string, who: Person | null, markupId: string, sent: unknown = body) =>
      fetch(`${base}${revisionPath}/carry/${markupId}/ai-suggestion`, {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json', ...(who ? { cookie: who.cookie } : {}) },
        body: JSON.stringify(sent),
      });
    const carryList = async (base: string) => {
      const res = await fetch(`${base}${revisionPath}/carry`, { headers: { cookie: ada.cookie } });
      assert.equal(res.status, 200);
      return (await res.json()) as CarryList & { aiPlacement?: boolean };
    };

    // Off: the list is as it was without the feature, there is nothing to call, and the provider hears nothing.
    const plain = await carryList(off.url);
    assert.equal('aiPlacement' in plain, false);
    assert.equal(plain.items.length, 5);
    assert.equal((await ask(off.url, ada, unplaced)).status, 404);
    assert.equal(asked.length, 0);
    assert.deepEqual(await carryList(on.url), { ...plain, aiPlacement: true });

    // Refusals. None of these reaches the provider.
    const answered = async (who: Person | null, markupId: string, sent?: unknown) => {
      const res = await ask(on.url, who, markupId, sent);
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    assert.deepEqual(await answered(null, unplaced), [401, 'unauthenticated']);
    assert.deepEqual(await answered(olive, unplaced), [404, 'revision_not_found']);
    // The other side sees nothing of it, so it is answered as a comment that does not exist.
    assert.deepEqual(await answered(carl, unplaced), [404, 'comment_not_found']);
    assert.deepEqual(await answered(carl, randomUUID()), [404, 'comment_not_found']);
    // Ben and Vic can read Ada's comment but may not place it, once reviewers are kept to their own.
    await dbHandle.db.updateTable('scopes').set({ reviewers_may_edit_any: false }).where('id', '=', fixture.scopeId).execute();
    assert.deepEqual(await answered(ben, unplaced), [403, 'forbidden']);
    assert.deepEqual(await answered(vic, unplaced), [403, 'forbidden']);
    for (const id of [found, refused, untried]) assert.deepEqual(await answered(ada, id), [409, 'not_awaiting_ai']);
    assert.deepEqual(await answered(ada, unplaced, { ...body, newImage: 'aGVsbG8=' }), [400, 'invalid_request']);
    assert.equal(asked.length, 0);

    // A position that could not be saved is not asked for, so nothing is sent.
    const setSession = (state: 'open' | 'locked' | 'closed' | null) =>
      dbHandle.db.updateTable('scopes').set({ session_state: state }).where('id', '=', fixture.scopeId).execute();
    for (const state of ['locked', 'closed'] as const) {
      await setSession(state);
      assert.deepEqual(await answered(ada, unplaced), [409, 'locked'], state);
    }
    await setSession(null);
    const placementId = (await carryList(on.url)).items.find((i) => i.markupId === unplaced)!.placement!.id;
    const project = await dbHandle.db.selectFrom('projects').select('settings_json').where('id', '=', fixture.projectId).executeTakeFirstOrThrow();
    for (const key of [`markup:${unplaced}`, `placement:${placementId}`]) {
      const settings = { scopes: { [fixture.scopeId]: { state: { meta: { [key]: { locked: true } } } } } };
      await dbHandle.db.updateTable('projects').set({ settings_json: JSON.stringify(settings) }).where('id', '=', fixture.projectId).execute();
      assert.deepEqual(await answered(ada, unplaced), [409, 'locked'], key);
    }
    await dbHandle.db.updateTable('projects').set({ settings_json: JSON.stringify(project.settings_json) }).where('id', '=', fixture.projectId).execute();
    assert.equal(asked.length, 0);

    // Allowed: exactly this comment and the two pictures are sent.
    const res = await ask(on.url, ada, unplaced);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), good);
    assert.deepEqual(asked, [
      {
        markup: { type: 'cloud', text: 'Landing width', geometry: SOURCE },
        oldPage: { width: 842, height: 595, region: body.oldRegion, image: { mediaType: 'image/png', data: body.oldImage } },
        newPage: { ...PAGE, image: { mediaType: 'image/png', data: body.newImage } },
      },
    ]);
    // Asking writes nothing: the browser records what it was told.
    assert.deepEqual(await carryList(on.url), { ...plain, aiPlacement: true });

    // Bad output and failures leave it unplaced, with a reason.
    const outcome = async (suggest: PlacementProvider['suggest']) => {
      behave = suggest;
      const reply = await ask(on.url, ada, unplaced);
      assert.equal(reply.status, 200);
      return reply.json();
    };
    assert.deepEqual(await outcome(async () => ({ ...good, geometry: { points: [[100, 100], [900, 130]] } })), { kind: 'none', reason: 'invalid-answer' });
    assert.deepEqual(await outcome(() => Promise.reject(new Error('down'))), { kind: 'none', reason: 'unavailable' });
    assert.deepEqual(await outcome(() => new Promise(() => {})), { kind: 'none', reason: 'timeout' });
    const stillUnplaced = (await carryList(on.url)).items.find((i) => i.markupId === unplaced)!;
    assert.deepEqual([stillUnplaced.placement!.state, stillUnplaced.placement!.reason], ['not_found', 'content-changed']);

    // The suggestion goes in as an ordinary operation, and keeps its method through the database.
    const placement = stillUnplaced.placement!;
    await submit({
      type: 'placement.patch',
      entityId: placement.id,
      payload: { geometry: good.geometry, placed: { method: 'ai', confidence: good.confidence, state: 'suggested' } },
      basedOn: { geometry: placement.geometryVersion, state: placement.stateVersion },
    });
    const suggested = (await carryList(on.url)).items.find((i) => i.markupId === unplaced)!.placement!;
    assert.deepEqual([suggested.method, suggested.state, suggested.confidence], ['ai', 'suggested', 0.8]);
    // The column follows the change too. It has no 'ai' value, so it says 'suggested'.
    const column = await dbHandle.db.selectFrom('placements').select('method').where('id', '=', placement.id).executeTakeFirstOrThrow();
    assert.equal(column.method, 'suggested');
    assert.deepEqual(await answered(ada, unplaced), [409, 'not_awaiting_ai']);

    // Thirty requests a minute from one address, counting those above, then no more.
    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) statuses.push((await ask(on.url, ada, found)).status);
    assert.equal(statuses[0], 409);
    assert.equal(statuses.at(-1), 429);
  });

  it('limits each person, whatever address they ask from, and each address, whoever asks', async () => {
    const config = loadConfig({
      DATABASE_URL: dbUrl,
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
      TRUST_PROXY: '1',
      AI_PLACEMENT_PROVIDER: 'http',
      AI_PLACEMENT_URL: 'https://placement.northbridge.example/',
      AI_PLACEMENT_RATE_LIMIT_MAX: '2',
    });
    const server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, placementProvider: fake });
    try {
      const base = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const dana = await person('Dana Eager');
      const eli = await person('Eli Patient');
      const ask = (who: Person, address: string) =>
        fetch(`${base}/api/projects/${randomUUID()}/documents/${randomUUID()}/revisions/${randomUUID()}/carry/${randomUUID()}/ai-suggestion`, {
          method: 'POST',
          headers: { origin: base, 'content-type': 'application/json', cookie: who.cookie, 'x-forwarded-for': address },
          body: '{}',
        });
      assert.equal((await ask(dana, '192.0.2.1')).status, 404);
      assert.equal((await ask(dana, '192.0.2.2')).status, 404);
      const third = await ask(dana, '192.0.2.3');
      assert.equal(third.status, 429);
      assert.ok(Number(third.headers.get('retry-after')) > 0);
      // Someone else is not held back by it.
      assert.equal((await ask(eli, '192.0.2.4')).status, 404);
      // But one address is, however many people ask from it.
      assert.equal((await ask(eli, '192.0.2.1')).status, 404);
      const fay = await person('Fay Newcomer');
      assert.equal((await ask(fay, '192.0.2.1')).status, 429);
    } finally {
      await server.app.close();
    }
  });
});
