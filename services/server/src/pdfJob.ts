import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker, type ResourceLimits } from 'node:worker_threads';
import type { PdfPageMetadata } from '@nb/pdf-core/inspect';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { BlobStore } from './blobStore.ts';
import { isLostConnection } from './db.ts';
import type { PdfWorkerData, PdfWorkerResult } from './pdfWorker.ts';
import type { Database } from './schema.ts';

export const PDF_INSPECT_JOB = 'revision.inspect_pdf';

export const MAX_SHEET_SUGGESTIONS = 5_000;
export const MAX_SHEET_NUMBER_LENGTH = 64;
export const MAX_SHEET_TITLE_LENGTH = 256;
const MAX_ERROR_MESSAGE_LENGTH = 500;
/** How long after the database was lost a PDF job is tried again. */
const DATABASE_RETRY_MS = 1_000;

/** How long one read may take, counted in ticks of `PDF_READ_TICK_MS`, before the PDF is given up on. */
export const PDF_READ_LIMIT_TICKS = 60;
/** Time is counted tick by tick, so that a computer that sleeps adds one tick to a read at most. */
const PDF_READ_TICK_MS = 60_000;

export interface SheetSuggestion {
  pageIndex: number;
  sheetNumber: string;
  title: string | null;
}

export interface PdfInspectJobPayload {
  projectId: string;
  documentId: string;
  revisionId: string;
  sha256: string;
  sheetSuggestions: SheetSuggestion[];
  /** Set by startup recovery: a revision left `processing` by a stopped server is claimed too. */
  resume?: boolean;
}

/** `stop` is aborted when the server stops, for a resumable job only. */
export type JobHandler<TPayload = unknown> = (payload: TPayload, stop?: AbortSignal) => Promise<void>;

export interface JobOptions {
  /**
   * The database records that the job is wanted and the next start queues it again, so a stop may
   * drop it. Any other job exists only in the queue, and is run before the runner closes.
   */
  resumable?: boolean;
}

/**
 * Minimal job runner abstraction. The default implementation is an in-process async queue;
 * a persistent queue (such as pg-boss) can implement this same interface without changing callers.
 */
export interface JobRunner {
  register<TPayload>(name: string, handler: JobHandler<TPayload>, options?: JobOptions): void;
  enqueue<TPayload>(name: string, payload: TPayload): Promise<string>;
  /** Resolves once all currently queued and in-flight jobs have settled. */
  drain(): Promise<void>;
  /** The server is stopping: resumable jobs are no longer started, and those under way are told. */
  stop?(): void;
  close(): Promise<void>;
}

interface QueuedJob {
  id: string;
  name: string;
  payload: unknown;
}

export interface InProcessJobRunnerOptions {
  concurrency?: number;
  onError?: (err: unknown, job: { id: string; name: string }) => void;
}

export class InProcessJobRunner implements JobRunner {
  private readonly handlers = new Map<string, JobHandler>();
  private readonly queue: QueuedJob[] = [];
  private readonly concurrency: number;
  private readonly onError?: (err: unknown, job: { id: string; name: string }) => void;
  private readonly resumable = new Set<string>();
  private readonly underWay = new Set<AbortController>();
  private active = 0;
  private stopping = false;
  private closed = false;
  private drainWaiters: (() => void)[] = [];

  constructor(options: InProcessJobRunnerOptions = {}) {
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.onError = options.onError;
  }

  register<TPayload>(name: string, handler: JobHandler<TPayload>, options: JobOptions = {}): void {
    this.handlers.set(name, handler as JobHandler);
    if (options.resumable) this.resumable.add(name);
  }

  async enqueue<TPayload>(name: string, payload: TPayload): Promise<string> {
    if (this.closed) {
      throw new Error('JobRunner is closed');
    }
    if (!this.handlers.has(name)) {
      throw new Error(`No handler registered for job "${name}"`);
    }
    const id = randomUUID();
    // Requests still being answered while the server stops may add work.
    if (this.stopping && this.resumable.has(name)) return id;
    this.queue.push({ id, name, payload });
    this.pump();
    return id;
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.queue.splice(0, this.queue.length, ...this.queue.filter((job) => !this.resumable.has(job.name)));
    for (const job of this.underWay) job.abort();
  }

  async drain(): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  async close(): Promise<void> {
    this.stop();
    await this.drain();
    this.closed = true;
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      const handler = this.handlers.get(job.name);
      if (!handler) continue;
      this.active += 1;
      const controller = new AbortController();
      if (this.resumable.has(job.name)) this.underWay.add(controller);
      void Promise.resolve()
        .then(() => handler(job.payload, controller.signal))
        .catch((err) => {
          this.onError?.(err, { id: job.id, name: job.name });
        })
        .finally(() => {
          this.underWay.delete(controller);
          this.active -= 1;
          this.pump();
          if (this.active === 0 && this.queue.length === 0) {
            const waiters = this.drainWaiters;
            this.drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }
}

let wasmBinaryPromise: Promise<ArrayBuffer> | null = null;
let wasmPathOverride: string | null = null;

/** Names the PDFium wasm file, for a server that has no `@nb/pdf-core` dependency tree to find it in. */
export function setPdfiumWasmPath(path: string): void {
  if (path === wasmPathOverride) return;
  wasmPathOverride = path;
  wasmBinaryPromise = null;
}

/** Where `@nb/pdf-core`'s dependency tree has the wasm file. */
function installedPdfiumWasmPath(): string {
  const requireFromPdfCore = createRequire(import.meta.resolve('@nb/pdf-core/inspect'));
  return requireFromPdfCore.resolve('@embedpdf/pdfium/pdfium.wasm');
}

/** Loads the PDFium wasm binary once per process. */
export function loadPdfiumWasm(): Promise<ArrayBuffer> {
  wasmBinaryPromise ??= (async () => {
    const buf = await readFile(wasmPathOverride ?? installedPdfiumWasmPath());
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  })();
  return wasmBinaryPromise;
}

async function readStreamToUint8Array(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/** The reading thread ended without an answer, for a reason that may not be the PDF's. */
class PdfReaderDied extends Error {}

export interface PdfReading {
  /** The script of the reading thread. */
  workerUrl?: URL;
  /** Memory limits of the reading thread. */
  resourceLimits?: ResourceLimits;
  /** The time limit of a read: `limitTicks` ticks of `tickMs`. */
  tickMs?: number;
  limitTicks?: number;
}

/** Settles as `work` does, or rejects with the reason as soon as `signal` is aborted. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

interface ReadOptions extends Pick<PdfReading, 'workerUrl' | 'resourceLimits'> {
  /** Gives the read up. */
  signal?: AbortSignal;
}

/** Reads the pages on a thread of their own (`pdfWorker.ts`), which is ended if the read is given up. */
async function readOnWorker(data: PdfWorkerData, options: ReadOptions): Promise<PdfPageMetadata[]> {
  const {
    workerUrl = new URL(import.meta.url.endsWith('.mjs') ? 'pdfWorker.mjs' : 'pdfWorker.ts', import.meta.url),
    resourceLimits,
    signal,
  } = options;
  signal?.throwIfAborted();
  // Not this process's own flags: some, such as `--input-type`, stop a thread from starting.
  const worker = new Worker(workerUrl, { workerData: data, resourceLimits, execArgv: ['--experimental-strip-types'] });
  try {
    const answer = new Promise<PdfWorkerResult>((resolve, reject) => {
      worker.once('message', resolve);
      worker.on('error', (cause) => {
        // It would run out again at every start, so this one is about the PDF.
        if ((cause as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY') {
          reject(new Error('PDF needs too much memory to read', { cause }));
        } else {
          reject(new PdfReaderDied('The PDF reader stopped', { cause }));
        }
      });
      worker.once('exit', () => reject(new PdfReaderDied('The PDF reader stopped')));
    });
    const result = await unlessAborted(answer, signal);
    if ('error' in result) throw result.error;
    return result.pages;
  } finally {
    void worker.terminate();
  }
}

/**
 * Reads authoritative page metadata from a blob stored in `blobStore` using `@nb/pdf-core`.
 * When `blobStore` exposes a local file path, only that path goes to the reading thread.
 */
export async function readPdfMetadataFromBlob(
  blobStore: BlobStore,
  projectId: string,
  sha256: string,
  options: ReadOptions = {},
): Promise<PdfPageMetadata[]> {
  const read = async () => {
    const wasmBinary = await loadPdfiumWasm();
    const path = blobStore.resolveLocalPath?.(projectId, sha256) ?? null;
    if (path) return readOnWorker({ wasmBinary, path }, options);

    const stream = await blobStore.get(projectId, sha256);
    if (!stream) {
      throw new Error(`Blob ${sha256} not found in project ${projectId}`);
    }
    return readOnWorker({ wasmBinary, bytes: await readStreamToUint8Array(stream) }, options);
  };
  // A blob store that is slow to answer must not hold up a stop either.
  return unlessAborted(read(), options.signal);
}

/**
 * Validates and bounds client-supplied sheet number/title suggestions.
 * Suggestions are advisory only and are linked to authoritative server-read pages after PDFium runs.
 */
export function parseSheetSuggestions(raw: unknown): { ok: true; suggestions: SheetSuggestion[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, suggestions: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'sheetSuggestions must be an array' };
  }
  if (raw.length > MAX_SHEET_SUGGESTIONS) {
    return { ok: false, error: `sheetSuggestions exceeds maximum of ${MAX_SHEET_SUGGESTIONS}` };
  }

  const byPage = new Map<number, SheetSuggestion>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `sheetSuggestions[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const pageIndex = rec.pageIndex;
    if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0) {
      return { ok: false, error: `sheetSuggestions[${i}].pageIndex must be a non-negative integer` };
    }
    if (typeof rec.sheetNumber !== 'string') {
      return { ok: false, error: `sheetSuggestions[${i}].sheetNumber must be a string` };
    }
    const sheetNumber = rec.sheetNumber.trim();
    if (!sheetNumber || sheetNumber.length > MAX_SHEET_NUMBER_LENGTH) {
      return {
        ok: false,
        error: `sheetSuggestions[${i}].sheetNumber must be 1..${MAX_SHEET_NUMBER_LENGTH} characters`,
      };
    }

    let title: string | null = null;
    if (rec.title !== undefined && rec.title !== null) {
      if (typeof rec.title !== 'string') {
        return { ok: false, error: `sheetSuggestions[${i}].title must be a string or null` };
      }
      const trimmedTitle = rec.title.trim();
      if (trimmedTitle.length > MAX_SHEET_TITLE_LENGTH) {
        return {
          ok: false,
          error: `sheetSuggestions[${i}].title exceeds ${MAX_SHEET_TITLE_LENGTH} characters`,
        };
      }
      title = trimmedTitle.length > 0 ? trimmedTitle : null;
    }

    // Last suggestion wins for a given pageIndex if the client sent duplicates.
    byPage.set(pageIndex, { pageIndex, sheetNumber, title });
  }

  return { ok: true, suggestions: [...byPage.values()] };
}

export interface PdfJobDeps {
  db: Kysely<Database>;
  blobStore: BlobStore;
  logger?: Logger;
  /** Told when a PDF is started and finished, so that one which stops the server can be noticed. */
  attempts?: {
    begin(revisionId: string): boolean;
    end(revisionId: string): void;
    stopped(revisionId: string): void;
  };
  reading?: PdfReading;
}

/** PDFium and the page checks start their messages this way; file and database errors do not. */
function isAboutPdf(err: unknown): err is Error {
  return err instanceof Error && err.message.startsWith('PDF');
}

/**
 * What is kept in the database, where members can read it. Only a message about the PDF itself is
 * kept; any other (a file or database error, say) may name a server path and goes to the log alone.
 */
function storedError(err: unknown): string {
  if (!isAboutPdf(err)) return 'The server could not read this file';
  const raw = err.message;
  return raw.length > MAX_ERROR_MESSAGE_LENGTH ? `${raw.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...` : raw;
}

/** A job's call to the database that failed because the connection was lost. */
class DatabaseLost extends Error {}

/** Makes a call to the database, and only to it, so that a file's ECONNRESET is never taken for one. */
async function onDatabase<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (isLostConnection(err)) throw new DatabaseLost('Lost the database while reading a PDF', { cause: err });
    throw err;
  }
}

/**
 * Server-side PDF page-reading job:
 * 1. Marks revision as `processing`.
 * 2. Reads authoritative page count, dimensions, and rotation with `@nb/pdf-core` (PDFium).
 * 3. Persists `pages` rows in a transaction. On a document's first revision it links them to
 *    validated client-suggested `sheets` rows; on a later one it keeps the suggestions for a
 *    person to confirm a match (`revision_sheet_matches`).
 * 4. Finalizes revision `page_count` and `processing_status` (`ready` or `failed`).
 */
export async function runPdfInspectJob(deps: PdfJobDeps, payload: PdfInspectJobPayload, stop?: AbortSignal): Promise<void> {
  const { db, blobStore, logger } = deps;
  if (stop?.aborted) return;

  const updated = await onDatabase(() =>
    db
      .updateTable('revisions')
      .set({ processing_status: 'processing', processing_error: null })
      .where('id', '=', payload.revisionId)
      .where('processing_status', 'in', payload.resume ? ['pending', 'processing'] : ['pending'])
      .returning('id')
      .executeTakeFirst(),
  );

  if (!updated) {
    // Already processed or revision was deleted.
    return;
  }
  // Claimed and not read: the next start takes it up.
  if (stop?.aborted) return;

  const recorded = deps.attempts?.begin(payload.revisionId) ?? true;
  if (!recorded && payload.resume) {
    // The server may have stopped on this PDF before. Uncounted, it could do so at every start.
    // The revision stays `processing`, so a later start takes it up.
    logger?.warn({ revisionId: payload.revisionId }, 'Left a PDF unread until an attempt can be recorded');
    return;
  }
  // Done as the stop begins, not after it: the process may be killed before anything else runs.
  const onStop = () => deps.attempts?.stopped(payload.revisionId);
  stop?.addEventListener('abort', onStop, { once: true });
  const tooLong = new AbortController();
  const limit = deps.reading?.limitTicks ?? PDF_READ_LIMIT_TICKS;
  let ticks = 0;
  const clock = setInterval(() => {
    ticks += 1;
    if (ticks === limit) tooLong.abort(new Error(`PDF took more than ${limit} minutes to read`));
  }, deps.reading?.tickMs ?? PDF_READ_TICK_MS);
  clock.unref();
  let unfinished = false;
  try {
    const pages = await readPdfMetadataFromBlob(blobStore, payload.projectId, payload.sha256, {
      workerUrl: deps.reading?.workerUrl,
      resourceLimits: deps.reading?.resourceLimits,
      signal: stop ? AbortSignal.any([stop, tooLong.signal]) : tooLong.signal,
    });
    if (pages.length === 0) {
      throw new Error('PDF contains zero pages');
    }

    // Index valid suggestions that correspond to actual server-read pages.
    const suggestionByPage = new Map<number, SheetSuggestion>();
    for (const s of payload.sheetSuggestions) {
      if (s.pageIndex >= 0 && s.pageIndex < pages.length) {
        suggestionByPage.set(s.pageIndex, s);
      }
    }

    await onDatabase(() => db.transaction().execute(async (trx) => {
      const sheetIdByNumber = new Map<string, string>();

      // One job at a time decides, for each document, whether its revision is the first.
      // Confirming a match takes a lock on the same row that this one waits for.
      await trx.selectFrom('documents').select('id').where('id', '=', payload.documentId).forNoKeyUpdate().executeTakeFirst();

      // A later revision's pages wait for a person to confirm which sheets they continue
      // (`sheetMatchRoutes.ts`); only a document's first revision links them as it is read.
      // It is later when a revision made before it has not failed to be read.
      const earlier = await trx
        .selectFrom('revisions as other')
        .innerJoin('revisions as mine', (join) => join.on('mine.id', '=', payload.revisionId))
        .select('other.id')
        .where('other.document_id', '=', payload.documentId)
        .where('other.processing_status', '<>', 'failed')
        // Compared in the database, which keeps more of the time than a Date does.
        .where(sql<boolean>`(other.created_at, other.id) < (mine.created_at, mine.id)`)
        .limit(1)
        .executeTakeFirst();
      if (earlier) {
        await trx
          .insertInto('revision_sheet_matches')
          .values({
            revision_id: payload.revisionId,
            document_id: payload.documentId,
            detected_json: JSON.stringify([...suggestionByPage.values()]),
          })
          .execute();
      }

      for (const suggestion of earlier ? [] : suggestionByPage.values()) {
        if (sheetIdByNumber.has(suggestion.sheetNumber)) continue;

        const sheetId = randomUUID();
        const inserted = await trx
          .insertInto('sheets')
          .values({
            id: sheetId,
            document_id: payload.documentId,
            sheet_number: suggestion.sheetNumber,
            title: suggestion.title,
          })
          .onConflict((oc) => oc.columns(['document_id', 'sheet_number']).doNothing())
          .returning('id')
          .executeTakeFirst();

        if (inserted) {
          sheetIdByNumber.set(suggestion.sheetNumber, inserted.id);
        } else {
          const existing = await trx
            .selectFrom('sheets')
            .select(['id'])
            .where('document_id', '=', payload.documentId)
            .where('sheet_number', '=', suggestion.sheetNumber)
            .executeTakeFirstOrThrow();
          sheetIdByNumber.set(suggestion.sheetNumber, existing.id);
        }
      }

      const pageRows = pages.map((p) => {
        const suggestion = suggestionByPage.get(p.position);
        const sheetId = suggestion ? (sheetIdByNumber.get(suggestion.sheetNumber) ?? null) : null;
        return {
          id: randomUUID(),
          revision_id: payload.revisionId,
          sheet_id: sheetId,
          position: p.position,
          width: p.width,
          height: p.height,
          rotation: p.rotation,
        };
      });

      // Insert in batches so very large page counts stay well below Postgres parameter limits.
      const BATCH_SIZE = 500;
      for (let i = 0; i < pageRows.length; i += BATCH_SIZE) {
        await trx
          .insertInto('pages')
          .values(pageRows.slice(i, i + BATCH_SIZE))
          .execute();
      }

      await trx
        .updateTable('revisions')
        .set({
          page_count: pages.length,
          processing_status: 'ready',
          processing_error: null,
        })
        .where('id', '=', payload.revisionId)
        .execute();
    }));

    logger?.info(
      { revisionId: payload.revisionId, documentId: payload.documentId, pageCount: pages.length },
      'PDF page inspection completed',
    );
  } catch (err) {
    if (stop?.aborted && err === stop.reason) {
      unfinished = true;
      return;
    }
    if (err instanceof PdfReaderDied) {
      // Counted as a stop of the server on this PDF would be, and left for the next start.
      unfinished = true;
      logger?.warn({ err, revisionId: payload.revisionId }, 'The PDF reader stopped; left for the next start');
      return;
    }
    // Neither the PDF's fault nor a stop: `registerPdfJobs` tries again.
    if (err instanceof DatabaseLost) throw err;
    if (payload.resume && !isAboutPdf(err)) {
      // `failed` is for good, and the drive may only be away or the permissions wrong.
      logger?.warn({ err, revisionId: payload.revisionId }, 'Left an unfinished PDF for the next start');
      return;
    }
    const message = storedError(err);
    logger?.warn(
      { err, revisionId: payload.revisionId, documentId: payload.documentId },
      'PDF page inspection failed',
    );
    await onDatabase(() =>
      db
        .updateTable('revisions')
        .set({
          processing_status: 'failed',
          processing_error: message,
        })
        .where('id', '=', payload.revisionId)
        .where('processing_status', 'in', ['pending', 'processing'])
        .execute(),
    );
  } finally {
    clearInterval(clock);
    stop?.removeEventListener('abort', onStop);
    // Reached unless the process stops, which is what the record is kept for.
    if (!unfinished) deps.attempts?.end(payload.revisionId);
  }
}

/**
 * Runs the job, and again for as long as the database is lost, until the server stops. A try that
 * cannot claim the revision reads nothing, so a database that stays away for hours costs one query a
 * second, and one that committed before its answer was lost leaves nothing to claim.
 */
async function runUntilSaved(deps: PdfJobDeps, payload: PdfInspectJobPayload, stop?: AbortSignal): Promise<void> {
  let job = payload;
  for (;;) {
    try {
      return await runPdfInspectJob(deps, job, stop);
    } catch (err) {
      if (!(err instanceof DatabaseLost)) throw err;
      // Said once for each job, not at every try.
      if (job === payload) deps.logger?.warn({ err, revisionId: payload.revisionId }, err.message);
      // The try that failed may have left it `processing`.
      job = { ...payload, resume: true };
      await sleep(DATABASE_RETRY_MS, undefined, { signal: stop }).catch(() => {});
      if (stop?.aborted) return;
    }
  }
}

export function registerPdfJobs(runner: JobRunner, deps: PdfJobDeps): void {
  runner.register<PdfInspectJobPayload>(PDF_INSPECT_JOB, (payload, stop) => runUntilSaved(deps, payload, stop), {
    resumable: true,
  });
}
