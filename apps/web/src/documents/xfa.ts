import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFStream, StandardFonts, rgb, type PDFField, type PDFFont, type PDFForm, type PDFImage, type PDFObject, type PDFPage, type PDFRef } from 'pdf-lib';
import { decodePdfStream } from '@nb/markup/inflate';
import { compileFormCalc, type FcStatic, type RefPart } from './formCalc';
import { parseScriptWithStarts, type Node } from './formSandbox';
import { XfaForm, offValue, onValue, readData, readTemplate, xchild, type FormNode } from './xfaForm';
import { LINE, XfaLayout, type XfaItem, type XfaPage } from './xfaLayout';
import { runXfaScripts, scriptOf, type XfaNote } from './xfaScripts';
import { escapeRegExp } from '@nb/i18n';

/**
 * XFA forms (Adobe's XML Forms Architecture). A *static* XFA form carries standard AcroForm
 * fields beside its XML, and every reader but Acrobat fills those in; we do the same. A *dynamic*
 * XFA form has only placeholder pages ("Please wait...") and lays itself out from its XML
 * template, which only Acrobat does. For those, `xfaToPdf` merges the template with its data
 * (repeating subforms as many times as the data has rows), runs the form's scripts (JavaScript and
 * FormCalc: xfaScripts.ts), lays out what is shown (xfaLayout.ts, across as many pages as it
 * takes) and draws it as ordinary pages with ordinary fields, whose calculations keep working.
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
    if (s instanceof PDFRawStream) return new TextDecoder().decode(decodePdfStream(s));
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
      const m = new RegExp(`<(?:[\\w-]+:)?${escapeRegExp(name)}\\b[\\s\\S]*?</(?:[\\w-]+:)?${escapeRegExp(name)}>`).exec(all);
      if (m) out.set(name, m[0]);
    }
  }
  return out;
}


export { parseXml, xfaLength, type XNode } from './xfaXml';
export type { XfaItem, XfaPage } from './xfaLayout';

// --- Conversion -------------------------------------------------------------------------------

/** What converting a dynamic XFA form made, and what its scripts said or could not do. */
export interface XfaConversion {
  pages: XfaPage[];
  /** Messages the form's scripts showed. */
  messages: string[];
  /** Parts of the scripts that were not run, or stopped with an error. */
  notes: XfaNote[];
  /** Fields whose validate script failed, with its message. */
  invalid: { field: string; message: string }[];
}

/**
 * The form laid out as pages: the template merged with its data, its scripts run (initialize,
 * ready, calculate, validate), then what is visible laid out. Calculate scripts are also compiled
 * to Acrobat JavaScript on their fields, so the converted form keeps calculating.
 */
export function convertXfa(template: string, datasets = '', { scripts = true } = {}): XfaConversion | null {
  const t = readTemplate(template);
  if (!t) return null;
  const form = new XfaForm(t, readData(datasets));
  const run = scripts ? runXfaScripts(form) : { messages: [], notes: [] };
  const names = pdfNames(form);
  const fieldName = (n: FormNode) => names.get(n) ?? null;
  const layout = new XfaLayout(form, { fieldName, calculate: scripts ? (n) => liveCalculate(form, n, fieldName) : undefined });
  const invalid = [...form.walk()].filter((n) => n.invalid).map((n) => ({ field: names.get(n) ?? n.name, message: n.invalid! }));
  return { pages: layout.pages(), messages: run.messages, notes: run.notes, invalid };
}

/** The template's layout as pages (scripts run first), as `convertXfa`. */
export function layoutXfa(template: string, datasets = ''): XfaPage[] {
  return convertXfa(template, datasets)?.pages ?? [];
}

/**
 * Each shown field's name in the PDF: its named subforms and its own name, with an instance's
 * index where there are several (`form1.Items.Row[2].Amount`). Hidden fields get none.
 */
function pdfNames(form: XfaForm): Map<FormNode, string> {
  const out = new Map<FormNode, string>();
  const taken = new Set<string>();
  const visit = (n: FormNode, path: string[], shown: boolean) => {
    const seg = n.name ? `${n.name}${form.indexOf(n) > 0 ? `[${form.indexOf(n)}]` : ''}` : null;
    const here = seg ? [...path, seg] : path;
    const visible = shown && n.presence === 'visible';
    if (n.tag === 'field' && visible) {
      let name = here.join('.') || 'Field';
      for (let i = 1; taken.has(name); i++) name = `${here.join('.')}[${i}]`;
      taken.add(name);
      out.set(n, name);
    }
    for (const c of n.children) visit(c, here, visible);
  };
  visit(form.root, [], true);
  return out;
}

const READ_FIELD = 'function __fv(n){var f=getField(n);if(!f)return null;var v=f.value;return v===""?null:v;}';

/** JavaScript that reads a node's value in the converted form (a constant when it has no field). */
function readJs(n: FormNode, fieldName: (n: FormNode) => string | null): string {
  const name = n.tag === 'field' ? fieldName(n) : null;
  if (!name) return JSON.stringify(n.value);
  if (xchild(xchild(n.tpl, 'ui'), 'checkButton')) return `(getField(${JSON.stringify(name)}).value=="Off"?${JSON.stringify(offValue(n))}:${JSON.stringify(onValue(n))})`;
  return `__fv(${JSON.stringify(name)})`;
}

/** A calculate script as Acrobat JavaScript for the converted field, or null if it cannot be. */
function liveCalculate(form: XfaForm, n: FormNode, fieldName: (n: FormNode) => string | null): string | null {
  const s = scriptOf(n.tpl, 'calculate');
  const self = fieldName(n);
  if (!s || n.tag !== 'field' || !self || xchild(xchild(n.tpl, 'ui'), 'checkButton')) return null;
  if (s.language === 'formcalc') {
    const js = compileFormCalc(s.source, (parts: RefPart[]): FcStatic | null => {
      const props = parts.filter((p) => p.name === 'rawValue' || p.name === 'value');
      const path = parts.filter((p) => !props.includes(p));
      if (props.length > 1 || (props.length === 1 && parts.at(-1) !== props[0]) || !path.length) return null;
      const som = path.map((p, i) => `${i && p.deep ? '..' : i ? '.' : p.deep ? '..' : ''}${p.name}${p.index === null ? '' : p.index === '*' ? '[*]' : `[${(p.index as { v: number }).v}]`}`).join('');
      const nodes = form.resolve(n, som);
      if (!nodes.length || nodes.some((x) => x.tag !== 'field' && x.tag !== 'exclGroup' && x.tag !== 'draw')) return null;
      const target = nodes.length === 1 && nodes[0]!.tag === 'field' ? fieldName(nodes[0]!) : null;
      return { read: nodes.map((x) => readJs(x, fieldName)), write: target ? `getField(${JSON.stringify(target)}).value=__v===null?"":__v;` : null };
    });
    return js ? `${READ_FIELD}\n${js}` : null;
  }
  return javascriptShim(form, n, s.source, self, fieldName);
}

const KNOWN_GLOBALS = new Set(['xfa', 'app', 'event', 'console', 'util', 'Math', 'Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Array', 'Object', 'Date', 'RegExp', 'Error', 'NaN', 'Infinity', 'undefined', 'this']);

/**
 * An XFA JavaScript calculate script, wrapped to run as an Acrobat one: the fields it names (by
 * name, by `resolveNode("...")` with a fixed path, and `this`) become objects with a rawValue read
 * from the converted fields, the script runs with them, and what it gives (its last expression, or
 * this.rawValue) becomes the field's value; values it set on other fields are written back. Null
 * when the script does not parse or uses a name that is not a field.
 */
function javascriptShim(form: XfaForm, n: FormNode, source: string, self: string, fieldName: (n: FormNode) => string | null): string | null {
  let parsed: { body: Node[]; starts: number[] };
  try {
    parsed = parseScriptWithStarts(source);
  } catch {
    return null;
  }
  const free = new Set<string>();
  const declared = new Set<string>();
  const strings = new Set<string>();
  const visit = (x: unknown) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) {
      x.forEach(visit);
      return;
    }
    const node = x as Node;
    if (node.k === 'id') free.add(node.name);
    if (node.k === 'str') strings.add(node.v);
    if (node.k === 'var') for (const [d] of node.decls) declared.add(d);
    if (node.k === 'fn') {
      declared.add(node.name);
      node.params.forEach((p) => declared.add(p));
    }
    if (node.k === 'forin') declared.add(node.name);
    if (node.k === 'try' && node.param) declared.add(node.param);
    for (const [key, v] of Object.entries(node)) if (key !== 'k' && !(node.k === 'member' && key === 'prop' && !(node as { computed: boolean }).computed)) visit(v);
  };
  visit(parsed.body);
  const objectJs = (x: FormNode, depth: number): string | null => {
    if (x.tag === 'field' || x.tag === 'draw' || x.tag === 'exclGroup') {
      const name = x.tag === 'field' ? fieldName(x) : null;
      return `__node(${JSON.stringify(name ?? `#${x.name}`)},${JSON.stringify(x.value)})`;
    }
    if (depth > 4) return null;
    const kids = new Map<string, string>();
    for (const c of x.children) {
      if (!c.name || kids.has(c.name)) continue;
      const js = objectJs(c, depth + 1);
      if (js) kids.set(c.name, js);
    }
    return `{${[...kids].map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
  };
  let decls = '';
  for (const name of free) {
    if (declared.has(name) || KNOWN_GLOBALS.has(name)) continue;
    const hit = form.resolve(n, name)[0];
    if (!hit) return null;
    const js = objectJs(hit, 0);
    if (!js) return null;
    decls += `var ${name}=${js};\n`;
  }
  const som: string[] = [];
  for (const s of strings) {
    const hit = form.resolve(n, s.replace(/^xfa\.form\./, ''))[0];
    if (hit) {
      const js = objectJs(hit, 0);
      if (js) som.push(`${JSON.stringify(s)}:function(){return ${js};}`);
    }
  }
  // The last statement's value is the result: return it, when it is an expression.
  let body = source;
  const last = parsed.body.at(-1);
  if (last?.k === 'expr' && parsed.starts.length) {
    const at = parsed.starts.at(-1)!;
    body = `${source.slice(0, at)}\nreturn (${source.slice(at).replace(/[;\s]+$/, '')});`;
  }
  const selfName = JSON.stringify(self);
  return [
    'var __o={};',
    'function __node(n,v){if(!__o[n]){var f=n.charAt(0)=="#"?null:getField(n);var x=f?f.value:v;if(x==="")x=null;__o[n]={rawValue:x,__i:x,presence:"visible"};}return __o[n];}',
    `var __som={${som.join(',')}};`,
    'var xfa={resolveNode:function(p){var f=__som[p];return f?f():null;},host:{messageBox:function(m){app.alert(String(m));return 1;}}};',
    decls,
    `var __self=__node(${selfName},null);`,
    `var __r=(function(){\n${body}\n}).call(__self);`,
    `for(var __k in __o){if(__k!=${selfName}&&__k.charAt(0)!="#"&&__o[__k].rawValue!==__o[__k].__i){var __f=getField(__k);if(__f)__f.value=__o[__k].rawValue===null?"":__o[__k].rawValue;}}`,
    'if(__r===undefined)__r=__self.rawValue;',
    'event.value=__r===null||__r===undefined?"":__r;',
  ].join('\n');
}

/** Text Helvetica can draw (WinAnsi): other characters become "?". */
const winAnsi = (s: string) => s.replace(/[^\x20-\x7e\xa0-\xff\n]/g, (c) => ({ '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '•': '*', '…': '...' })[c] ?? '?');

/**
 * A dynamic XFA form as an ordinary PDF: its template laid out (scripts run) on new pages, with
 * standard fields (filled in from the XFA data) where its fields are, and calculations on them.
 * Null when the document has no XFA template, or it lays out to nothing.
 */
export async function xfaToPdf(bytes: ArrayBuffer | Uint8Array): Promise<{ bytes: Uint8Array; pages: number; fields: number; messages: string[]; notes: XfaNote[]; invalid: XfaConversion['invalid'] } | null> {
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const packets = xfaPackets(src);
  const template = packets.get('template');
  if (!template) return null;
  const conv = convertXfa(template, packets.get('datasets') ?? '');
  if (!conv) return null;
  const { pages } = conv;
  if (!pages.length || pages.every((p) => !p.items.length)) return null;
  const doc = await PDFDocument.create();
  const title = src.getTitle();
  if (title) doc.setTitle(title);
  const fonts: Fonts = {
    plain: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    italic: await doc.embedFont(StandardFonts.HelveticaOblique),
    boldItalic: await doc.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const form = doc.getForm();
  const images = new Map<Uint8Array, PDFImage | null>();
  for (const p of pages)
    for (const it of p.items) {
      if (it.kind !== 'image' || images.has(it.data)) continue;
      try {
        images.set(it.data, it.format === 'png' ? await doc.embedPng(it.data) : await doc.embedJpg(it.data));
      } catch {
        images.set(it.data, null);
      }
    }
  let fields = 0;
  const calculated: PDFRef[] = [];
  for (const p of pages) {
    const page = doc.addPage([p.width, p.height]);
    for (const it of p.items) {
      const made = drawItem(page, form, it, fonts, images);
      if (made) {
        fields++;
        if (it.kind === 'field' && it.calculate) {
          const dict = made.acroField.dict;
          dict.set(PDFName.of('AA'), doc.context.obj({ C: doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(it.calculate) }) }));
          calculated.push(doc.context.getObjectRef(dict)!);
        }
      }
    }
  }
  if (calculated.length) form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj(calculated));
  if (fields) form.updateFieldAppearances(fonts.plain);
  return { bytes: await doc.save(), pages: pages.length, fields, messages: conv.messages, notes: conv.notes, invalid: conv.invalid };
}

interface Fonts {
  plain: PDFFont;
  bold: PDFFont;
  italic: PDFFont;
  boldItalic: PDFFont;
}

const fontFor = (f: Fonts, bold: boolean, italic: boolean) => (bold ? (italic ? f.boldItalic : f.bold) : italic ? f.italic : f.plain);

/** Draws one item; the field when it made one. */
function drawItem(page: PDFPage, form: PDFForm, it: XfaItem, fonts: Fonts, images: Map<Uint8Array, PDFImage | null>): PDFField | null {
  const H = page.getHeight();
  const black = rgb(0, 0, 0);
  switch (it.kind) {
    case 'box':
      page.drawRectangle({ x: it.x, y: H - it.y - it.h, width: it.w, height: it.h, borderColor: black, borderWidth: 0.5 });
      return null;
    case 'line':
      page.drawLine({ start: { x: it.x1, y: H - it.y1 }, end: { x: it.x2, y: H - it.y2 }, thickness: 0.5, color: black });
      return null;
    case 'image': {
      const img = images.get(it.data);
      if (img) page.drawImage(img, { x: it.x, y: H - it.y - it.h, width: it.w, height: it.h });
      else page.drawRectangle({ x: it.x, y: H - it.y - it.h, width: it.w, height: it.h, borderColor: black, borderWidth: 0.5 });
      return null;
    }
    case 'text': {
      const font = fontFor(fonts, it.bold, !!it.italic);
      const lines = winAnsi(it.text).split('\n');
      lines.forEach((line, i) => {
        const w = font.widthOfTextAtSize(line, it.size);
        const x = it.align === 'center' ? it.x + (it.w - w) / 2 : it.align === 'right' ? it.x + it.w - w : it.x + 1;
        page.drawText(line, { x, y: H - it.y - (i + 1) * it.size * LINE + it.size * 0.25, size: it.size, font, color: black });
      });
      return null;
    }
    case 'rich': {
      let y = it.y;
      for (const line of it.lines) {
        const runs = line.runs.map((r) => ({ ...r, text: winAnsi(r.text), font: fontFor(fonts, r.bold, r.italic) }));
        const width = runs.reduce((s, r) => s + r.font.widthOfTextAtSize(r.text, r.size), 0);
        let x = line.align === 'center' ? it.x + (it.w - width) / 2 : line.align === 'right' ? it.x + it.w - width : it.x + 1;
        y += line.height;
        for (const r of runs) {
          if (r.text) page.drawText(r.text, { x, y: H - y + (line.height / LINE) * 0.25, size: r.size, font: r.font, color: black });
          x += r.font.widthOfTextAtSize(r.text, r.size);
        }
      }
      return null;
    }
    case 'field': {
      // pdf-lib grows a widget by half its border on each side: shrink first so it lands on the box.
      const bw = 0.5;
      const box = { x: it.x + bw / 2, y: H - it.y - it.h + bw / 2, width: Math.max(1, it.w - bw), height: Math.max(1, it.h - bw), borderColor: rgb(0.35, 0.45, 0.6), borderWidth: bw, font: fonts.plain };
      if (form.getFieldMaybe(it.name)) return null;
      let f: PDFField;
      if (it.ui === 'check') {
        const c = form.createCheckBox(it.name);
        c.addToPage(page, box);
        if (it.value === 'Yes') c.check();
        f = c;
      } else if (it.ui === 'choice' && it.options.length) {
        const d = form.createDropdown(it.name);
        d.setOptions(it.options.map(winAnsi));
        d.addToPage(page, box);
        if (it.value && it.options.includes(it.value)) d.select(winAnsi(it.value));
        f = d;
      } else if (it.ui === 'signature') {
        page.drawRectangle({ ...box, borderColor: box.borderColor });
        return null;
      } else {
        const t = form.createTextField(it.name);
        if (it.multiline) t.enableMultiline();
        t.addToPage(page, box);
        t.setFontSize(Math.min(it.size, Math.max(6, it.h - 4)));
        if (it.value) t.setText(winAnsi(it.value));
        f = t;
      }
      if (it.readOnly) f.enableReadOnly();
      return f;
    }
  }
}
