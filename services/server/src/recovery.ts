/*
 * What the server does at startup about work that was under way when it last stopped. It may have
 * been killed at any moment. One server process per database and blob directory is assumed, as the
 * in-memory job queue already does; `acquireRecoveryLock` keeps a second start from settling work a
 * live one is doing. Running this again changes nothing more.
 *
 * A decision that cannot be undone needs good evidence. Without it (a file that cannot be seen, a
 * row that cannot be updated) the row is left for the next start and a warning is logged.
 *
 * A deliberate stop (`app.close`) starts no further PDF and does not wait for the one being read:
 * those stay `pending` or `processing` for the next start, and the stop takes back the attempt under
 * way. A read that never ends is not left for a stop to judge: each has a time limit, past which the
 * PDF is marked `failed` (`runPdfInspectJob`).
 *
 * Release batches also use that queue. A deliberate stop runs those waiting before it finishes,
 * since their items are kept nowhere else. They need nothing here: a batch left `queued` or `running` is
 * marked `failed` when it is next read or started again (`failIfAbandoned` in `releaseStore.ts`,
 * once it is `STALE_RELEASE_BATCH_MS` old), and can then be retried under the same id. Its items
 * are not stored, so it could not be queued again from here.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Kysely } from 'kysely';
import pg from 'pg';
import type { Logger } from 'pino';
import type { BlobStore } from './blobStore.ts';
import { PDF_INSPECT_JOB, type JobRunner, type PdfInspectJobPayload, type SheetSuggestion } from './pdfJob.ts';
import type { Database } from './schema.ts';

/** How often a PDF may be under way when the server stops before it is marked `failed`. */
export const MAX_PDF_ATTEMPTS = 3;

/** Attempts further apart than this are not counted together: ordinary restarts add up otherwise. */
export const PDF_ATTEMPT_WINDOW_MS = 60 * 60_000;

/** How long an unfinished upload may go untouched before its staged file is deleted. */
export const STALE_UPLOAD_MS = 7 * 24 * 60 * 60_000;

/** The attempt file's name inside the blob directory. Backups leave it out. */
export const PDF_ATTEMPTS_FILENAME = '.pdf-attempts.json';

export interface PdfAttempt {
  /** Attempts in a row that did not finish. */
  count: number;
  /** When the last of them began, in milliseconds since 1970. */
  at: number;
}

/** Either side of now, so that a clock that has moved back does not keep an old count alive. */
function isRecent({ at }: PdfAttempt): boolean {
  return Math.abs(Date.now() - at) <= PDF_ATTEMPT_WINDOW_MS;
}

function supersedes(a: PdfAttempt, b: PdfAttempt): boolean {
  if (isRecent(a) !== isRecent(b)) return isRecent(a);
  return a.count > b.count || (a.count === b.count && a.at > b.at);
}

/**
 * How often each revision's PDF has been started and not finished, in a small file beside the blob
 * directory (inside it when the file beside it cannot be written). An entry that survives a restart
 * means the server stopped while reading that PDF.
 */
export class PdfAttemptLog {
  private readonly paths: readonly string[];
  private readonly logger: Logger | undefined;
  /** What `begin` replaced, for a deliberate stop to put back. */
  private readonly replaced = new Map<string, PdfAttempt | undefined>();

  constructor(blobDir: string, logger?: Logger) {
    const dir = resolve(blobDir);
    this.paths = [`${dir}.pdf-attempts.json`, join(dir, PDF_ATTEMPTS_FILENAME)];
    this.logger = logger;
  }

  /**
   * Both files together: the one beside the folder may be left over from before it stopped being
   * writable. A recent entry beats an old one, however high the old count.
   */
  read(): Map<string, PdfAttempt> {
    const attempts = new Map<string, PdfAttempt>();
    for (const path of this.paths) {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Partial<PdfAttempt> | null>;
        for (const [id, entry] of Object.entries(raw)) {
          if (!Number.isSafeInteger(entry?.count) || !Number.isSafeInteger(entry?.at)) continue;
          const found = entry as PdfAttempt;
          const other = attempts.get(id);
          if (!other || supersedes(found, other)) attempts.set(id, found);
        }
      } catch {
        // Missing, or cut off while being written.
      }
    }
    return attempts;
  }

  /** False when the attempt could not be recorded. */
  begin(revisionId: string): boolean {
    const attempts = this.read();
    const last = attempts.get(revisionId);
    const counted = last && isRecent(last) ? last : undefined;
    this.replaced.set(revisionId, last);
    const next = { count: (counted?.count ?? 0) + 1, at: Date.now() };
    return this.write(attempts.set(revisionId, next));
  }

  /** The server is being stopped on purpose while this PDF is read, which is not an attempt. */
  stopped(revisionId: string): void {
    const attempts = this.read();
    if (!attempts.has(revisionId)) return;
    const before = this.replaced.get(revisionId);
    if (before) attempts.set(revisionId, before);
    else attempts.delete(revisionId);
    this.write(attempts);
  }

  end(revisionId: string): void {
    const attempts = this.read();
    if (attempts.delete(revisionId)) this.write(attempts);
  }

  /** Drops every entry but these. */
  keep(revisionIds: ReadonlySet<string>): void {
    const attempts = this.read();
    const kept = new Map([...attempts].filter(([id]) => revisionIds.has(id)));
    if (kept.size < attempts.size) this.write(kept);
  }

  /** Never throws. */
  private write(attempts: ReadonlyMap<string, PdfAttempt>): boolean {
    let failure: unknown;
    for (const path of this.paths) {
      try {
        if (attempts.size === 0) {
          rmSync(path, { force: true });
          continue;
        }
        writeFileSync(`${path}.tmp`, JSON.stringify(Object.fromEntries(attempts)), { flush: true });
        renameSync(`${path}.tmp`, path);
        return true;
      } catch (err) {
        failure = err;
      }
    }
    if (attempts.size === 0) return true;
    this.logger?.warn({ err: failure }, 'Could not record a PDF reading attempt');
    return false;
  }
}

/** Any constant of its own: see also `migrate.ts` and `syncFeed.ts`. */
const RECOVERY_LOCK_KEY = '724918302411893';

/** How often a server that lost the lock with its connection tries to take it again. */
const RETAKE_MS = 250;

/** The same once another server is seen to have it, which may be so for as long as that one runs. */
const TAKEN_RETAKE_MS = 5_000;

/**
 * Takes the lock that says this process is the server using the database, on a connection of its own
 * that holds it until `release` or until the process ends. Null when another server keeps it for
 * `waitMs`, or it cannot be asked for: then nothing may be settled.
 *
 * The lock goes with its connection, as when Postgres restarts, and is then taken again as soon as
 * the database answers. A second server started just as the first loses its connection may get it
 * in between, and settle work the first is still doing. That gap is accepted: it takes two servers on
 * one database, which is not supported, and little is lost by it.
 */
export async function acquireRecoveryLock(
  databaseUrl: string,
  logger?: Logger,
  waitMs = 5_000,
  Client: typeof pg.Client = pg.Client,
): Promise<{ release: () => Promise<void> } | null> {
  let holder: pg.Client | null = null;
  let retaking: Promise<void> | undefined;
  let released = false;
  const stopping = new AbortController();

  const connect = async (): Promise<pg.Client> => {
    // Without probes a connection that died silently is believed for hours, and the lock with it.
    const client = new Client({
      connectionString: databaseUrl,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    });
    // Without a listener a dropped connection would end the process.
    client.on('error', () => {});
    await client.connect();
    // The database's own probes: after a network cut it would otherwise keep this session, and the
    // lock with it, for hours, and this server could not take the lock back.
    await client.query('SET tcp_keepalives_idle = 10; SET tcp_keepalives_interval = 5; SET tcp_keepalives_count = 3');
    return client;
  };
  const tryLock = async (client: pg.Client): Promise<boolean> => {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [
      RECOVERY_LOCK_KEY,
    ]);
    return rows[0]?.locked === true;
  };
  const end = (client: pg.Client | null) => client?.end().catch(() => {});

  const retake = async (): Promise<void> => {
    let warned = false;
    while (!released) {
      await sleep(warned ? TAKEN_RETAKE_MS : RETAKE_MS, undefined, { signal: stopping.signal }).catch(() => {});
      if (released) return;
      let client: pg.Client | null = null;
      try {
        client = await connect();
        if (await tryLock(client)) {
          // Released meanwhile: ending the connection, below, lets the lock go.
          if (!released) {
            hold(client);
            logger?.info('Holding the recovery lock again');
            return;
          }
        } else {
          if (!warned) logger?.warn('Another server has taken the recovery lock: two servers are using this database');
          warned = true;
        }
      } catch {
        // The database is not back yet.
      }
      await end(client);
    }
  };
  const hold = (client: pg.Client) => {
    holder = client;
    client.once('end', () => {
      if (released) return;
      logger?.warn('Lost the database connection holding the recovery lock; taking it again');
      retaking = retake();
    });
  };
  const release = async () => {
    released = true;
    stopping.abort();
    await retaking;
    await end(holder);
  };

  let client: pg.Client | null = null;
  try {
    client = await connect();
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (await tryLock(client)) {
        hold(client);
        return { release };
      }
      if (Date.now() >= deadline) break;
      await sleep(250);
    }
    logger?.warn('Another server is using this database, so unfinished work is left as it is');
  } catch (err) {
    logger?.warn({ err }, 'Could not take the recovery lock, so unfinished work is left as it is');
  }
  await end(client);
  return null;
}

export interface RecoveryDeps {
  db: Kysely<Database>;
  blobStore: BlobStore;
  jobRunner: JobRunner;
  blobDir: string;
  logger?: Logger;
}

/**
 * An upload left `completing` with no revision: the server stopped part-way through completing it.
 * With all of its bytes still staged the client can complete it again (which checks the hash). With
 * a short staged file, or none while the blob is in place, it cannot be finished and the client
 * starts a new one. With neither file to be seen it is left. A blob already moved into place stays.
 */
async function settleCompletingUploads({ db, blobStore, logger }: RecoveryDeps): Promise<void> {
  const rows = await db
    .selectFrom('document_uploads')
    .select(['id', 'project_id', 'total_bytes', 'expected_sha256'])
    .where('state', '=', 'completing')
    .where('revision_id', 'is', null)
    .execute();
  for (const row of rows) {
    try {
      const staged = await blobStore.statUpload(row.project_id, row.id);
      if (!staged && !(await blobStore.stat(row.project_id, row.expected_sha256))) {
        logger?.warn({ uploadId: row.id }, 'Left an interrupted upload whose files cannot be found');
        continue;
      }
      const complete = staged?.receivedBytes === Number(row.total_bytes);
      await db
        .updateTable('document_uploads')
        .set(
          complete
            ? { state: 'uploading', received_bytes: staged!.receivedBytes, updated_at: new Date() }
            : { state: 'failed', error_message: 'interrupted', updated_at: new Date() },
        )
        .where('id', '=', row.id)
        .where('state', '=', 'completing')
        .execute();
    } catch (err) {
      logger?.warn({ err, uploadId: row.id }, 'Could not settle an interrupted upload');
    }
  }
}

/**
 * Deletes the staged files of unfinished uploads untouched for `STALE_UPLOAD_MS`, and marks those
 * uploads `aborted`. Only staged files: never a blob, and never anything of a completed upload.
 */
async function abortStaleUploads({ db, blobStore, logger }: RecoveryDeps): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_UPLOAD_MS);
  const rows = await db
    .selectFrom('document_uploads')
    .select(['id', 'project_id', 'state'])
    .where('state', 'in', ['uploading', 'failed', 'aborted'])
    .where('updated_at', '<', cutoff)
    .execute();
  for (const row of rows) {
    try {
      // With no file to delete there is nothing to do, and the blob directory may just be missing.
      if (!(await blobStore.statUpload(row.project_id, row.id))) continue;
      // Marked before the file goes, and only if nothing has touched the upload since. A stop in
      // between leaves an `aborted` upload with a file, which the next start deletes.
      const marked = await db
        .updateTable('document_uploads')
        .set({ state: 'aborted' })
        .where('id', '=', row.id)
        .where('state', '=', row.state)
        .where('updated_at', '<', cutoff)
        .returning('id')
        .executeTakeFirst();
      if (marked) await blobStore.abortUpload(row.project_id, row.id);
    } catch (err) {
      logger?.warn({ err, uploadId: row.id }, 'Could not clear an abandoned upload');
    }
  }
}

/**
 * The revisions whose PDF was never finished, as jobs to queue again. One that the server stopped
 * on `MAX_PDF_ATTEMPTS` times in a row is marked `failed` instead. One whose file cannot be seen is
 * left.
 */
async function unreadRevisions({ db, blobStore, blobDir, logger }: RecoveryDeps): Promise<PdfInspectJobPayload[]> {
  const rows = await db
    .selectFrom('revisions')
    .innerJoin('documents', 'documents.id', 'revisions.document_id')
    .leftJoin('document_uploads', 'document_uploads.revision_id', 'revisions.id')
    .select([
      'revisions.id as revisionId',
      'revisions.document_id as documentId',
      'revisions.file_sha256 as sha256',
      'documents.project_id as projectId',
      'document_uploads.sheet_suggestions_json as suggestions',
    ])
    .where('revisions.processing_status', 'in', ['pending', 'processing'])
    .orderBy('revisions.created_at')
    .execute();

  const log = new PdfAttemptLog(blobDir, logger);
  const attempts = log.read();
  const queue: PdfInspectJobPayload[] = [];
  const left: string[] = [];
  for (const { suggestions, ...row } of rows) {
    const { revisionId } = row;
    try {
      if (!(await blobStore.stat(row.projectId, row.sha256))) {
        logger?.warn({ revisionId }, 'Left an unread PDF whose file cannot be found');
        left.push(revisionId);
        continue;
      }
      const last = attempts.get(revisionId);
      if (!last || !isRecent(last) || last.count < MAX_PDF_ATTEMPTS) {
        queue.push({ ...row, sheetSuggestions: Array.isArray(suggestions) ? (suggestions as SheetSuggestion[]) : [] });
        continue;
      }
      await db
        .updateTable('revisions')
        .set({
          processing_status: 'failed',
          processing_error:
            `The server stopped ${MAX_PDF_ATTEMPTS} times while reading this PDF. ` +
            'You can upload the file again to the same document under another revision label.',
        })
        .where('id', '=', revisionId)
        .where('processing_status', 'in', ['pending', 'processing'])
        .execute();
      logger?.warn({ revisionId }, 'Gave up on a PDF the server stopped on');
    } catch (err) {
      left.push(revisionId);
      logger?.warn({ err, revisionId }, 'Could not settle an unread PDF');
    }
  }
  log.keep(new Set([...queue.map((job) => job.revisionId), ...left]));
  // Those the server has already stopped on go last, so they do not hold up the others.
  const stops = (job: PdfInspectJobPayload) => attempts.get(job.revisionId)?.count ?? 0;
  return queue.sort((a, b) => stops(a) - stops(b));
}

/**
 * Settles what a stop left behind. Call it before listening, so that nothing new can be mistaken for
 * something interrupted; then call `queueRevisions` once listening, so that no PDF delays startup.
 */
export async function recoverInterruptedWork(deps: RecoveryDeps): Promise<{ queueRevisions: () => Promise<void> }> {
  await settleCompletingUploads(deps);
  await abortStaleUploads(deps);
  const queue = await unreadRevisions(deps);
  if (queue.length > 0) deps.logger?.info({ count: queue.length }, 'Reading PDFs left unfinished');
  return {
    queueRevisions: async () => {
      for (const job of queue) await deps.jobRunner.enqueue(PDF_INSPECT_JOB, { ...job, resume: true });
    },
  };
}
