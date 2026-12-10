import { alignRenderScale } from '@nb/align';
import { PdfEngine, type PdfDocument } from '@nb/pdf-core';
import { alignmentJobs, commentGeometry, isAlreadyPlaced, sendPlacementOps, suggestionOp, type CarryList } from './carry.ts';
import type { CarryWorkRequest, CarryWorkResult, RenderedPage } from './carry.worker.ts';
import { getRevisionFile, type FetchLike, type RevisionTarget } from './documentsApi.ts';

/** The resolution pages are compared at, as Compare Documents uses. */
const ALIGN_DPI = 100;

async function renderPage(doc: PdfDocument, pageIndex: number, scale: number): Promise<RenderedPage> {
  const size = doc.pages[pageIndex]!;
  const width = Math.max(1, Math.ceil(size.width * scale));
  const height = Math.max(1, Math.ceil(size.height * scale));
  const { bitmap } = await doc.renderTile(pageIndex, scale, 0, 0, width, height);
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return { rgba: ctx.getImageData(0, 0, width, height).data, width, height };
}

function align(request: CarryWorkRequest): Promise<NonNullable<CarryWorkResult['results']>> {
  const worker = new Worker(new URL('./carry.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<NonNullable<CarryWorkResult['results']>>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<CarryWorkResult>) => (e.data.results ? resolve(e.data.results) : reject(new Error(e.data.error)));
    worker.onerror = worker.onmessageerror = (e: Event) => reject(new Error((e as ErrorEvent).message || 'The alignment worker failed'));
    worker.postMessage(request, [request.old.rgba.buffer, request.cur.rgba.buffer]);
  }).finally(() => worker.terminate());
}

/**
 * Looks for each comment's position on the new revision and saves what it finds, page pair by page
 * pair. The server has no PDF renderer, so this runs here. A comment someone else placed meanwhile
 * is left as they placed it. Returns how many comments could not be looked at.
 */
export async function findPositions(
  target: RevisionTarget,
  list: CarryList,
  getFetch: () => FetchLike,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<{ failed: number }> {
  const jobs = alignmentJobs(list);
  const total = jobs.reduce((n, job) => n + job.items.length, 0);
  const engine = new PdfEngine();
  const files = new Map<string, Promise<PdfDocument>>();
  const open = (revisionId: string): Promise<PdfDocument> => {
    let file = files.get(revisionId);
    if (!file) {
      file = getRevisionFile({ ...target, revisionId }, getFetch()).then((bytes) => engine.open(bytes));
      files.set(revisionId, file);
    }
    return file;
  };
  let done = 0;
  let failed = 0;
  try {
    for (const job of jobs) {
      signal.throwIfAborted();
      onProgress(done, total);
      try {
        const [oldDoc, newDoc] = await Promise.all([open(job.sourceRevisionId), open(target.revisionId)]);
        const oldSize = oldDoc.pages[job.sourcePageIndex]!;
        const newSize = newDoc.pages[job.targetPageIndex]!;
        const scale = alignRenderScale(oldSize, newSize, ALIGN_DPI);
        const [old, cur, oldWords, newWords] = await Promise.all([
          renderPage(oldDoc, job.sourcePageIndex, scale),
          renderPage(newDoc, job.targetPageIndex, scale),
          oldDoc.text(job.sourcePageIndex),
          newDoc.text(job.targetPageIndex),
        ]);
        const results = await align({
          old,
          cur,
          page: {
            oldSize: { width: oldSize.width, height: oldSize.height },
            newSize: { width: newSize.width, height: newSize.height },
            scale,
            oldWords,
            newWords,
          },
          comments: job.items.map((item) => commentGeometry(item.source.geometry)),
        });
        for (const [i, item] of job.items.entries()) {
          signal.throwIfAborted();
          const op = suggestionOp({ streamId: list.streamId, revisionId: target.revisionId }, item, job.targetPageId, results[i]!);
          // One at a time, so a comment that cannot be saved does not hold the others back.
          await sendPlacementOps(target.projectId, list.streamId, [op], getFetch()).catch((err: unknown) => {
            if (!isAlreadyPlaced(err)) failed += 1;
          });
          onProgress(++done, total);
        }
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn('Could not line these pages up:', err);
        failed += job.items.length;
        done += job.items.length;
      }
    }
    return { failed };
  } finally {
    engine.terminate();
  }
}
