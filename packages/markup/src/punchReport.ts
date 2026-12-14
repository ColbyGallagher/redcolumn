import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import { PUNCH_KINDS, type PunchRow } from './punch';
import { safe, wrap } from './summary';

/**
 * The Punch Report: one card per punch item or RFI, with its number, status, trade, who it is
 * assigned to, when it is due, where it is, its comment, a snapshot of the drawing around it and
 * its photos. US Letter, portrait.
 */

/** A JPEG or PNG picture's bytes. */
export interface ReportPicture {
  bytes: Uint8Array;
  kind: 'jpg' | 'png';
}

export interface PunchReportItem {
  row: PunchRow;
  /** The status's colour (#rrggbb), for the badge. */
  statusColor?: string;
  /** The drawing around the item. */
  snapshot?: ReportPicture | null;
  /** Its photos, with their marks drawn on. */
  photos?: ReportPicture[];
}

export interface PunchReportOptions {
  title: string;
  /** e.g. the file name and the date. */
  subtitle?: string;
  /** Short lines under the title, e.g. how many items are open. */
  notes?: string[];
  /** Writes the Due date (stored as yyyy-mm-dd) in the reader's locale; without it the stored text is shown. */
  formatDate?: (iso: string) => string;
}

const PAGE = { w: 612, h: 792 };
const MARGIN = 40;
const GAP = 14;
const SNAPSHOT = { w: 220, h: 165 };
const THUMB = { w: 118, h: 88 };
const FONT = 9;
const LINE = 12;

function hex(color: string | undefined) {
  const n = parseInt((color ?? '#6b7280').replace('#', '').padEnd(6, '0').slice(0, 6), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** A picture scaled to fit a box, keeping its shape. */
function fit(img: PDFImage, box: { w: number; h: number }) {
  const k = Math.min(box.w / img.width, box.h / img.height);
  return { width: img.width * k, height: img.height * k };
}

async function embed(doc: PDFDocument, p: ReportPicture | null | undefined): Promise<PDFImage | null> {
  if (!p) return null;
  try {
    return p.kind === 'png' ? await doc.embedPng(p.bytes) : await doc.embedJpg(p.bytes);
  } catch {
    // A picture that will not decode is left out rather than failing the whole report.
    return null;
  }
}

/** Builds the Punch Report as a PDF of its own. */
export async function punchReportPdf(items: readonly PunchReportItem[], opts: PunchReportOptions): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(opts.title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const usable = PAGE.w - MARGIN * 2;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.4, 0.42, 0.45);
  const border = rgb(0.8, 0.82, 0.85);

  let page: PDFPage = doc.addPage([PAGE.w, PAGE.h]);
  let y = PAGE.h - MARGIN;
  const text = (s: string, x: number, at: number, f: PDFFont = font, size = FONT, color = ink) => page.drawText(safe(f, s), { x, y: at, size, font: f, color });

  text(opts.title, MARGIN, y - 16, bold, 18);
  y -= 26;
  if (opts.subtitle) {
    text(opts.subtitle, MARGIN, y - 10, font, 9.5, muted);
    y -= 16;
  }
  for (const note of opts.notes ?? []) {
    text(note, MARGIN, y - 10, font, 9.5, muted);
    y -= 14;
  }
  page.drawLine({ start: { x: MARGIN, y: y - 4 }, end: { x: PAGE.w - MARGIN, y: y - 4 }, thickness: 1, color: rgb(0.86, 0.15, 0.15) });
  y -= 16;

  if (!items.length) text('No items.', MARGIN, y - 12, font, 10, muted);

  for (const item of items) {
    const r = item.row;
    const snap = await embed(doc, item.snapshot);
    const photos = (await Promise.all((item.photos ?? []).map((p) => embed(doc, p)))).filter((p): p is PDFImage => !!p);
    const facts: [string, string][] = [
      ['Trade', r.trade],
      ['Assigned to', r.assignee],
      ['Due', r.due && opts.formatDate ? opts.formatDate(r.due) : r.due],
      ['Location', r.location],
      // The sheet's label (A-101) says where it is; the page number only when the page has none.
      r.sheet ? ['Sheet', r.sheet] : ['Page', String(r.page)],
    ];
    const factsWidth = snap ? usable - SNAPSHOT.w - GAP : usable;
    // The comment, then the replies under it, each "author: text".
    const said = [r.comment, ...(r.replies ?? []).map((x) => (x.author ? `${x.author}: ${x.text}` : x.text))].filter(Boolean).join('\n');
    const comment = said ? wrap(font, safe(font, said), factsWidth - 8, FONT) : [];
    const factLines = facts.filter(([, v]) => v).length;
    const textH = factLines * LINE + (comment.length ? 6 + comment.length * LINE : 0);
    const bodyH = Math.max(textH, snap ? fit(snap, SNAPSHOT).height : 0);
    const perRow = Math.max(1, Math.floor((usable + GAP / 2) / (THUMB.w + GAP / 2)));
    const photoRows = Math.ceil(photos.length / perRow);
    const headerH = 20;
    const cardH = headerH + 8 + bodyH + (photoRows ? 8 + photoRows * (THUMB.h + 6) : 0) + 8;
    // A card starts on a new page when it does not fit (one taller than a page is cut at the bottom).
    if (y - cardH < MARGIN && y < PAGE.h - MARGIN - 1) {
      page = doc.addPage([PAGE.w, PAGE.h]);
      y = PAGE.h - MARGIN;
    }
    const top = y;
    page.drawRectangle({ x: MARGIN, y: top - headerH, width: usable, height: headerH, color: rgb(0.95, 0.96, 0.97) });
    text(`${r.number || PUNCH_KINDS[r.kind].subject}`, MARGIN + 6, top - 14, bold, 11);
    const kindLabel = PUNCH_KINDS[r.kind].subject;
    text(kindLabel, MARGIN + 12 + bold.widthOfTextAtSize(safe(bold, r.number || kindLabel), 11), top - 14, font, 8.5, muted);
    if (r.status) {
      const label = safe(bold, r.status);
      const w = bold.widthOfTextAtSize(label, 8.5) + 12;
      page.drawRectangle({ x: PAGE.w - MARGIN - w - 6, y: top - headerH + 4, width: w, height: headerH - 8, color: hex(item.statusColor) });
      page.drawText(label, { x: PAGE.w - MARGIN - w, y: top - 13.5, size: 8.5, font: bold, color: rgb(1, 1, 1) });
    }
    let ty = top - headerH - 8;
    for (const [k, v] of facts) {
      if (!v) continue;
      text(`${k}:`, MARGIN + 4, ty - 9, bold);
      const value = wrap(font, safe(font, v), factsWidth - 78, FONT)[0] ?? '';
      text(value, MARGIN + 74, ty - 9);
      ty -= LINE;
    }
    if (comment.length) {
      ty -= 6;
      for (const line of comment) {
        text(line, MARGIN + 4, ty - 9);
        ty -= LINE;
      }
    }
    if (snap) {
      const size = fit(snap, SNAPSHOT);
      const x = PAGE.w - MARGIN - size.width;
      const sy = top - headerH - 8 - size.height;
      page.drawImage(snap, { x, y: sy, ...size });
      page.drawRectangle({ x, y: sy, ...size, borderColor: border, borderWidth: 0.5 });
    }
    let py = top - headerH - 8 - bodyH - 8;
    photos.forEach((img, i) => {
      const col = i % perRow;
      if (i && !col) py -= THUMB.h + 6;
      const size = fit(img, THUMB);
      const x = MARGIN + col * (THUMB.w + GAP / 2) + (THUMB.w - size.width) / 2;
      page.drawImage(img, { x, y: py - THUMB.h + (THUMB.h - size.height) / 2, ...size });
    });
    y = top - cardH;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE.w - MARGIN, y }, thickness: 0.5, color: border });
    y -= GAP;
  }

  const count = doc.getPageCount();
  for (let i = 0; i < count; i++) {
    const p = doc.getPage(i);
    const footer = safe(font, `${opts.title} - page ${i + 1} of ${count}`);
    p.drawText(footer, { x: PAGE.w - MARGIN - font.widthOfTextAtSize(footer, 7.5), y: MARGIN - 20, size: 7.5, font, color: muted });
  }
  return doc.save();
}
