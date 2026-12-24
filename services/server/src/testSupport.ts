// Fixtures shared by the server's tests. Everything here is fictional.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, type PostgresPool } from 'kysely';
import type pg from 'pg';
import type { WebSocket } from 'ws';
import type { UserProfile } from './auth.ts';
import { createPool, type Database, type ProjectRole } from './db.ts';
import { createProject } from './projects.ts';

export interface DocumentFixture {
  projectId: string;
  scopeId: string;
  laneId: string;
  /** Also the id of the document's stream. */
  documentId: string;
  revisionId: string;
  pageIds: string[];
}

/** Adds an active member to a project and to its lane, as accepting an invitation does. */
export async function addMember(
  db: Kysely<Database>,
  fixture: Pick<DocumentFixture, 'projectId' | 'laneId'>,
  userId: string,
  role: ProjectRole,
): Promise<void> {
  await db
    .insertInto('project_members')
    .values({ project_id: fixture.projectId, user_id: userId, party_id: null, role, state: 'active', updated_at: new Date() })
    .execute();
  await db.insertInto('lane_members').values({ lane_id: fixture.laneId, subject_kind: 'user', subject_id: userId }).execute();
}

/** A project owned by `owner` with one document whose revision has two pages, without an upload. */
export async function createDocumentFixture(
  db: Kysely<Database>,
  owner: UserProfile,
  members: readonly { userId: string; role: ProjectRole }[] = [],
): Promise<DocumentFixture> {
  const created = await createProject(db, owner, { name: 'Harbour Street Depot' });
  assert.ok(created.ok);
  const fixture: DocumentFixture = {
    projectId: created.project.id,
    scopeId: created.scope.id,
    laneId: created.lane.id,
    documentId: randomUUID(),
    revisionId: randomUUID(),
    pageIds: [randomUUID(), randomUUID()],
  };
  for (const member of members) await addMember(db, fixture, member.userId, member.role);
  await db
    .insertInto('documents')
    .values({ id: fixture.documentId, project_id: fixture.projectId, number: `S-${fixture.documentId.slice(0, 8)}`, title: 'Roof framing plan', discipline: null })
    .execute();
  await db
    .insertInto('revisions')
    .values({
      id: fixture.revisionId,
      document_id: fixture.documentId,
      label: '1',
      file_sha256: 'a'.repeat(64),
      file_size: 1,
      page_count: fixture.pageIds.length,
      processing_status: 'ready',
      processing_error: null,
      issued_by: owner.id,
      issued_at: new Date(),
    })
    .execute();
  await db
    .insertInto('pages')
    .values(fixture.pageIds.map((id, position) => ({ id, revision_id: fixture.revisionId, sheet_id: null, position, width: 842, height: 595, rotation: 0 as const })))
    .execute();
  return fixture;
}

/** A small valid PDF with one blank page of each size, for tests that upload a real file. */
export function blankPdf(pages: readonly { width: number; height: number }[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${i + 3} 0 R`).join(' ')}] >>`,
    ...pages.map((p) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.width} ${p.height}] /Resources << >> >>`),
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

export type Frame = Record<string, unknown> & { type: string };

/** Collects every frame a socket receives, so a test can wait for the one it means in any order. */
export class FrameInbox {
  readonly frames: Frame[] = [];
  private taken = new Set<number>();
  private waiters: (() => void)[] = [];

  constructor(ws: WebSocket) {
    ws.on('message', (data) => {
      this.frames.push(JSON.parse(data.toString()) as Frame);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  /** The first frame not yet taken that matches, waiting for it if need be. */
  async next(matches: (frame: Frame) => boolean, what: string, timeoutMs = 5000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const at = this.frames.findIndex((frame, i) => !this.taken.has(i) && matches(frame));
      if (at >= 0) {
        this.taken.add(at);
        return this.frames[at]!;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${what}; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** The next `sync` frame carrying a message of this type. */
  async sync(messageType: string): Promise<Record<string, unknown>> {
    const frame = await this.next(
      (f) => f.type === 'sync' && (f.message as { type?: string }).type === messageType,
      `a "${messageType}" sync message`,
    );
    return frame.message as Record<string, unknown>;
  }
}

/** A query held just after it ran, with its transaction (if any) still open. */
export interface QueryPause {
  /**
   * Resolves with the Postgres backend that ran the query, once the query has run. Rejects if no
   * query has matched after `PAUSE_TIMEOUT_MS`.
   */
  reached: Promise<number>;
  release(): void;
}

const PAUSE_TIMEOUT_MS = 15_000;

export interface PausableDb {
  db: Kysely<Database>;
  /** Holds the next query whose SQL matches. Each call holds one query. */
  pause(pattern: RegExp): QueryPause;
  /** Lets go of everything held or armed, so a failed test leaves no transaction open. */
  releaseAll(): void;
  close(): Promise<void>;
}

/** A database handle that puts two requests in a set order, without depending on timing. */
export function createPausableDb(databaseUrl: string): PausableDb {
  const pool = createPool(databaseUrl);
  const armed: { pattern: RegExp; hit: (pid: number) => Promise<void> }[] = [];
  const releases: (() => void)[] = [];
  const timers: NodeJS.Timeout[] = [];
  const wrapped = {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (sql: string, parameters: unknown[]) => {
          const result = await client.query(sql, parameters);
          const at = armed.findIndex((entry) => entry.pattern.test(sql));
          if (at >= 0) await armed.splice(at, 1)[0]!.hit((client as unknown as { processID: number }).processID);
          return result;
        },
        release: () => client.release(),
      };
    },
    end: () => pool.end(),
  };
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: wrapped as unknown as PostgresPool }) });
  return {
    db,
    pause(pattern) {
      let reach!: (pid: number) => void;
      let release!: () => void;
      const reached = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No query matched ${pattern}`)), PAUSE_TIMEOUT_MS);
        timers.push(timer);
        reach = (pid) => {
          clearTimeout(timer);
          resolve(pid);
        };
      });
      // A pause that nothing waits on must not become an unhandled rejection.
      reached.catch(() => {});
      const gate = new Promise<void>((resolve) => (release = resolve));
      armed.push({ pattern, hit: (pid) => (reach(pid), gate) });
      releases.push(release);
      return { reached, release };
    },
    releaseAll() {
      armed.length = 0;
      for (const timer of timers.splice(0)) clearTimeout(timer);
      for (const release of releases.splice(0)) release();
    },
    close: () => db.destroy(),
  };
}

/**
 * Waits until `work` has either finished or is waiting on a lock the backend `holder` holds, so a
 * test can tell which without sleeping for long enough and hoping.
 */
export async function blockedOrDone(pool: pg.Pool, holder: number, work: Promise<unknown>): Promise<'blocked' | 'done'> {
  let done = false;
  const settle = () => (done = true);
  work.then(settle, settle);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (done) return 'done';
    const waiting = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [holder]);
    if (waiting.rowCount) return 'blocked';
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Neither finished nor waiting on the paused transaction');
}
