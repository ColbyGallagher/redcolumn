import { PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, type PDFFont, type PDFPage, type PDFRef } from 'pdf-lib';
import { isDynamicFieldName, stampAspect, stampColor, stampLayout, stampTick, type StampContent, type StampDef, type StampField, type StampLineKind } from './stamp';
import { sanitizeStampDef } from './stampLibrary';
import { base64ToBytes } from './vectorPicture';

/**
 * Writes one stamp as a stamp PDF in Bluebeam Revu's layout: one page the size of the stamp, its
 * frame or picture in the page content, its text in FreeText annotations (with `&[Date]`-style
 * fields), and its fields as form fields. Revu's Import Stamp and Acrobat's custom stamps can use it.
 * The stamp's own definition goes in the page's /PieceInfo too, so RedColumn reads it back exactly.
 */

/** The application data key in /PieceInfo (PDF 32000 §14.5), which other viewers ignore. */
export const STAMP_PIECE_KEY = 'RedColumn';

/** Height of a written stamp, in points (one inch). */
const STAMP_HEIGHT = 72;

/** Our dynamic fields (`{Date}`) as Revu's (`&[Date]`): the inverse of `revuFields`. */
const REVU_CODES: Record<string, string> = { user: 'User', date: 'Date', time: 'Time', file: 'File', page: 'Page', path: 'Path', dd: 'dd', mm: 'mm', yyyy: 'yyyy' };

/** Sample values, to size the boxes the dynamic fields are filled in to. */
const SAMPLES: Record<string, string> = { user: 'Firstname Lastname', date: '00/00/0000', time: '00:00', file: 'Drawing.pdf', page: 'A-101', path: '', dd: '00', mm: '00', yyyy: '0000' };

const toRevu = (s: string) => s.replace(/\{([A-Za-z]{2,4})\}/g, (all, name: string) => (REVU_CODES[name.toLowerCase()] ? `&[${REVU_CODES[name.toLowerCase()]}]` : all));
const withSamples = (s: string) => s.replace(/\{([A-Za-z]{2,4})\}/g, (all, name: string) => SAMPLES[name.toLowerCase()] ?? all);

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();
const rgbOf = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? [parseInt(m[1]!, 16) / 255, parseInt(m[2]!, 16) / 255, parseInt(m[3]!, 16) / 255] : [0, 0, 0];
};

/** Text with the characters a standard font cannot draw left out. */
function safe(font: PDFFont, s: string): string {
  const set = new Set(font.getCharacterSet());
  return [...s].filter((c) => set.has(c.codePointAt(0)!)).join('');
}

/** A string for a content stream, `(...)` with only `(`, `)` and `\` escaped (others in octal), as Revu writes it. */
function literal(font: PDFFont, s: string): string {
  const hex = font.encodeText(safe(font, s)).asString();
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const b = parseInt(hex.slice(i, i + 2), 16);
    const c = String.fromCharCode(b);
    out += c === '(' || c === ')' || c === '\\' ? `\\${c}` : b >= 0x20 && b < 0x7f ? c : `\\${b.toString(8).padStart(3, '0')}`;
  }
  return `(${out})`;
}

/** A piece of a line: words, or one of the stamp's own fields. */
interface Segment {
  text: string;
  field?: StampField;
}

/** The fields a stamp's wording can name as `{Label}`: its own, not named like a dynamic field, the first of a name. */
function fieldsByLabel(fields: readonly StampField[]): Map<string, StampField> {
  const out = new Map<string, StampField>();
  for (const f of fields) {
    const key = f.label.trim().toLowerCase();
    if (key && !isDynamicFieldName(f.label) && !out.has(key)) out.set(key, f);
  }
  return out;
}

/** Text split into words and the fields it names; words are trimmed, empty ones dropped. */
function segments(text: string, byLabel: Map<string, StampField>, used: Set<string>): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  const words = (s: string) => {
    if (s.trim()) out.push({ text: s.trim() });
  };
  for (const m of text.matchAll(/\{([^{}]{1,256})\}/g)) {
    const f = byLabel.get(m[1]!.trim().toLowerCase());
    if (!f) continue;
    words(text.slice(at, m.index));
    out.push({ text: m[0], field: f });
    used.add(f.id);
    at = m.index! + m[0].length;
  }
  words(text.slice(at));
  return out;
}

/** What a segment is measured as: words with sample values, a field as its value or a blank. */
function shown(seg: Segment): string {
  if (!seg.field) return withSamples(seg.text);
  const f = seg.field;
  const value = f.kind === 'choice' ? f.value || [...(f.options ?? [])].map((o) => o.label).sort((a, b) => b.length - a.length)[0] || '' : withSamples(f.value ?? '');
  return value.length >= 8 ? value : value.padEnd(8, '_');
}

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
  italic: PDFFont;
  boldItalic: PDFFont;
  refs: Map<PDFFont, string>;
}

const fontFor = (fonts: Fonts, bold: boolean, italic: boolean) => (bold ? (italic ? fonts.boldItalic : fonts.bold) : italic ? fonts.italic : fonts.regular);

interface Placed {
  /** Left, top, width and height, y down from the top of the stamp. */
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  color: string;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
}

/**
 * A FreeText annotation as Revu writes a stamp's text: rich text, a default style (its alignment
 * and colour), and an appearance stream drawing the text in a standard font.
 */
function freeText(doc: PDFDocument, fonts: Fonts, pageH: number, text: string, p: Placed): PDFRef {
  const font = fontFor(fonts, p.bold, p.italic);
  const fontName = fonts.refs.get(font)!;
  const [r, g, b] = rgbOf(p.color);
  const revu = toRevu(text);
  const width = font.widthOfTextAtSize(safe(font, revu), p.size);
  const tx = p.align === 'left' ? 0 : p.align === 'right' ? p.w - width : (p.w - width) / 2;
  const ty = p.h / 2 - p.size * 0.35;
  const ap = doc.context.stream(`/Tx BMC q BT ${fmt(r)} ${fmt(g)} ${fmt(b)} rg /${fontName} ${fmt(p.size)} Tf ${fmt(tx)} ${fmt(ty)} Td ${literal(font, revu)} Tj ET Q EMC`, {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, p.w, p.h],
    Resources: { Font: { [fontName]: font.ref } },
  });
  const style = `font: ${p.bold ? 'bold ' : ''}${p.italic ? 'italic ' : ''}Helvetica ${fmt(p.size)}pt; text-align:${p.align}; color:${p.color}`;
  const rich = `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:APIVersion="Acrobat:11.0.0" xfa:spec="2.0.2" style="${escapeXml(style)}"><p dir="ltr">${escapeXml(revu)}</p></body>`;
  return doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'FreeText',
      Rect: [p.x, pageH - p.y - p.h, p.x + p.w, pageH - p.y].map((n) => Math.round(n * 1000) / 1000),
      F: 4,
      Contents: PDFHexString.fromText(revu),
      DA: PDFString.of(`/${fontName} ${fmt(p.size)} Tf ${fmt(r)} ${fmt(g)} ${fmt(b)} rg`),
      DS: PDFString.of(style),
      RC: PDFHexString.fromText(rich),
      BS: { W: 0 },
      Border: [0, 0, 0],
      AP: { N: doc.context.register(ap) },
    }),
  );
}

/** Form field names cannot hold dots (they join a field to its parents). */
const formName = (id: string) => id.replace(/\./g, '_').slice(0, 256) || 'Field';

/**
 * One of the stamp's fields as a form field's widget: a text field, a combo box for a text field
 * with choices (one you can type in when `editable`), or a combo box of a list of boxes' labels.
 * A field placed twice gets a second widget of the same form field.
 */
function widget(doc: PDFDocument, page: PDFPage, fonts: Fonts, f: StampField, p: Placed, made: Map<string, string>) {
  const form = doc.getForm();
  const font = fontFor(fonts, p.bold, p.italic);
  const [r, g, b] = rgbOf(p.color);
  const box = { x: p.x, y: page.getHeight() - p.y - p.h, width: p.w, height: p.h, font, textColor: undefined, backgroundColor: undefined, borderColor: undefined, borderWidth: 0 };
  let name = made.get(f.id);
  const fresh = !name;
  if (!name) {
    const taken = new Set(made.values());
    const base = formName(f.id);
    name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    made.set(f.id, name);
  }
  const options = f.kind === 'choice' ? (f.options ?? []).map((o) => safe(font, o.label)).filter((o) => o.trim()) : (f.choices ?? []).map((c) => safe(font, toRevu(c))).filter((c) => c.trim());
  const value = safe(font, f.kind === 'choice' ? (f.value ?? '') : toRevu(f.value ?? ''));
  // Its font (named as in the form's resources), size and colour.
  const da = `/${fonts.refs.get(font)} ${fmt(p.size)} Tf ${fmt(r)} ${fmt(g)} ${fmt(b)} rg`;
  if (options.length) {
    const dd = fresh ? form.createDropdown(name) : form.getDropdown(name);
    if (fresh) {
      dd.acroField.setDefaultAppearance(da);
      dd.setOptions([...new Set(options)]);
      if (f.kind === 'text' && f.editable) dd.enableEditing();
      if (value && (options.includes(value) || dd.isEditable())) dd.select(value);
      dd.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(f.label.trim()));
    }
    dd.addToPage(page, box);
    // Placing it names the font as pdf-lib does: put back the name in the form's resources.
    dd.acroField.setDefaultAppearance(da);
  } else {
    const tf = fresh ? form.createTextField(name) : form.getTextField(name);
    if (fresh) {
      tf.acroField.setDefaultAppearance(da);
      if (value) tf.setText(value);
      tf.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(f.label.trim()));
    }
    tf.addToPage(page, box);
    tf.acroField.setDefaultAppearance(da);
  }
}

/**
 * Words and fields across one line: each a FreeText annotation or a widget, left to right with a
 * space between, from `left`. A line of words alone takes the whole `p` box.
 */
function placeLine(doc: PDFDocument, page: PDFPage, fonts: Fonts, segs: Segment[], left: number, p: Placed, made: Map<string, string>, annots: PDFRef[]) {
  const font = fontFor(fonts, p.bold, p.italic);
  if (segs.length === 1 && !segs[0]!.field) {
    annots.push(freeText(doc, fonts, page.getHeight(), segs[0]!.text, p));
    return;
  }
  const space = font.widthOfTextAtSize(' ', p.size);
  let x = left;
  for (const seg of segs) {
    const w = font.widthOfTextAtSize(safe(font, shown(seg)), p.size) + (seg.field ? p.size * 0.4 : 0);
    const at = { ...p, x, w, align: 'left' as const };
    if (seg.field) widget(doc, page, fonts, seg.field, at, made);
    else annots.push(freeText(doc, fonts, page.getHeight(), seg.text, at));
    x += w + space;
  }
}

/** The path of a frame with rounded corners (y down), as the stamp is drawn on screen. */
function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  const k = r * (1 - 0.5523);
  const [x0, y0, x1, y1] = [x, y, x + w, y + h];
  return [
    `${fmt(x0 + r)} ${fmt(y0)} m`,
    `${fmt(x1 - r)} ${fmt(y0)} l`,
    `${fmt(x1 - k)} ${fmt(y0)} ${fmt(x1)} ${fmt(y0 + k)} ${fmt(x1)} ${fmt(y0 + r)} c`,
    `${fmt(x1)} ${fmt(y1 - r)} l`,
    `${fmt(x1)} ${fmt(y1 - k)} ${fmt(x1 - k)} ${fmt(y1)} ${fmt(x1 - r)} ${fmt(y1)} c`,
    `${fmt(x0 + r)} ${fmt(y1)} l`,
    `${fmt(x0 + k)} ${fmt(y1)} ${fmt(x0)} ${fmt(y1 - k)} ${fmt(x0)} ${fmt(y1 - r)} c`,
    `${fmt(x0)} ${fmt(y0 + r)} l`,
    `${fmt(x0)} ${fmt(y0 + k)} ${fmt(x0 + k)} ${fmt(y0)} ${fmt(x0 + r)} ${fmt(y0)} c`,
    'h S',
  ].join(' ');
}

/** A text stamp's rows: its wording (split at its fields), then the fields it does not name, as the stamp lists them. */
function textRows(def: StampDef): { segs: Segment[]; kind: StampLineKind }[] {
  const fields = (def.fields ?? []).filter((f) => f.label.trim());
  const byLabel = fieldsByLabel(fields);
  const used = new Set<string>();
  const rows: { segs: Segment[]; kind: StampLineKind }[] = [];
  for (const line of def.lines) {
    const segs = segments(line, byLabel, used);
    if (segs.length) rows.push({ segs, kind: 'line' });
  }
  for (const f of fields) {
    if (used.has(f.id)) continue;
    if (f.kind === 'choice') {
      for (const o of f.options ?? []) if (o.label.trim()) rows.push({ segs: [{ text: o.label.trim() }], kind: f.value === o.label ? 'ticked' : 'box' });
    } else rows.push({ segs: [{ text: `${f.label.trim()}:` }, { text: `{${f.label.trim()}}`, field: f }], kind: 'field' });
  }
  return rows;
}

/**
 * A stamp as a one-page stamp PDF, in the layout Revu's stamps have and `parseStampPdf` reads.
 * Throws when the stamp does not pass the checks a stamp read from a file must pass.
 */
export async function stampToPdf(input: StampDef): Promise<Uint8Array> {
  const def = sanitizeStampDef(input);
  if (!def) throw new Error('This stamp cannot be written to a PDF.');
  const doc = await PDFDocument.create();
  doc.setTitle(def.name);
  doc.setCreator('RedColumn');
  const [regular, bold, italic, boldItalic] = await Promise.all([doc.embedFont(StandardFonts.Helvetica), doc.embedFont(StandardFonts.HelveticaBold), doc.embedFont(StandardFonts.HelveticaOblique), doc.embedFont(StandardFonts.HelveticaBoldOblique)]);
  const fonts: Fonts = {
    regular,
    bold,
    italic,
    boldItalic,
    refs: new Map([
      [regular, 'Helv'],
      [bold, 'HelvBold'],
      [italic, 'HelvOblique'],
      [boldItalic, 'HelvBoldOblique'],
    ]),
  };
  const measure = (s: string, b: boolean) => (b ? bold : regular).widthOfTextAtSize(safe(b ? bold : regular, s), 1);
  const annots: PDFRef[] = [];
  const made = new Map<string, string>();
  const ops: string[] = [];
  let page: PDFPage;

  if (def.art) {
    const H = STAMP_HEIGHT;
    const W = H * def.art.aspect;
    page = doc.addPage([W, H]);
    const bytes = base64ToBytes(def.art.image.slice(def.art.image.indexOf(',') + 1));
    const image = /^data:image\/png/i.test(def.art.image) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    page.node.setXObject(PDFName.of('Im0'), image.ref);
    ops.push('q', `${fmt(W)} 0 0 ${fmt(H)} 0 0 cm`, '/Im0 Do', 'Q');
    // Each text in its box, placed by fractions of the stamp's.
    const byLabel = fieldsByLabel((def.fields ?? []).filter((f) => f.label.trim()));
    for (const t of def.art.texts) {
      const segs = segments(t.text, byLabel, new Set());
      if (!segs.length) continue;
      const p: Placed = { x: t.x * W, y: t.y * H, w: t.w * W, h: t.h * H, size: t.size * H, color: t.color, bold: t.bold, italic: t.italic, align: t.align };
      const font = fontFor(fonts, t.bold, t.italic);
      const total = segs.reduce((n, s, i) => n + font.widthOfTextAtSize(safe(font, shown(s)), p.size) + (s.field ? p.size * 0.4 : 0) + (i ? font.widthOfTextAtSize(' ', p.size) : 0), 0);
      const left = t.align === 'left' ? p.x : t.align === 'right' ? p.x + p.w - total : p.x + (p.w - total) / 2;
      placeLine(doc, page, fonts, segs, left, p, made, annots);
    }
  } else {
    const rows = textRows(def);
    const display = rows.map((r) => r.segs.map(shown).join(' '));
    const content: StampContent = { lines: display, frame: def.frame, kinds: rows.map((r) => r.kind) };
    const H = STAMP_HEIGHT;
    const W = H * stampAspect(content);
    page = doc.addPage([W, H]);
    const color = stampColor(def);
    const [r, g, b] = rgbOf(color);
    const lines = stampLayout({ x: 0, y: 0, w: W, h: H }, content, measure);
    if (def.frame !== 'none') {
      const lw = H * 0.03;
      ops.push(`${fmt(lw)} w`);
      ops.push(def.frame === 'rounded' ? roundedRect(lw / 2, lw / 2, W - lw, H - lw, Math.min(W, H) * 0.18) : `${fmt(lw / 2)} ${fmt(lw / 2)} ${fmt(W - lw)} ${fmt(H - lw)} re S`);
    }
    lines.forEach((line, i) => {
      const row = rows[i]!;
      if (line.box) {
        const { box } = line;
        ops.push('[] 0 d', `${fmt(box.size * 0.1)} w`, `${fmt(box.x)} ${fmt(box.y)} ${fmt(box.size)} ${fmt(box.size)} re S`);
        if (box.ticked) {
          const [[ax, ay], [bx, by], [cx, cy]] = stampTick(box) as [[number, number], [number, number], [number, number]];
          ops.push(`${fmt(box.size * 0.16)} w`, '1 J 1 j', `${fmt(ax)} ${fmt(ay)} m ${fmt(bx)} ${fmt(by)} l ${fmt(cx)} ${fmt(cy)} l S`, '0 J 0 j');
        }
      }
      const font = line.bold ? bold : regular;
      const total = font.widthOfTextAtSize(safe(font, display[i]!), line.size);
      const h = line.size * 1.2;
      const p: Placed = { x: 0, y: line.y - h / 2, w: W, h, size: line.size, color, bold: line.bold, italic: false, align: line.align };
      const left = line.align === 'left' ? line.x : line.x - total / 2;
      // A line of words alone is centred across the stamp, or starts where the layout puts it.
      if (line.align === 'left') {
        p.x = left;
        p.w = Math.max(1, W - left);
      }
      placeLine(doc, page, fonts, row.segs, left, p, made, annots);
    });
    // The page is drawn y down, as the layout is. A stamp of text alone draws nothing on it.
    if (ops.length) ops.unshift(`1 0 0 -1 0 ${fmt(H)} cm`, `${fmt(r)} ${fmt(g)} ${fmt(b)} RG`);
  }

  // The fonts the form fields' appearances name.
  if (made.size) doc.getForm().acroForm.dict.set(PDFName.of('DR'), doc.context.obj({ Font: Object.fromEntries([...fonts.refs].map(([font, name]) => [name, font.ref])) }));
  if (ops.length) page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(ops.join('\n'))));
  const W = page.getWidth();
  const H = page.getHeight();
  page.node.set(PDFName.of('ArtBox'), doc.context.obj([0, 0, W, H]));
  // Widgets were added to /Annots by the form: the text goes before them.
  const widgets = page.node.Annots()?.asArray() ?? [];
  page.node.set(PDFName.of('Annots'), doc.context.obj([...annots, ...widgets]));
  // The stamp's own definition, for reading it back exactly (§14.5: data private to an application).
  const now = PDFString.fromDate(new Date());
  const json = new TextEncoder().encode(JSON.stringify(def));
  page.node.set(PDFName.of('LastModified'), now);
  page.node.set(PDFName.of('PieceInfo'), doc.context.obj({ [STAMP_PIECE_KEY]: { LastModified: now, Private: doc.context.register(doc.context.stream(json)) } }));
  // Each widget was given its appearance as it was placed, in its own font.
  return doc.save({ updateFieldAppearances: false });
}
