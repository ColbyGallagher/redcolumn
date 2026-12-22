import { alignRenderScale } from '@nb/align';
import { PdfEngine, type PdfDocument } from '@nb/pdf-core';
import { ServerClientError } from '../connect/client.ts';
import {
  aiAskOrder,
  aiCandidates,
  aiRegion,
  aiSuggestionOp,
  alignmentJobs,
  askAiPlacement,
  commentGeometry,
  isAlreadyPlaced,
  pictureWithinLimit,
  sendPlacementOps,
  suggestionOp,
  type AiNoPosition,
  type Box,
  type CarryList,
} from './carry.ts';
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

/** The most pixels along a side of the pictures sent for AI placement; the server takes up to 4096. */
const AI_OLD_PIXELS = 1024;
const AI_NEW_PIXELS = 2048;

/** A part of a page as PNG bytes, `side` pixels along its long edge. */
async function drawPicture(doc: PdfDocument, pageIndex: number, box: Box, side: number): Promise<Uint8Array> {
  const scale = side / Math.max(box.width, box.height);
  const width = Math.max(1, Math.floor(box.width * scale));
  const height = Math.max(1, Math.floor(box.height * scale));
  const { bitmap } = await doc.renderTile(pageIndex, scale, Math.floor(box.x * scale), Math.floor(box.y * scale), width, height);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

/**
 * A part of a page as a base64 PNG, no more than `maxSide` pixels along either side, drawn smaller
 * if it would be more than the server takes.
 */
async function pagePicture(doc: PdfDocument, pageIndex: number, box: Box, maxSide: number): Promise<string> {
  const side = Math.min(maxSide, (Math.max(box.width, box.height) * 150) / 72);
  const bytes = await pictureWithinLimit(side, (px) => drawPicture(doc, pageIndex, box, px));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Asks the server's AI service about each comment alignment did not find, one at a time, and saves
 * each position it gives as a suggestion. A comment it gives none for stays as it was, and
 * `onNone` says why. Stops when the server says there have been too many requests. Each comment
 * asked about is added to `asked`, and is asked after the others next time.
 */
export async function askAiForPositions(
  target: RevisionTarget,
  list: CarryList,
  getFetch: () => FetchLike,
  onProgress: (done: number, total: number) => void,
  onNone: (markupId: string, reason: AiNoPosition) => void,
  signal: AbortSignal,
  asked: Set<string>,
): Promise<{ failed: number }> {
  const items = aiAskOrder(aiCandidates(list), asked);
  const markAsked = (markupId: string) => {
    // Taken out first, so it moves to the end.
    asked.delete(markupId);
    asked.add(markupId);
  };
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
  const newPages = new Map<number, Promise<string>>();
  let failed = 0;
  try {
    for (const [done, item] of items.entries()) {
      signal.throwIfAborted();
      onProgress(done, items.length);
      try {
        const [oldDoc, newDoc] = await Promise.all([open(item.source.revisionId), open(target.revisionId)]);
        const region = aiRegion(item.source.geometry, oldDoc.pages[item.source.pageIndex]!);
        const pageIndex = item.placement!.pageIndex;
        let newImage = newPages.get(pageIndex);
        if (!newImage) {
          const { width, height } = newDoc.pages[pageIndex]!;
          newImage = pagePicture(newDoc, pageIndex, { x: 0, y: 0, width, height }, AI_NEW_PIXELS);
          newPages.set(pageIndex, newImage);
        }
        const oldImage = await pagePicture(oldDoc, item.source.pageIndex, region, AI_OLD_PIXELS);
        const outcome = await askAiPlacement(target, item.markupId, { oldRegion: region, oldImage, newImage: await newImage }, getFetch(), signal);
        markAsked(item.markupId);
        if (outcome.kind === 'none') onNone(item.markupId, outcome.reason);
        else {
          const op = aiSuggestionOp({ streamId: list.streamId, revisionId: target.revisionId }, item, outcome);
          await sendPlacementOps(target.projectId, list.streamId, [op], getFetch());
        }
      } catch (err) {
        // Too many requests, or the review is locked: asking about the rest would be refused too.
        if (signal.aborted || (err instanceof ServerClientError && (err.status === 429 || err.code === 'locked'))) throw err;
        markAsked(item.markupId);
        // Someone else changed it meanwhile: theirs stands.
        if (!isAlreadyPlaced(err)) {
          console.warn('Could not ask AI about a comment:', err);
          failed += 1;
        }
      }
    }
    return { failed };
  } finally {
    engine.terminate();
  }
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
