/*
 * PDFium's page import and pdf-lib's copyPages copy pages and the layer objects they draw with, but
 * not the document's layer list (/OCProperties), so layers of combined, inserted or extracted pages
 * were missing from the Layers panel. This adds them back after the copy.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFStream, type PDFObject, type PDFPage, type PDFPageLeaf } from 'pdf-lib';
import type { PageOp } from '@nb/pdf-core';
import { openForEdit } from './incremental';

const N = (s: string) => PDFName.of(s);

/** For each page of the result, which inserted document and page it came from (null: neither). */
export function insertedPages(pageCount: number, ops: readonly PageOp[], insertCounts: readonly number[]): ({ source: number; page: number } | null)[] {
  let order: ({ source: number; page: number } | null)[] = Array.from({ length: pageCount }, () => null);
  for (const op of ops) {
    if (op.type === 'delete') order = order.filter((_, i) => !op.pages.includes(i));
    else if (op.type === 'move') {
      const moving = op.pages.map((i) => order[i]!);
      const rest = order.filter((_, i) => !op.pages.includes(i));
      rest.splice(op.to, 0, ...moving);
      order = rest;
    } else if (op.type === 'insert') order.splice(op.at, 0, ...Array.from({ length: insertCounts[op.source] ?? 0 }, (_, page) => ({ source: op.source, page })));
    else if (op.type === 'blank') order.splice(op.at, 0, ...Array.from({ length: op.count }, () => null));
  }
  return order;
}

const refsIn = (arr: PDFArray | undefined) => (arr?.asArray() ?? []).filter((x): x is PDFRef => x instanceof PDFRef);

function propertiesOf(doc: PDFDocument): PDFDict | undefined {
  return doc.catalog.lookupMaybe(N('OCProperties'), PDFDict);
}

/**
 * Walks a source page and its copy side by side and records which copied object stands for each of
 * the source's layers.
 */
function matchLayers(src: PDFDocument, out: PDFDocument, srcPage: PDFPageLeaf, outPage: PDFPageLeaf, layers: Set<PDFRef>, found: Map<PDFRef, Set<PDFRef>>) {
  const seen = new Set<PDFObject>();
  const walk = (a: PDFObject | undefined, b: PDFObject | undefined) => {
    if (!a || !b) return;
    if (a instanceof PDFRef && layers.has(a)) {
      if (b instanceof PDFRef) found.set(a, (found.get(a) ?? new Set()).add(b));
      return;
    }
    const x = a instanceof PDFRef ? src.context.lookup(a) : a;
    const y = b instanceof PDFRef ? out.context.lookup(b) : b;
    if (!x || !y || seen.has(x)) return;
    seen.add(x);
    if (x instanceof PDFArray) {
      if (y instanceof PDFArray) x.asArray().forEach((v, i) => walk(v, y.asArray()[i]));
      return;
    }
    const xd = x instanceof PDFStream ? x.dict : x;
    const yd = y instanceof PDFStream ? y.dict : y;
    if (!(xd instanceof PDFDict) || !(yd instanceof PDFDict)) return;
    // A page, form or annotation leads to layers through these only (/Parent and friends would
    // walk the whole file). Resource tables have names of their own, so every entry is followed.
    const typed = xd.has(N('Type')) || xd.has(N('Subtype'));
    for (const key of typed ? ['Resources', 'Annots', 'OC', 'OCGs'].map(N) : xd.keys()) walk(xd.get(key), yd.get(key));
  };
  // Through the accessors: a page may inherit its resources from the page tree.
  walk(srcPage.Resources(), outPage.Resources());
  walk(srcPage.Annots(), outPage.Annots());
}

/** Adds `refs` to the array at `dict[key]`, making it if needed, without repeating any. */
function addRefs(doc: PDFDocument, dict: PDFDict, key: string, refs: readonly PDFRef[]) {
  if (!refs.length) return;
  let arr = dict.lookupMaybe(N(key), PDFArray);
  if (!arr) {
    arr = doc.context.obj([]) as PDFArray;
    dict.set(N(key), arr);
  }
  const have = new Set(refsIn(arr));
  for (const r of refs) if (!have.has(r)) arr.push(r);
}

/**
 * `out` holds copies of pages of `src`, given as [source page, copy] pairs. Lists the layers those
 * copies draw with in `out`, keeping their order, hidden and locked states. True if it changed.
 */
export function copyLayers(src: PDFDocument, out: PDFDocument, pairs: readonly (readonly [PDFPage, PDFPage])[]): boolean {
  const from = propertiesOf(src);
  if (!from) return false;
  const layers = new Set(refsIn(from.lookupMaybe(N('OCGs'), PDFArray)));
  const found = new Map<PDFRef, Set<PDFRef>>();
  for (const [a, b] of pairs) matchLayers(src, out, a.node, b.node, layers, found);
  if (!found.size) return false;

  let props = propertiesOf(out);
  if (!props) {
    props = out.context.obj({ OCGs: [] }) as PDFDict;
    out.catalog.set(N('OCProperties'), props);
  }
  let d = props.lookupMaybe(N('D'), PDFDict);
  if (!d) {
    d = out.context.obj({}) as PDFDict;
    props.set(N('D'), d);
  }
  const had = new Set(refsIn(props.lookupMaybe(N('OCGs'), PDFArray)));
  const copies = (refs: Iterable<PDFRef>) => [...refs].flatMap((r) => [...(found.get(r) ?? [])]);
  // Layers `out` already lists (a copy made by deleting pages keeps its list) are not placed twice.
  const unlisted = (refs: Iterable<PDFRef>) => copies(refs).filter((r) => !had.has(r));

  const fromD = from.lookupMaybe(N('D'), PDFDict);
  const listed = (key: string) => new Set(refsIn(fromD?.lookupMaybe(N(key), PDFArray)));
  const on = listed('ON');
  const off = listed('OFF');
  const isOff = (r: PDFRef) => (fromD?.get(N('BaseState')) === N('OFF') ? !on.has(r) : off.has(r));

  // The display order: the source's own tree (nesting and group labels), with the copies.
  let list = d.lookupMaybe(N('Order'), PDFArray);
  if (!list) {
    list = out.context.obj([...had]) as PDFArray;
    d.set(N('Order'), list);
  }
  const placed = new Set<PDFRef>();
  const copy = (arr: PDFArray): PDFObject[] =>
    arr.asArray().flatMap((x): PDFObject[] => {
      if (x instanceof PDFRef && layers.has(x)) {
        placed.add(x);
        return unlisted([x]);
      }
      const inner = x instanceof PDFArray ? x : x instanceof PDFRef ? src.context.lookupMaybe(x, PDFArray) : undefined;
      if (!inner) return x instanceof PDFRef ? [] : [x.clone(out.context)];
      const kids = copy(inner);
      // A group left with only its label has no layers.
      return kids.some((k) => k instanceof PDFRef || k instanceof PDFArray) ? [out.context.obj(kids) as PDFArray] : [];
    });
  const fromOrder = fromD?.lookupMaybe(N('Order'), PDFArray);
  for (const x of fromOrder ? copy(fromOrder) : []) list.push(x);
  for (const r of unlisted([...layers].filter((l) => !placed.has(l)))) list.push(r);

  addRefs(out, d, 'OFF', unlisted([...layers].filter(isOff)));
  if (d.get(N('BaseState')) === N('OFF')) addRefs(out, d, 'ON', unlisted([...layers].filter((r) => !isOff(r))));
  addRefs(out, d, 'Locked', unlisted(listed('Locked')));
  addRefs(out, props, 'OCGs', copies(layers));
  return true;
}

const load = (bytes: ArrayBuffer | Uint8Array) => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
const buffer = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** `extracted` holds pages `pages` of `source`, in that order. Returns it with their layers listed. */
export async function keepExtractedLayers(source: ArrayBuffer | Uint8Array, extracted: ArrayBuffer, pages: readonly number[]): Promise<ArrayBuffer> {
  const src = await load(source);
  if (!propertiesOf(src)) return extracted;
  const { doc, save } = await openForEdit(extracted, { ignoreEncryption: true });
  const from = src.getPages();
  const to = doc.getPages();
  const pairs = pages.flatMap((p, i) => (from[p] && to[i] ? [[from[p]!, to[i]!] as const] : []));
  return copyLayers(src, doc, pairs) ? buffer(await save()) : extracted;
}

/**
 * `edited` is the result of applying `ops` to a document of `pageCount` pages with `inserts` as the
 * other documents. Returns it with the inserted documents' layers listed. Unchanged when none of
 * them has layers.
 */
export async function keepInsertedLayers(edited: ArrayBuffer, pageCount: number, ops: readonly PageOp[], inserts: readonly ArrayBuffer[]): Promise<ArrayBuffer> {
  const sources = await Promise.all(inserts.map(load));
  if (!sources.some(propertiesOf)) return edited;
  const { doc, save } = await openForEdit(edited, { ignoreEncryption: true });
  const order = insertedPages(pageCount, ops, sources.map((s) => s.getPageCount()));
  const pages = doc.getPages();
  let changed = false;
  sources.forEach((src, source) => {
    const from = src.getPages();
    const pairs = order.flatMap((o, i) => (o?.source === source && pages[i] ? [[from[o.page]!, pages[i]!] as const] : []));
    changed = copyLayers(src, doc, pairs) || changed;
  });
  return changed ? buffer(await save()) : edited;
}
