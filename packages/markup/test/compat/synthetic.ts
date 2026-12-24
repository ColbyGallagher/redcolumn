// Synthetic stand-ins for the Revu-made fixtures no one has exported yet (see revu-fixtures.md):
// text markup, file attachments, stamps and pop-ups. Built by code, never copied from Revu or any
// other tool, laid out as the PDF specification (ISO 32000) and the XFDF specification (ISO 19444-1)
// describe them and as Revu writes them (16-letter /NM names, a /Subj on every markup, pop-ups and
// replies as their own annotations). The manifest marks them `synthetic`, so a cell they alone
// cover reads Partial, never Supported. All names and text are made up.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFName, PDFRef, PDFString, StandardFonts, type PDFDict, type PDFFont, type PDFPage } from 'pdf-lib';

const AUTHOR = 'Site Reviewer';
const DATE = 'D:20260105093000Z';
const PAGE = { w: 612, h: 792 };

/** A name as Revu gives one: 16 capital letters, here from a counter so every build is the same. */
function revuName(n: number): string {
  let s = '';
  for (let i = 0; i < 16; i++) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

type Quad = [number, number, number, number, number, number, number, number];

interface TextMark {
  subtype: 'Highlight' | 'Underline' | 'StrikeOut' | 'Squiggly';
  xfdf: string;
  color: [number, number, number];
  opacity: number;
  quads: Quad[];
  comment: string;
}

const hex = (c: readonly number[]) => '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
const rectOfQuads = (qs: readonly Quad[]) => {
  const xs = qs.flatMap((q) => [q[0], q[2], q[4], q[6]]);
  const ys = qs.flatMap((q) => [q[1], q[3], q[5], q[7]]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/** The quad over `word` in a line of text drawn at (x, y): top left, top right, bottom left, bottom right. */
function quadOver(font: PDFFont, size: number, line: string, word: string, x: number, y: number): Quad {
  const at = line.indexOf(word);
  if (at < 0) throw new Error(`"${word}" is not in "${line}"`);
  const x0 = x + font.widthOfTextAtSize(line.slice(0, at), size);
  const x1 = x0 + font.widthOfTextAtSize(word, size);
  const top = y + font.heightAtSize(size, { descender: false });
  const bottom = y - size * 0.22;
  return [x0, top, x1, top, x0, bottom, x1, bottom];
}

/** A markup's normal appearance: what it draws over each quad, in its colour. */
function textMarkAppearance(doc: PDFDocument, m: TextMark): PDFRef {
  const [r, g, b] = m.color.map(fmt);
  const ops: string[] = [];
  for (const q of m.quads) {
    const [x0, top, x1, , , bottom] = q;
    const h = top - bottom;
    if (m.subtype === 'Highlight') ops.push(`${r} ${g} ${b} rg ${fmt(x0)} ${fmt(bottom)} ${fmt(x1 - x0)} ${fmt(h)} re f`);
    else if (m.subtype === 'Underline') ops.push(`${r} ${g} ${b} RG 1 w ${fmt(x0)} ${fmt(bottom + 1)} m ${fmt(x1)} ${fmt(bottom + 1)} l S`);
    else if (m.subtype === 'StrikeOut') ops.push(`${r} ${g} ${b} RG 1 w ${fmt(x0)} ${fmt(bottom + h / 2)} m ${fmt(x1)} ${fmt(bottom + h / 2)} l S`);
    else {
      const pts: string[] = [];
      for (let x = x0, up = false; x <= x1; x += 2, up = !up) pts.push(`${fmt(x)} ${fmt(bottom + (up ? 2 : 0))} ${pts.length ? 'l' : 'm'}`);
      ops.push(`${r} ${g} ${b} RG 0.7 w ${pts.join(' ')} S`);
    }
  }
  const [x0, y0, x1, y1] = rectOfQuads(m.quads);
  const gs = doc.context.obj({ Type: 'ExtGState', CA: m.opacity, ca: m.opacity, ...(m.subtype === 'Highlight' ? { BM: 'Multiply' } : {}) });
  const stream = doc.context.stream(`/G0 gs ${ops.join(' ')}`, { Type: 'XObject', Subtype: 'Form', BBox: [x0, y0, x1, y1], Resources: { ExtGState: { G0: gs } } });
  return doc.context.register(stream);
}

/** A markup's pop-up (its own annotation, closed or open, as Revu writes them) and its place on the page. */
function addPopup(doc: PDFDocument, page: PDFPage, parent: PDFRef, rect: number[], open: boolean): PDFRef {
  const popup = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: rect, Parent: parent, Open: open, F: 28 }));
  page.node.addAnnot(popup);
  return popup;
}

function addAnnot(doc: PDFDocument, page: PDFPage, dict: Record<string, unknown>): PDFRef {
  const ref = doc.context.register(doc.context.obj(dict as never));
  page.node.addAnnot(ref);
  return ref;
}

const text = (s: string) => PDFString.of(s);

/** Two lines of real text with a highlight, underline, strikeout and squiggly on its words, one highlight across both lines. */
async function textMarkupPdf(): Promise<{ pdf: Uint8Array; marks: (TextMark & { name: string })[]; reply: { name: string; to: string; text: string } }> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([PAGE.w, PAGE.h]);
  const size = 14;
  const lines = ['The north wall needs a second coat of primer before the', 'finish is applied, and the trim colour is still to be agreed.'];
  const at = [
    [72, 700],
    [72, 680],
  ] as const;
  lines.forEach((l, i) => page.drawText(l, { x: at[i]![0], y: at[i]![1], size, font }));
  const q = (line: number, word: string) => quadOver(font, size, lines[line]!, word, at[line]![0], at[line]![1]);
  const marks: TextMark[] = [
    { subtype: 'Highlight', xfdf: 'highlight', color: [1, 1, 0], opacity: 0.5, quads: [q(0, 'north wall')], comment: 'Which wall?' },
    { subtype: 'Underline', xfdf: 'underline', color: [0, 0, 1], opacity: 1, quads: [q(0, 'second coat')], comment: 'Two coats in the spec' },
    { subtype: 'StrikeOut', xfdf: 'strikeout', color: [1, 0, 0], opacity: 0.8, quads: [q(1, 'still to be agreed')], comment: 'Agreed at the last meeting' },
    { subtype: 'Squiggly', xfdf: 'squiggly', color: [0, 0.6, 0], opacity: 1, quads: [q(1, 'trim colour')], comment: 'Check the schedule' },
    // Across two lines: one quad on each.
    { subtype: 'Highlight', xfdf: 'highlight', color: [1, 0.6, 0], opacity: 0.4, quads: [q(0, 'primer before the'), q(1, 'finish')], comment: 'Primer type?' },
  ];
  const named = marks.map((m, i) => ({ ...m, name: revuName(1000 + i) }));
  const refs: PDFRef[] = [];
  for (const m of named) {
    const rect = rectOfQuads(m.quads);
    const ref = addAnnot(doc, page, {
      Type: 'Annot',
      Subtype: m.subtype,
      Rect: rect,
      QuadPoints: m.quads.flat(),
      C: m.color,
      CA: m.opacity,
      T: text(AUTHOR),
      Subj: text(m.subtype === 'StrikeOut' ? 'Strikeout' : m.subtype),
      Contents: text(m.comment),
      NM: text(m.name),
      CreationDate: text(DATE),
      M: text(DATE),
      F: 4,
      AP: { N: textMarkAppearance(doc, m) },
    });
    const popup = addPopup(doc, page, ref, [rect[2]!, rect[3]! - 80, rect[2]! + 180, rect[3]!], false);
    (doc.context.lookup(ref) as PDFDict).set(PDFName.of('Popup'), popup);
    refs.push(ref);
  }
  // A reply to the first highlight, as its own note pointing at it.
  const reply = { name: revuName(2000), to: named[0]!.name, text: 'The one on gridline 3' };
  addAnnot(doc, page, { Type: 'Annot', Subtype: 'Text', Rect: [72, 710, 90, 728], IRT: refs[0]!, RT: 'R', T: text('Site Lead'), Contents: text(reply.text), NM: text(reply.name), M: text(DATE), F: 28, Name: 'Comment' });
  return { pdf: await doc.save({ useObjectStreams: false }), marks: named, reply };
}

/** The same markups as XFDF, as ISO 19444-1 lays them out: `coords` quads, a nested pop-up, the reply by `inreplyto`. */
function textMarkupXfdf(marks: readonly (TextMark & { name: string })[], reply: { name: string; to: string; text: string }): string {
  const rows = marks.map((m) => {
    const rect = rectOfQuads(m.quads);
    const attrs = `page="0" rect="${rect.map(fmt).join(',')}" color="${hex(m.color)}" opacity="${fmt(m.opacity)}" title="${AUTHOR}" subject="${m.subtype === 'StrikeOut' ? 'Strikeout' : m.subtype}" name="${m.name}" creationdate="${DATE}" date="${DATE}" flags="print" coords="${m.quads.flat().map(fmt).join(',')}"`;
    return `<${m.xfdf} ${attrs}><contents>${m.comment}</contents><popup page="0" flags="print,nozoom,norotate" open="no" rect="${[rect[2]!, rect[3]! - 80, rect[2]! + 180, rect[3]!].map(fmt).join(',')}"/></${m.xfdf}>`;
  });
  rows.push(`<text page="0" rect="72,710,90,728" title="Site Lead" name="${reply.name}" date="${DATE}" flags="print,nozoom,norotate" inreplyto="${reply.to}" replyType="reply" icon="Comment"><contents>${reply.text}</contents></text>`);
  return xfdf(rows, 'synthetic-text-markup.pdf');
}

const xfdf = (rows: readonly string[], file: string) =>
  ['<?xml version="1.0" encoding="UTF-8"?>', '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">', '<annots>', ...rows, '</annots>', `<f href="${file}"/>`, '</xfdf>', ''].join('\n');

/** A small one-page PDF, to attach. */
async function tinyPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([200, 100]).drawText('Attached sheet', { x: 20, y: 50, size: 12, font });
  return doc.save({ useObjectStreams: false });
}

interface Attached {
  name: string;
  file: string;
  mime: string;
  bytes: Uint8Array;
  icon: 'Paperclip' | 'Tag';
  rect: number[];
  comment: string;
}

async function attachments(): Promise<Attached[]> {
  return [
    { name: revuName(3000), file: 'notes.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Door 4 swings the other way.\n'), icon: 'Paperclip', rect: [100, 600, 107, 617], comment: 'Site notes' },
    { name: revuName(3001), file: 'sheet.pdf', mime: 'application/pdf', bytes: await tinyPdf(), icon: 'Tag', rect: [200, 600, 217, 613], comment: 'Marked-up sheet' },
  ];
}

/** Two File Attachment markups (a text file and a PDF, different icons) and a file attached to the whole document. */
async function attachmentsPdf(files: readonly Attached[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([PAGE.w, PAGE.h]);
  const embedded = (f: { file: string; mime: string; bytes: Uint8Array }) =>
    doc.context.register(
      doc.context.obj({
        Type: 'Filespec',
        F: text(f.file),
        UF: text(f.file),
        EF: { F: doc.context.register(doc.context.stream(f.bytes, { Type: 'EmbeddedFile', Subtype: PDFName.of(f.mime), Params: { Size: f.bytes.length, ModDate: text(DATE) } })) },
      }),
    );
  for (const f of files) {
    const [x0, y0, x1, y1] = f.rect as [number, number, number, number];
    const look = doc.context.register(doc.context.stream(`0 0 1 RG 1 w 1 1 ${fmt(x1 - x0 - 2)} ${fmt(y1 - y0 - 2)} re S`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, x1 - x0, y1 - y0] }));
    const ref = addAnnot(doc, page, { Type: 'Annot', Subtype: 'FileAttachment', Rect: f.rect, FS: embedded(f), Name: f.icon, C: [0, 0, 1], T: text(AUTHOR), Subj: text('File Attachment'), Contents: text(f.comment), NM: text(f.name), CreationDate: text(DATE), M: text(DATE), F: 4, AP: { N: look } });
    const popup = addPopup(doc, page, ref, [x1, y1 - 80, x1 + 180, y1], false);
    (doc.context.lookup(ref) as PDFDict).set(PDFName.of('Popup'), popup);
  }
  // Attached to the document, not to a markup (the Attachments tab): it must be kept by a save.
  const whole = { file: 'specification.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Section 09 91 00: painting.\n') };
  doc.catalog.set(PDFName.of('Names'), doc.context.obj({ EmbeddedFiles: { Names: [text(whole.file), embedded(whole)] } }));
  return doc.save({ useObjectStreams: false });
}

/** The attachments as XFDF: the file in a `data` element, hex, as the XFDF specification has it. */
function attachmentsXfdf(files: readonly Attached[]): string {
  return xfdf(
    files.map(
      (f) =>
        `<fileattachment page="0" rect="${f.rect.map(fmt).join(',')}" color="#0000FF" title="${AUTHOR}" subject="File Attachment" name="${f.name}" creationdate="${DATE}" date="${DATE}" flags="print" icon="${f.icon}" file="${f.file}" mimetype="${f.mime}"><contents>${f.comment}</contents><data MODE="raw" encoding="hex" length="${f.bytes.length}">${Buffer.from(f.bytes).toString('hex').toUpperCase()}</data></fileattachment>`,
    ),
    'synthetic-attachments.pdf',
  );
}

/** Stamps as XFDF: two built-in text stamps by icon, one turned a quarter, one at half opacity. */
function stampsXfdf(): string {
  const stamps = [
    { icon: 'Approved', rect: [72, 600, 222, 640], rotation: 0, opacity: 1, color: '#008000', comment: 'Approved as noted' },
    { icon: 'Draft', rect: [300, 600, 450, 640], rotation: 0, opacity: 0.5, color: '#FF0000', comment: 'Not for construction' },
    { icon: 'Approved', rect: [72, 400, 112, 550], rotation: 90, opacity: 1, color: '#008000', comment: 'Turned' },
  ];
  return xfdf(
    stamps.map(
      (s, i) =>
        `<stamp page="0" rect="${s.rect.map(fmt).join(',')}" color="${s.color}" opacity="${fmt(s.opacity)}" title="${AUTHOR}" subject="${s.icon}" name="${revuName(4000 + i)}" creationdate="${DATE}" date="${DATE}" flags="print" icon="${s.icon}"${s.rotation ? ` rotation="${s.rotation}"` : ''}><contents>${s.comment}</contents></stamp>`,
    ),
    'synthetic-stamps.pdf',
  );
}

/** Five markups each with a comment and a pop-up: three open, one moved away from its markup, one resized; a reply on one. */
function popupsXfdf(): string {
  const common = (i: number, rect: number[]) => `page="0" rect="${rect.map(fmt).join(',')}" title="${AUTHOR}" name="${revuName(5000 + i)}" creationdate="${DATE}" date="${DATE}" flags="print"`;
  const popup = (rect: number[], open: boolean) => `<popup page="0" flags="print,nozoom,norotate" open="${open ? 'yes' : 'no'}" rect="${rect.map(fmt).join(',')}"/>`;
  const rows = [
    `<polygon ${common(0, [72, 600, 172, 680])} color="#FF0000" width="2" subject="Cloud" style="cloudy" intensity="1"><contents>Missing dimension</contents><vertices>72,600;172,600;172,680;72,680</vertices>${popup([180, 600, 360, 680], true)}</polygon>`,
    `<square ${common(1, [200, 600, 300, 660])} color="#0000FF" width="1" subject="Rectangle"><contents>Clash with duct</contents>${popup([420, 300, 600, 380], true)}</square>`,
    `<text ${common(2, [320, 600, 338, 618])} color="#FFFF00" subject="Note" icon="Comment"><contents>See detail 5</contents>${popup([340, 540, 520, 618], false)}</text>`,
    `<freetext ${common(3, [72, 450, 252, 500])} color="#FF0000" width="1" subject="Callout" intent="FreeTextCallout" callout="300,420,260,470,252,470"><contents>Confirm the lintel size</contents><defaultappearance>/Helv 10 Tf 1 0 0 rg</defaultappearance>${popup([260, 450, 560, 560], true)}</freetext>`,
    `<line ${common(4, [72, 300, 272, 320])} color="#000000" width="1.5" subject="Line" start="72,300" end="272,320"><contents>Set-out line</contents>${popup([280, 300, 460, 380], false)}</line>`,
    `<text page="0" rect="200,600,218,618" title="Site Lead" name="${revuName(5100)}" date="${DATE}" flags="print,nozoom,norotate" inreplyto="${revuName(5001)}" replyType="reply" icon="Comment"><contents>Moved the duct</contents></text>`,
  ];
  return xfdf(rows, 'synthetic-popups.pdf');
}

/** Writes every synthetic fixture into `dir`, under the names manifest.json gives them. */
export async function buildSyntheticFixtures(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const t = await textMarkupPdf();
  writeFileSync(join(dir, 'synthetic-text-markup.pdf'), t.pdf);
  writeFileSync(join(dir, 'synthetic-text-markup.xfdf'), textMarkupXfdf(t.marks, t.reply));
  const files = await attachments();
  writeFileSync(join(dir, 'synthetic-attachments.pdf'), await attachmentsPdf(files));
  writeFileSync(join(dir, 'synthetic-attachments.xfdf'), attachmentsXfdf(files));
  writeFileSync(join(dir, 'synthetic-stamps.xfdf'), stampsXfdf());
  writeFileSync(join(dir, 'synthetic-popups.xfdf'), popupsXfdf());
}
