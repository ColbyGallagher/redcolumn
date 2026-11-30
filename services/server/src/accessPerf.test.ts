// What the sync feed's access checks cost on a document with many issues. The assertions are about
// the work done (query plans and rows visited), which does not vary with the machine; the timings
// are printed for a person to read and are never asserted. Set PERF_PLANS=1 to print the plans.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { sql } from 'kysely';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole, readAsUser, readFeed, type FeedPosition } from './syncFeed.ts';
import { addMember, createDocumentFixture, type DocumentFixture } from './testSupport.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const ISSUES = Number(process.env.PERF_ISSUES ?? 100);
const NEW_ISSUES = 50;
const STYLE = { stroke: '#d00000', fill: null, width: 2, opacity: 1 };

interface Plan {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Shared Hit Blocks'?: number;
  Plans?: Plan[];
}

describe('access cost on a document with many issues (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let server: ServerInstance;
  let ada: UserProfile;
  let ben: UserProfile;
  let fixture: DocumentFixture;
  let head: FeedPosition;
  let afterSeed: FeedPosition;
  const timings: Record<string, string> = {};

  const op = (type: Operation['type'], entityId: string, payload: unknown, streamId: string) =>
    ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId, type, entityId, payload }) as Operation;

  async function addIssues(count: number): Promise<number> {
    const started = performance.now();
    for (let i = 0; i < count; i++) {
      const markupId = randomUUID();
      const ops = [
        op('markup.create', markupId, { scopeId: fixture.scopeId, type: 'rect', content: { style: STYLE } }, fixture.documentId),
        op('issue.create', randomUUID(), { scopeId: fixture.scopeId, title: '', status: 'open', markupIds: [markupId] }, fixture.projectId),
      ];
      for (const o of ops) {
        const ack = await server.pipeline.submitOperation(o, { userId: ada.id, partyId: null, groupId: null }, undefined, { clientWrite: true });
        assert.ok(ack.ok, JSON.stringify(!ack.ok && ack.rejection));
      }
    }
    return performance.now() - started;
  }

  const time = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const result = await run();
    timings[label] = `${(performance.now() - started).toFixed(0)} ms`;
    return result;
  };

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions CASCADE',
    );
    server = buildServer({
      config: loadConfig({ DATABASE_URL: DATABASE_URL!, HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', COOKIE_SECURE: 'false', AUTO_MIGRATE: 'false' }),
      db: dbHandle.db,
      pool: dbHandle.pool,
    });
    ada = await createLocalUser(dbHandle.db, { email: 'ada.perf@example.test', name: 'Ada Admin', password: 'fictional-pass-246810' });
    ben = await createLocalUser(dbHandle.db, { email: 'ben.perf@example.test', name: 'Ben Reviewer', password: 'fictional-pass-246810' });
    fixture = await createDocumentFixture(dbHandle.db, ada, [{ userId: ben.id, role: 'reviewer' }]);
    // A second lane with its own member, as a project with two lanes has.
    const cat = await createLocalUser(dbHandle.db, { email: 'cat.perf@example.test', name: 'Cat Checker', password: 'fictional-pass-246810' });
    const walled = randomUUID();
    await dbHandle.db
      .insertInto('lanes')
      .values({ id: walled, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Checkers', position: 1, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    await addMember(dbHandle.db, fixture, cat.id, 'reviewer');
    await dbHandle.db.insertInto('lane_members').values({ lane_id: walled, subject_kind: 'user', subject_id: cat.id }).execute();

    const seedMs = await addIssues(ISSUES);
    timings[`write ${ISSUES} issues + markups (per issue)`] = `${(seedMs / ISSUES).toFixed(1)} ms`;
    await dbHandle.pool.query('ANALYZE');
  });

  after(async () => {
    console.log(`access timings (${ISSUES} issues):`, JSON.stringify(timings, null, 1));
    await dbHandle.close();
  });

  const reader = (userId: string) => async <T>(run: (trx: Parameters<typeof readAsUser>[0]) => Promise<T>): Promise<T> =>
    dbHandle.db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
      await readAsUser(trx, userId);
      return run(trx);
    });

  const walk = (plan: Plan, visit: (node: Plan) => void) => {
    visit(plan);
    for (const child of plan.Plans ?? []) walk(child, visit);
  };

  /** The plan of a query run as the reader role, with every statement the policies run inside it. */
  async function explain(query: ReturnType<typeof sql>): Promise<{ plan: Plan; text: string }> {
    return reader(ben.id)(async (trx) => {
      const rows = await sql<{ 'QUERY PLAN': [{ Plan: Plan }] }>`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`.execute(trx);
      const plan = rows.rows[0]!['QUERY PLAN'][0]!.Plan;
      const text = process.env.PERF_PLANS
        ? (await sql<{ 'QUERY PLAN': string }>`EXPLAIN (ANALYZE, BUFFERS) ${query}`.execute(trx)).rows.map((r) => r['QUERY PLAN']).join('\n')
        : '';
      return { plan, text };
    });
  }

  it('reads a snapshot and a catch-up as Ben', async () => {
    const snapshot = await time(`snapshot of ${ISSUES} issues`, () => readFeed(dbHandle.db, ben.id, fixture.documentId, null));
    assert.equal(snapshot.kind, 'snapshot');
    assert.equal(Object.keys(snapshot.kind === 'snapshot' ? snapshot.state.issues : {}).length, ISSUES);
    head = snapshot.kind === 'snapshot' ? snapshot.head : head;
    afterSeed = head;

    const writeMs = await addIssues(NEW_ISSUES);
    timings[`write ${NEW_ISSUES} more (per issue)`] = `${(writeMs / NEW_ISSUES).toFixed(1)} ms`;
    const feed = await time(`catch-up of ${NEW_ISSUES} issues (${NEW_ISSUES * 5} events)`, () =>
      readFeed(dbHandle.db, ben.id, fixture.documentId, afterSeed),
    );
    assert.equal(feed.kind, 'events');
    if (feed.kind === 'events') {
      assert.equal(feed.units.reduce((n, u) => n + u.ops.length, 0) > 0, true);
      timings['catch-up per event'] = `${(Number(timings[`catch-up of ${NEW_ISSUES} issues (${NEW_ISSUES * 5} events)`]!.replace(' ms', '')) / feed.units.reduce((n, u) => n + u.ops.length, 0)).toFixed(2)} ms`;
    }
  });

  it('checks access without running the lane lookup once per row', async () => {
    // Every row the policy tests used to run the lane lookup (a membership join over several
    // tables). `pg_stat_user_functions` counts the calls of functions that are not inlined.
    const client = await dbHandle.pool.connect();
    const lookups = async () => {
      await client.query('SELECT pg_stat_force_next_flush()');
      await client.query('SELECT 1');
      const r = await client.query<{ n: string }>(
        `SELECT COALESCE(sum(calls), 0) AS n FROM pg_stat_user_functions WHERE funcname = 'app_user_lanes'`,
      );
      return Number(r.rows[0]!.n);
    };
    try {
      await client.query(`SET track_functions = 'all'`);
      const before = await lookups();
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [ben.id]);
      await client.query('SET LOCAL ROLE redcolumn_reader');
      const rows = await client.query('SELECT id FROM issues');
      assert.equal(rows.rowCount, ISSUES + NEW_ISSUES);
      await client.query('RESET ROLE');
      await client.query('COMMIT');
      const laneLookups = (await lookups()) - before;
      timings['lane lookups to read all issues'] = String(laneLookups);
      assert.ok(laneLookups <= 5, `the lane lookup ran ${laneLookups} times for ${rows.rowCount} issues`);
    } finally {
      client.release();
    }
  });

  it('finds the access rows of an event or a link by index', async () => {
    const events = await explain(sql`SELECT seq, payload_json FROM events WHERE stream_id = ${fixture.projectId} AND seq > 0 ORDER BY seq`);
    const links = await explain(
      sql`SELECT issue_links.issue_id FROM issue_links JOIN markups ON markups.id = issue_links.markup_id WHERE markups.stream_id = ${fixture.documentId}`,
    );
    if (process.env.PERF_PLANS) console.log(events.text, '\n', links.text);
    for (const { plan } of [events, links]) {
      walk(plan, (node) => {
        // No table the policies read is scanned in full for each row: a sequential scan of an
        // access table would show here with loops greater than one.
        if (node['Node Type'] === 'Seq Scan' && ['item_access', 'item_draft_access'].includes(node['Relation Name'] ?? '')) {
          assert.ok(node['Actual Loops'] <= 1, `${node['Relation Name']} scanned ${node['Actual Loops']} times`);
        }
      });
    }
  });
});
