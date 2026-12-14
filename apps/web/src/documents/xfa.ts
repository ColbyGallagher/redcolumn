import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, StandardFonts, decodePDFRawStream, rgb, type PDFFont, type PDFObject, type PDFPage } from 'pdf-lib';

/**
 * XFA forms (Adobe's XML Forms Architecture). A *static* XFA form carries standard AcroForm
 * fields beside its XML, and every reader but Acrobat fills those in; we do the same. A *dynamic*
 * XFA form has only placeholder pages ("Please wait...") and lays itself out from its XML
 * template, which only Acrobat does. For those, `xfaToPdf` draws the template's default layout
 * (with the values in its data) as ordinary pages with ordinary fields: a basic rendering of
 * positioned and flowed subforms, text, fields, captions, boxes and lines. Scripts in the XFA, and
 * anything a script would add or hide, are not run.
 */

export interface XfaInfo {
  /** Static: the standard fields are the form. Dynamic: the XML is the form (NeedsRendering). */
  kind: 'static' | 'dynamic';
}

/** XFA set aside by detachXfa, per document: what kind it was and the /XFA entry itself. */
const detached = new WeakMap<PDFDocument, { info: XfaInfo; entry: PDFObject }>();

/** Whether a document is an XFA form, and which kind. */
export function xfaOf(doc: PDFDocument): XfaInfo | null {
  const set = detached.get(doc);
  if (set) return set.info;
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (!acro?.has(PDFName.of('XFA'))) return null;
  const needsRendering = doc.catalog.lookup(PDFName.of('NeedsRendering'));
  return { kind: needsRendering instanceof PDFBool && needsRendering.asBoolean() ? 'dynamic' : 'static' };
}

/**
 * Takes the XFA out of a document before its form is read or changed with pdf-lib (which would
 * drop it with a warning). `xfaOf` still answers for the document; `finishXfa` decides what is saved.
 */
export function detachXfa(doc: PDFDocument): void {
  if (detached.has(doc)) return;
  const info = xfaOf(doc);
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const entry = acro?.get(PDFName.of('XFA'));
  if (!info || !acro || !entry) return;
  detached.set(doc, { info, entry });
  acro.delete(PDFName.of('XFA'));
}

/**
 * Before saving a changed form: a dynamic form gets its XFA back (without it there is no form); a
 * static one is saved without it, so Acrobat (which would show the XFA's data instead) shows the
 * values in the standard fields, as every other reader does.
 */
export function finishXfa(doc: PDFDocument): void {
  const set = detached.get(doc);
  if (!set) return;
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (set.info.kind === 'dynamic' && acro) acro.set(PDFName.of('XFA'), set.entry);
  else doc.catalog.delete(PDFName.of('NeedsRendering'));
}

/** The XFA packets (template, datasets, ...) by name, as text. */
export function xfaPackets(doc: PDFDocument): Map<string, string> {
  const out = new Map<string, string>();
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const xfa = acro?.lookup(PDFName.of('XFA'));
  const text = (s: unknown) => {
    if (s instanceof PDFRawStream) return new TextDecoder().decode(decodePDFRawStream(s).decode());
    if (s instanceof PDFStream) return new TextDecoder().decode(s.getContents());
    return '';
  };
  if (xfa instanceof PDFArray) {
    for (let i = 0; i + 1 < xfa.size(); i += 2) {
      const name = xfa.lookup(i);
      const key = name && 'decodeText' in name ? (name as { decodeText(): string }).decodeText() : String(name);
      out.set(key, text(xfa.lookup(i + 1)));
    }
  } else if (xfa) {
    // One stream with every packet: split it at the packets' own elements.
    const all = text(xfa);
    for (const name of ['template', 'datasets', 'config', 'localeSet']) {
      const m = new RegExp(`<(?:[\\w-]+:)?${name}\\b[\\s\\S]*?</(?:[\\w-]+:)?${name}>`).exec(all);
      if (m) out.set(name, m[0]);
    }
  }
  return out;
}

// --- A small XML reader -----------------------------------------------------------------------

export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1)));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[k]!;
  });

/** Elements (namespace prefixes dropped), attributes and text. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (const m of xml.matchAll(re)) {
    const top = stack.at(-1)!;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += unxml(m[6]);
    else if (m[3]) {
      if (m[2]) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]!.replace(/^.*:/, '')] = unxml(a[2] ?? a[3] ?? '');
      const node: XNode = { name: m[3].replace(/^.*:/, ''), attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  return root;
}

const child = (n: XNode | undefined, name: string) => n?.children.find((c) => c.name === name);
const allText = (n: XNode | undefined): string => (n ? n.text + n.children.map(allText).join(n.name === 'p' || n.name === 'br' ? '\n' : '') : '');

/** A measurement ("1in", "25.4mm", "72pt", "2cm", "10" points) in points. */
export function xfaLength(v: string | undefined, fallback = 0): number {
  if (!v) return fallback;
  const m = /^\s*(-?[\d.]+)\s*(in|mm|cm|pt|px|mp)?\s*$/.exec(v);
  if (!m) return fallback;
  const n = Number(m[1]);
  switch (m[2]) {
    case 'in':
      return n * 72;
    case 'mm':
      return (n * 72) / 25.4;
    case 'cm':
      return (n * 72) / 2.54;
    case 'mp':
      return n / 1000;
    default:
      return n;
  }
}

// --- Layout -----------------------------------------------------------------------------------

/** What is drawn: text, a box, a line, or a field (in points, page space y down). */
export type XfaItem =
  | { kind: 'text'; x: number; y: number; w: number; h: number; text: string; size: number; align: 'left' | 'center' | 'right'; bold: boolean }
  | { kind: 'box'; x: number; y: number; w: number; h: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'field'; name: string; ui: 'text' | 'check' | 'choice' | 'button' | 'signature'; x: number; y: number; w: number; h: number; value: string; options: string[]; size: number; multiline: boolean };

export interface XfaPage {
  width: number;
  height: number;
  items: XfaItem[];
}

interface Box {
  w: number;
  h: number;
  items: XfaItem[];
}

const LINE = 1.2;

/** Rough text width in points (Helvetica's average), for wrapping and growing boxes. */
const textWidth = (s: string, size: number) => s.length * size * 0.5;

function wrap(text: string, width: number, size: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && textWidth(next, size) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const shift = (items: XfaItem[], dx: number, dy: number): XfaItem[] =>
  items.map((it) => (it.kind === 'line' ? { ...it, x1: it.x1 + dx, x2: it.x2 + dx, y1: it.y1 + dy, y2: it.y2 + dy } : { ...it, x: it.x + dx, y: it.y + dy }));

function fontSize(n: XNode, inherited: number): number {
  const f = child(n, 'font');
  return f?.attrs.size ? xfaLength(f.attrs.size, inherited) : inherited;
}

const hidden = (n: XNode) => n.attrs.presence === 'hidden' || n.attrs.presence === 'invisible' || n.attrs.presence === 'inactive';

class Layout {
  private names = new Map<string, number>();
  constructor(private readonly data: XNode | undefined) {}

  /** The value the data gives a field, found by its name along the path of named subforms (or anywhere). */
  dataValue(path: string[], name: string): string | null {
    if (!this.data) return null;
    let at: XNode | undefined = this.data;
    for (const p of path) {
      const next: XNode | undefined = at?.children.find((c) => c.name === p);
      if (next) at = next;
    }
    const hit = at?.children.find((c) => c.name === name) ?? findDeep(this.data, name);
    return hit && !hit.children.some((c) => c.name !== '#text' && c.children.length) ? allText(hit).trim() : null;
  }

  uniqueName(base: string): string {
    const n = (this.names.get(base) ?? 0) + 1;
    this.names.set(base, n);
    return n === 1 ? base : `${base}[${n - 1}]`;
  }

  /** Lays out a container's children in `width` points; returns their items and height. */
  container(n: XNode, width: number, size: number, path: string[]): Box {
    const layout = n.attrs.layout ?? 'position';
    const margin = child(n, 'margin');
    const left = xfaLength(margin?.attrs.leftInset);
    const top = xfaLength(margin?.attrs.topInset);
    const inner = width - left - xfaLength(margin?.attrs.rightInset);
    const kids = n.children.filter((c) => ['subform', 'field', 'draw', 'exclGroup', 'area', 'subformSet'].includes(c.name) && !hidden(c));
    const items: XfaItem[] = [];
    let h = 0;
    const own = n.attrs.name ? [...path, n.attrs.name] : path;
    if (layout === 'position') {
      for (const k of kids) {
        const b = this.node(k, inner, size, own);
        const x = xfaLength(k.attrs.x) + left;
        const y = xfaLength(k.attrs.y) + top;
        items.push(...shift(b.items, x, y));
        h = Math.max(h, y + b.h);
      }
    } else if (layout === 'lr-tb' || layout === 'rl-tb' || layout === 'row') {
      const widths = (n.attrs.columnWidths ?? '').split(/\s+/).filter(Boolean).map((v) => xfaLength(v));
      let x = 0;
      let y = top;
      let rowH = 0;
      kids.forEach((k, i) => {
        const w = widths[i] ?? (k.attrs.w ? xfaLength(k.attrs.w) : inner / Math.max(1, kids.length));
        if (x > 0 && x + w > inner + 0.5 && layout !== 'row') {
          y += rowH;
          x = 0;
          rowH = 0;
        }
        const b = this.node(k, w, size, own);
        items.push(...shift(b.items, left + x, y));
        x += b.w;
        rowH = Math.max(rowH, b.h);
      });
      h = y + rowH;
    } else {
      // tb, table and anything else: one under another.
      let y = top;
      for (const k of kids) {
        const b = this.node(k, inner, size, own);
        items.push(...shift(b.items, left, y));
        y += b.h;
      }
      h = y;
    }
    return { w: width, h: h + xfaLength(margin?.attrs.bottomInset), items };
  }

  /** One subform, field, draw or group, at its own origin. */
  node(n: XNode, avail: number, inherited: number, path: string[]): Box {
    const size = fontSize(n, inherited);
    const w = n.attrs.w ? xfaLength(n.attrs.w) : n.attrs.minW ? Math.max(xfaLength(n.attrs.minW), avail) : avail;
    const fixedH = n.attrs.h ? xfaLength(n.attrs.h) : null;
    const minH = xfaLength(n.attrs.minH);
    if (n.name === 'subform' || n.name === 'exclGroup' || n.name === 'area' || n.name === 'subformSet') {
      const inner = this.container(n, w, size, path);
      const h = fixedH ?? Math.max(minH, inner.h);
      const items = [...inner.items];
      if (child(n, 'border') && child(n, 'border')!.attrs.presence !== 'hidden' && child(child(n, 'border'), 'edge')) items.unshift({ kind: 'box', x: 0, y: 0, w, h });
      return { w, h, items };
    }
    if (n.name === 'draw') return this.draw(n, w, fixedH, minH, size);
    return this.field(n, w, fixedH, minH, size, path);
  }

  private draw(n: XNode, w: number, fixedH: number | null, minH: number, size: number): Box {
    const value = child(n, 'value');
    const content = value?.children[0];
    if (content?.name === 'rectangle' || content?.name === 'arc') {
      const h = fixedH ?? minH;
      return { w, h, items: [{ kind: 'box', x: 0, y: 0, w, h }] };
    }
    if (content?.name === 'line') {
      const h = fixedH ?? minH;
      const slope = content.attrs.slope === '/';
      return { w, h, items: [{ kind: 'line', x1: 0, y1: slope ? h : 0, x2: w, y2: slope ? 0 : h }] };
    }
    const text = allText(content).trim();
    const lines = text ? wrap(text, w, size) : [];
    const h = fixedH ?? Math.max(minH, lines.length * size * LINE + 2);
    const para = child(n, 'para');
    const bold = child(n, 'font')?.attrs.weight === 'bold';
    return { w, h, items: text ? [{ kind: 'text', x: 0, y: 0, w, h, text: lines.join('\n'), size, align: para?.attrs.hAlign === 'center' ? 'center' : para?.attrs.hAlign === 'right' ? 'right' : 'left', bold }] : [] };
  }

  private field(n: XNode, w: number, fixedH: number | null, minH: number, size: number, path: string[]): Box {
    const uiNode = child(n, 'ui')?.children[0];
    const ui: 'text' | 'check' | 'choice' | 'button' | 'signature' = uiNode?.name === 'checkButton' ? 'check' : uiNode?.name === 'choiceList' ? 'choice' : uiNode?.name === 'button' ? 'button' : uiNode?.name === 'signature' ? 'signature' : 'text';
    const caption = child(n, 'caption');
    const captionText = caption && caption.attrs.presence !== 'hidden' ? allText(child(caption, 'value')).trim() : '';
    const placement = caption?.attrs.placement ?? 'left';
    const lineH = size * LINE + 4;
    let h = fixedH ?? Math.max(minH, ui === 'check' ? size + 4 : lineH);
    const reserve = caption?.attrs.reserve ? xfaLength(caption.attrs.reserve) : captionText ? (placement === 'top' || placement === 'bottom' ? lineH : Math.min(w / 2, textWidth(captionText, size) + 6)) : 0;
    if (fixedH === null && captionText && (placement === 'top' || placement === 'bottom')) h = Math.max(h, reserve + lineH);
    const items: XfaItem[] = [];
    let fx = 0;
    let fy = 0;
    let fw = w;
    let fh = h;
    if (captionText && ui !== 'button') {
      const cap = { kind: 'text' as const, text: captionText, size, align: 'left' as const, bold: false };
      if (placement === 'top') {
        items.push({ ...cap, x: 0, y: 0, w, h: reserve });
        fy = reserve;
        fh = h - reserve;
      } else if (placement === 'bottom') {
        items.push({ ...cap, x: 0, y: h - reserve, w, h: reserve });
        fh = h - reserve;
      } else if (placement === 'right') {
        items.push({ ...cap, x: w - reserve, y: 0, w: reserve, h });
        fw = w - reserve;
      } else {
        items.push({ ...cap, x: 0, y: 0, w: reserve, h });
        fx = reserve;
        fw = w - reserve;
      }
    }
    const name = n.attrs.name ?? 'Field';
    const items2 = (child(n, 'items')?.children ?? []).map((c) => allText(c).trim());
    const fromData = n.attrs.name ? this.dataValue(path, n.attrs.name) : null;
    let value = fromData ?? allText(child(n, 'value')).trim();
    if (ui === 'check') {
      const on = items2[0] ?? '1';
      value = value !== '' && value === on ? 'Yes' : 'Off';
      const box = Math.min(fh, fw, size + 4);
      items.push({ kind: 'field', name: this.uniqueName([...path, name].join('.')), ui, x: fx, y: fy + (fh - box) / 2, w: box, h: box, value, options: [], size, multiline: false });
    } else if (ui === 'button') {
      items.push({ kind: 'box', x: 0, y: 0, w, h });
      if (captionText) items.push({ kind: 'text', x: 0, y: 0, w, h, text: captionText, size, align: 'center', bold: false });
    } else {
      const multiline = uiNode?.name === 'textEdit' && child(uiNode, 'multiLine') !== undefined ? true : uiNode?.attrs.multiLine === '1';
      items.push({ kind: 'field', name: this.uniqueName([...path, name].join('.')), ui, x: fx, y: fy, w: Math.max(1, fw), h: Math.max(1, fh), value, options: items2, size, multiline });
    }
    return { w, h, items };
  }
}

function findDeep(n: XNode, name: string): XNode | undefined {
  for (const c of n.children) {
    if (c.name === name) return c;
    const f = findDeep(c, name);
    if (f) return f;
  }
  return undefined;
}

/**
 * The template's default layout as pages: each page area's size, the root subform laid out in its
 * content area, and a new page whenever the flow passes the bottom of one (between the root's
 * children; one child taller than a page is cut off).
 */
export function layoutXfa(template: string, datasets = ''): XfaPage[] {
  const t = parseXml(template);
  const tpl = findDeep(t, 'template') ?? t;
  const root = child(tpl, 'subform');
  if (!root) return [];
  const data = datasets ? findDeep(parseXml(datasets), 'data') : undefined;
  const dataRoot = data?.children[0];
  const pageArea = findDeep(root, 'pageArea');
  const medium = child(pageArea, 'medium');
  const landscape = medium?.attrs.orientation === 'landscape';
  const short = xfaLength(medium?.attrs.short, 612);
  const long = xfaLength(medium?.attrs.long, 792);
  const [pw, ph] = landscape ? [long, short] : [short, long];
  const area = child(pageArea, 'contentArea');
  const ax = area ? xfaLength(area.attrs.x) : 36;
  const ay = area ? xfaLength(area.attrs.y) : 36;
  const aw = area?.attrs.w ? xfaLength(area.attrs.w) : pw - 2 * ax;
  const ah = area?.attrs.h ? xfaLength(area.attrs.h) : ph - 2 * ay;
  // Fixed content of the page area (headers, footers, logos' boxes) goes on every page.
  const layout = new Layout(dataRoot);
  const master = pageArea ? layout.container({ ...pageArea, attrs: { ...pageArea.attrs, layout: 'position', name: '' } }, pw, 10, []).items : [];
  const pages: XfaPage[] = [];
  const newPage = () => {
    const p: XfaPage = { width: pw, height: ph, items: [...master] };
    pages.push(p);
    return p;
  };
  let page = newPage();
  let y = 0;
  const path = root.attrs.name ? [root.attrs.name] : [];
  const kids = root.children.filter((c) => ['subform', 'field', 'draw', 'exclGroup', 'area', 'subformSet'].includes(c.name) && !hidden(c));
  const positioned = (root.attrs.layout ?? 'position') === 'position';
  for (const k of kids) {
    const b = layout.node(k, aw, 10, path);
    if (child(k, 'breakBefore') || (k.attrs.breakBefore ?? '') === 'pageArea') {
      if (y > 0) {
        page = newPage();
        y = 0;
      }
    }
    if (positioned) {
      page.items.push(...shift(b.items, ax + xfaLength(k.attrs.x), ay + xfaLength(k.attrs.y)));
      continue;
    }
    if (y > 0 && y + b.h > ah) {
      page = newPage();
      y = 0;
    }
    page.items.push(...shift(b.items, ax, ay + y));
    y += b.h;
  }
  return pages;
}

/** Text Helvetica can draw (WinAnsi): other characters become "?". */
const winAnsi = (s: string) => s.replace(/[^\x20-\x7e\xa0-\xff\n]/g, (c) => ({ '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '•': '*', '…': '...' })[c] ?? '?');

/**
 * A dynamic XFA form as an ordinary PDF: its template's default layout drawn on new pages, with
 * standard fields (filled in from the XFA data) where its fields are. Null when the document has
 * no XFA template, or it lays out to nothing.
 */
export async function xfaToPdf(bytes: ArrayBuffer | Uint8Array): Promise<{ bytes: Uint8Array; pages: number; fields: number } | null> {
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const packets = xfaPackets(src);
  const template = packets.get('template');
  if (!template) return null;
  const pages = layoutXfa(template, packets.get('datasets') ?? '');
  if (!pages.length || pages.every((p) => !p.items.length)) return null;
  const doc = await PDFDocument.create();
  const title = src.getTitle();
  if (title) doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  let fields = 0;
  for (const p of pages) {
    const page = doc.addPage([p.width, p.height]);
    for (const it of p.items) fields += drawItem(page, form, it, it.kind === 'text' && it.bold ? bold : font, font) ? 1 : 0;
  }
  if (fields) form.updateFieldAppearances(font);
  return { bytes: await doc.save(), pages: pages.length, fields };
}

/** Draws one item; true when it made a field. */
function drawItem(page: PDFPage, form: ReturnType<PDFDocument['getForm']>, it: XfaItem, font: PDFFont, plain: PDFFont): boolean {
  const H = page.getHeight();
  const black = rgb(0, 0, 0);
  switch (it.kind) {
    case 'box':
      page.drawRectangle({ x: it.x, y: H - it.y - it.h, width: it.w, height: it.h, borderColor: black, borderWidth: 0.5 });
      return false;
    case 'line':
      page.drawLine({ start: { x: it.x1, y: H - it.y1 }, end: { x: it.x2, y: H - it.y2 }, thickness: 0.5, color: black });
      return false;
    case 'text': {
      const lines = winAnsi(it.text).split('\n');
      lines.forEach((line, i) => {
        const w = font.widthOfTextAtSize(line, it.size);
        const x = it.align === 'center' ? it.x + (it.w - w) / 2 : it.align === 'right' ? it.x + it.w - w : it.x + 1;
        page.drawText(line, { x, y: H - it.y - (i + 1) * it.size * LINE + it.size * 0.25, size: it.size, font, color: black });
      });
      return false;
    }
    case 'field': {
      // pdf-lib grows a widget by half its border on each side: shrink first so it lands on the box.
      const bw = 0.5;
      const box = { x: it.x + bw / 2, y: H - it.y - it.h + bw / 2, width: Math.max(1, it.w - bw), height: Math.max(1, it.h - bw), borderColor: rgb(0.35, 0.45, 0.6), borderWidth: bw, font: plain };
      if (form.getFieldMaybe(it.name)) return false;
      if (it.ui === 'check') {
        const c = form.createCheckBox(it.name);
        c.addToPage(page, box);
        if (it.value === 'Yes') c.check();
        return true;
      }
      if (it.ui === 'choice' && it.options.length) {
        const d = form.createDropdown(it.name);
        d.setOptions(it.options.map(winAnsi));
        d.addToPage(page, box);
        if (it.value && it.options.includes(it.value)) d.select(winAnsi(it.value));
        return true;
      }
      if (it.ui === 'signature') {
        page.drawRectangle({ ...box, borderColor: box.borderColor });
        return false;
      }
      const f = form.createTextField(it.name);
      if (it.multiline) f.enableMultiline();
      f.addToPage(page, box);
      f.setFontSize(Math.min(it.size, Math.max(6, it.h - 4)));
      if (it.value) f.setText(winAnsi(it.value));
      return true;
    }
  }
}
