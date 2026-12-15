import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts, degrees, rgb, type PDFEmbeddedPage, type PDFPage } from 'pdf-lib';
import { applyMatrix, pageMatrix } from '@nb/markup/export';
import { desktop } from '../desktop/host';
import type { Sheet } from './printLayout';
import { flattenAnnotations, recolourJpeg, recolourPages } from './process';
import { addTagged, keepContentAsIs } from './taggedContent';

/** What File › Print puts on paper: the drawing with markups, the drawing alone, or markups alone. */
export type PrintContent = 'all' | 'document' | 'markups';

/**
 * Pages from a range such as "1-3, 5, 8-" (1-based, in document order, no repeats), or null when
 * the text is not a valid range for `count` pages. Empty text means every page.
 */
export function parsePageRange(text: string, count: number): number[] | null {
  const t = text.trim();
  if (!t) return Array.from({ length: count }, (_, i) => i);
  const pages = new Set<number>();
  for (const part of t.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d*)(?:\s*(-)\s*(\d*))?$/.exec(part);
    if (!m || (!m[1] && !m[3])) return null;
    const from = m[1] ? Number(m[1]) : 1;
    const to = m[2] ? (m[3] ? Number(m[3]) : count) : from;
    if (from < 1 || to > count || from > to) return null;
    for (let p = from; p <= to; p++) pages.add(p - 1);
  }
  return [...pages].sort((a, b) => a - b);
}

export interface PrintOptions {
  /** Disable Line Weights: the drawing's lines print thin and solid; markups keep theirs. */
  thinLines?: boolean;
  /** Last page first. */
  reverse?: boolean;
}

/**
 * A PDF to print. `bytes` is the document with its markups written as annotations (for `all` and
 * `markups`), or the original file (for `document`). Only `pages` are kept.
 */
export async function printablePdf(bytes: ArrayBuffer | Uint8Array, content: PrintContent, pages: readonly number[], options: PrintOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const all = doc.getPages();
  for (const page of all) {
    if (content === 'document') {
      // Drop markups (the file's own included) but keep form fields, which are part of the document.
      const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (annots) {
        for (let i = annots.size() - 1; i >= 0; i--) {
          const a = annots.lookupMaybe(i, PDFDict);
          if (a?.get(PDFName.of('Subtype')) !== PDFName.of('Widget')) annots.remove(i);
        }
      }
    } else if (content === 'markups') {
      // Blank the drawing; annotation appearances carry their own resources.
      page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream('')));
    }
  }
  if (options.thinLines && content !== 'markups') {
    const { hairlinePages } = await import('./hairlines');
    await hairlinePages(doc, pages.flatMap((i) => all[i] ?? []));
  }
  const keep = new Set(pages);
  for (let i = all.length - 1; i >= 0; i--) if (!keep.has(i)) doc.removePage(i);
  if (options.reverse) {
    const count = doc.getPageCount();
    // Move each page to the front in turn: the last ends up first.
    for (let i = 1; i < count; i++) {
      const page = doc.getPage(i);
      doc.removePage(i);
      doc.insertPage(0, page);
    }
  }
  return doc.save();
}

export interface SheetOptions {
  thinLines?: boolean;
  /** Fades the drawing so the markups stand out. */
  dim?: boolean;
  greyscale?: boolean;
}

/** How much white goes over a dimmed drawing. */
const DIM = 0.6;

function dimPage(doc: PDFDocument, page: PDFPage) {
  keepContentAsIs(page);
  const resources = page.node.normalizedEntries().Resources;
  const states = resources.lookupMaybe(PDFName.of('ExtGState'), PDFDict) ?? doc.context.obj({});
  states.set(PDFName.of('NBDim'), doc.context.obj({ Type: 'ExtGState', ca: DIM }));
  resources.set(PDFName.of('ExtGState'), states);
  const { x, y, width, height } = page.getCropBox();
  addTagged(doc, page, 'NBDim', `q /NBDim gs 1 g ${x} ${y} ${width} ${height} re f Q`);
}

/**
 * The sheets as a PDF, one page per sheet of paper. Markups and form fields are drawn into the
 * pages first, because placing a page on a sheet carries only its content across.
 */
export async function sheetsPdf(bytes: ArrayBuffer | Uint8Array, content: PrintContent, sheets: readonly Sheet[], options: SheetOptions = {}): Promise<Uint8Array> {
  const pages = [...new Set(sheets.flatMap((s) => s.items.map((i) => i.page)))].sort((a, b) => a - b);
  let prepared = await printablePdf(bytes, content, pages, { thinLines: options.thinLines });
  if (options.dim && content !== 'markups') {
    const doc = await PDFDocument.load(prepared, { updateMetadata: false });
    for (const page of doc.getPages()) dimPage(doc, page);
    prepared = await doc.save();
  }
  prepared = (await flattenAnnotations(prepared, null, undefined, true)).bytes;
  if (options.greyscale) prepared = await recolourPages(prepared, pages.map((_, i) => i), 'grayscale', recolourJpeg);

  const src = await PDFDocument.load(prepared, { updateMetadata: false });
  const out = await PDFDocument.create();
  const font = sheets.some((s) => s.label) ? await out.embedFont(StandardFonts.Helvetica) : null;
  const embedded = new Map<string, PDFEmbeddedPage>();
  for (const sheet of sheets) {
    const paper = out.addPage([sheet.width, sheet.height]);
    for (const item of sheet.items) {
      const page = src.getPage(pages.indexOf(item.page));
      const { x, y, w, h } = item.rect;
      const key = `${item.page} ${x} ${y} ${w} ${h}`;
      let form = embedded.get(key);
      if (!form) {
        // A page with nothing drawn on it still needs a content stream to embed.
        if (!page.node.Contents()) page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('')));
        const m = pageMatrix(page);
        const [x0, y0] = applyMatrix(m, [x, y]);
        const [x1, y1] = applyMatrix(m, [x + w, y + h]);
        form = await out.embedPage(page, { left: Math.min(x0, x1), bottom: Math.min(y0, y1), right: Math.max(x0, x1), top: Math.max(y0, y1) });
        embedded.set(key, form);
      }
      const turns = (((page.getRotation().angle / 90 + item.turns) % 4) + 4) % 4;
      const [bw, bh] = item.turns % 2 ? [h, w] : [w, h];
      const [W, H] = [bw * item.scale, bh * item.scale];
      const X = item.x;
      const Y = sheet.height - item.y - H;
      // drawPage turns about the placed corner, so the corner moves round with the turn.
      const [cx, cy] = [[X, Y], [X, Y + H], [X + W, Y + H], [X + W, Y]][turns]!;
      paper.drawPage(form, { x: cx!, y: cy!, xScale: item.scale, yScale: item.scale, rotate: degrees(-90 * turns) });
    }
    if (sheet.label && font) {
      paper.drawRectangle({ x: 4, y: 4, width: font.widthOfTextAtSize(sheet.label, 7) + 6, height: 11, color: rgb(1, 1, 1), opacity: 0.8 });
      paper.drawText(sheet.label, { x: 7, y: 7, size: 7, font, color: rgb(0.3, 0.3, 0.3) });
    }
  }
  return out.save();
}

/**
 * Opens the browser's print dialog for a PDF, from a hidden frame so the page stays as it is.
 * Falls back to a new tab where the browser cannot print a PDF inside a frame.
 */
export function printPdfBytes(bytes: Uint8Array): void {
  const host = desktop();
  if (!host) {
    printInFrame(bytes);
    return;
  }
  void printOnDesktop(bytes).catch(() => {
    void host.printPdf(bytes).catch(() => printInFrame(bytes));
  });
}

async function printOnDesktop(bytes: Uint8Array): Promise<void> {
  const host = desktop();
  if (!host) return;
  if (host.printMode === 'images') {
    const { printPdfAsImages } = await import('../desktop/printImages');
    await printPdfAsImages(bytes, host);
    return;
  }
  await host.printPdf(bytes);
}

function printInFrame(bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.src = url;
  const cleanup = () => {
    frame.remove();
    URL.revokeObjectURL(url);
  };
  frame.onload = () => {
    try {
      frame.contentWindow!.focus();
      frame.contentWindow!.print();
      // The print dialog blocks in most browsers; leave time for those where it does not.
      setTimeout(cleanup, 60_000);
    } catch {
      cleanup();
      window.open(URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' })), '_blank', 'noopener');
    }
  };
  document.body.appendChild(frame);
}
