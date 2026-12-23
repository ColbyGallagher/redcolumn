/*
 * What the server does at startup about work that was under way when it last stopped. It may have
 * been killed at any moment. One server process per database and blob directory is assumed, as the
 * in-memory job queue already does. Running this again changes nothing more.
 *
 * Release batches also use that queue but need nothing here: a batch left `queued` or `running` is
 * marked `failed` when it is next read or started again (`failIfAbandoned` in `releaseStore.ts`,
 * once it is `STALE_RELEASE_BATCH_MS` old), and can then be retried under the same id. Its items
 * are not stored, so it could not be queued again from here.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { BlobStore } from './blobStore.ts';
import { PDF_INSPECT_JOB, type JobRunner, type PdfInspectJobPayload, type SheetSuggestion } from './pdfJob.ts';
import type { Database } from './schema.ts';

/** How often a PDF may be under way when the server stops before it is marked `failed`. */
export const MAX_PDF_ATTEMPTS = 3;

/** How long an unfinished upload may go untouched before its staged file is deleted. */
export const STALE_UPLOAD_MS = 7 * 24 * 60 * 60_000;

/**
 * How often each revision's PDF has been started and not finished, in a small file beside the blob
 * directory (inside it when the folder above cannot be written). An entry that survives a restart
 * means the server stopped while reading that PDF.
 */
export class PdfAttemptLog {
  private readonly paths: readonly string[];
  private readonly logger: Logger | undefined;

  constructor(blobDir: string, logger?: Logger) {
    const dir = resolve(blobDir);
    this.paths = [`${dir}.pdf-attempts.json`, join(dir, '.pdf-attempts.json')];
    this.logger = logger;
  }

  read(): Map<string, number> {
    for (const path of this.paths) {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        return new Map(Object.entries(raw).filter((e): e is [string, number] => Number.isSafeInteger(e[1])));
      } catch {
        // Missing, or cut off while being written.
      }
    }
    return new Map();
  }

  begin(revisionId: string): void {
    const counts = this.read();
    this.write(counts.set(revisionId, (counts.get(revisionId) ?? 0) + 1));
  }

  end(revisionId: string): void {
    const counts = this.read();
    if (counts.delete(revisionId)) this.write(counts);
  }

  /** Drops every entry but these. */
  keep(revisionIds: ReadonlySet<string>): void {
    const counts = this.read();
    const kept = new Map([...counts].filter(([id]) => revisionIds.has(id)));
    if (kept.size < counts.size) this.write(kept);
  }

  /** Never throws: a PDF is still read when its attempt cannot be recorded. */
  private write(counts: ReadonlyMap<string, number>): void {
    let failure: unknown;
    for (const path of this.paths) {
      try {
        if (counts.size === 0) {
          rmSync(path, { force: true });
          continue;
        }
        writeFileSync(`${path}.tmp`, JSON.stringify(Object.fromEntries(counts)), { flush: true });
        renameSync(`${path}.tmp`, path);
        return;
      } catch (err) {
        failure = err;
      }
    }
    if (counts.size > 0) this.logger?.warn({ err: failure }, 'Could not record a PDF reading attempt');
  }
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
 * With all of its bytes still staged the client can complete it again (which checks the hash);
 * otherwise it cannot be finished and the client starts a new one. A blob already moved into place
 * stays.
 */
async function settleCompletingUploads({ db, blobStore, logger }: RecoveryDeps): Promise<void> {
  const rows = await db
    .selectFrom('document_uploads')
    .select(['id', 'project_id', 'total_bytes'])
    .where('state', '=', 'completing')
    .where('revision_id', 'is', null)
    .execute();
  for (const row of rows) {
    try {
      const staged = await blobStore.statUpload(row.project_id, row.id);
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
      if (row.state !== 'uploading' && !(await blobStore.statUpload(row.project_id, row.id))) continue;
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
 * on `MAX_PDF_ATTEMPTS` times is marked `failed` instead.
 */
async function unreadRevisions({ db, blobDir, logger }: RecoveryDeps): Promise<PdfInspectJobPayload[]> {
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

  const attempts = new PdfAttemptLog(blobDir, logger);
  const counts = attempts.read();
  const queue: PdfInspectJobPayload[] = [];
  for (const { suggestions, ...row } of rows) {
    if ((counts.get(row.revisionId) ?? 0) < MAX_PDF_ATTEMPTS) {
      queue.push({ ...row, sheetSuggestions: Array.isArray(suggestions) ? (suggestions as SheetSuggestion[]) : [] });
      continue;
    }
    await db
      .updateTable('revisions')
      .set({
        processing_status: 'failed',
        processing_error: `The server stopped ${MAX_PDF_ATTEMPTS} times while reading this PDF`,
      })
      .where('id', '=', row.revisionId)
      .where('processing_status', 'in', ['pending', 'processing'])
      .execute();
    logger?.warn({ revisionId: row.revisionId }, 'Gave up on a PDF the server stopped on');
  }
  attempts.keep(new Set(queue.map((job) => job.revisionId)));
  // Those the server has already stopped on go last, so they do not hold up the others.
  return queue.sort((a, b) => (counts.get(a.revisionId) ?? 0) - (counts.get(b.revisionId) ?? 0));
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
