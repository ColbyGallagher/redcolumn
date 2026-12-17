import type { Bookmark } from '@nb/markup';
import { pageMatrix } from '@nb/markup/export';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, type PDFObject } from 'pdf-lib';

/*
 * Reading a PDF's bookmarks and page labels, to tell whether a working copy's say anything else.
 * Needed for a signed file, which cannot be written again and compared.
 */

const key = (name: string) => PDFName.of(name);

const textOf = (value: PDFObject | undefined): string | null =>
  value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : null;

/** The value a name tree has for `wanted`. */
function inNameTree(node: PDFDict, wanted: string, seen = new Set<PDFDict>()): PDFObject | undefined {
  if (seen.has(node)) return undefined;
  seen.add(node);
  const names = node.lookupMaybe(key('Names'), PDFArray);
  for (let i = 0; names && i + 1 < names.size(); i += 2) {
    if (textOf(names.lookup(i)) === wanted) return names.lookup(i + 1);
  }
  const kids = node.lookupMaybe(key('Kids'), PDFArray);
  for (let i = 0; kids && i < kids.size(); i++) {
    const found = inNameTree(kids.lookup(i, PDFDict), wanted, seen);
    if (found) return found;
  }
  return undefined;
}

/** A destination as its array, following a named one. */
function destinationArray(doc: PDFDocument, dest: PDFObject | undefined): PDFArray | null {
  let value = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  if (value instanceof PDFName) value = doc.catalog.lookupMaybe(key('Dests'), PDFDict)?.lookup(value);
  else {
    const name = textOf(value);
    if (name !== null) {
      const tree = doc.catalog.lookupMaybe(key('Names'), PDFDict)?.lookupMaybe(key('Dests'), PDFDict);
      value = tree && inNameTree(tree, name);
    }
  }
  if (value instanceof PDFDict) value = value.lookup(key('D'));
  return value instanceof PDFArray ? value : null;
}

interface Target {
  pageIndex: number;
  rect: Bookmark['rect'];
  zoom: number;
}

/** Where an outline item goes, as the app reads it in (`destTarget` in pdf-core, `outlineBookmarks`). */
function targetOf(doc: PDFDocument, item: PDFDict): Target {
  const action = item.lookupMaybe(key('A'), PDFDict);
  const dest = destinationArray(doc, item.get(key('Dest')) ?? (action?.get(key('S')) === key('GoTo') ? action.get(key('D')) : undefined));
  const nowhere: Target = { pageIndex: 0, rect: null, zoom: 0 };
  if (!dest || !dest.size()) return nowhere;
  const first = dest.get(0);
  const pageIndex = first instanceof PDFNumber ? first.asNumber() : doc.getPages().findIndex((p) => p.ref === first);
  const page = doc.getPages()[pageIndex];
  if (!page) return nowhere;
  // User space to page space: the inverse of the matrix, whose linear part only turns and mirrors.
  const [a, b, c, d, e, f] = pageMatrix(page);
  const det = a * d - b * c;
  const toPage = (x: number, y: number): [number, number] => [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det];
  const number = (i: number): number | null => {
    const value = i < dest.size() ? dest.lookup(i) : undefined;
    return value instanceof PDFNumber ? value.asNumber() : null;
  };
  const view = dest.size() > 1 ? dest.get(1) : undefined;
  if (view === key('FitR')) {
    const p = toPage(number(2) ?? 0, number(3) ?? 0);
    const q = toPage(number(4) ?? 0, number(5) ?? 0);
    return { pageIndex, rect: { x: Math.min(p[0], q[0]), y: Math.min(p[1], q[1]), w: Math.abs(q[0] - p[0]), h: Math.abs(q[1] - p[1]) }, zoom: 0 };
  }
  if (view !== key('XYZ')) return { pageIndex, rect: null, zoom: 0 };
  const x = number(2);
  const y = number(3);
  const at = toPage(x ?? 0, y ?? 0);
  const rect = x === null && y === null ? null : { x: x === null ? 0 : at[0], y: y === null ? 0 : at[1], w: 0, h: 0 };
  return { pageIndex, rect, zoom: Math.max(0, number(4) ?? 0) };
}

/** Near enough: PDFium reads numbers as 32-bit floats. */
const near = (a: number, b: number) => Math.abs(a - b) < 0.05;

const sameRect = (a: Bookmark['rect'], b: Bookmark['rect']) =>
  a && b ? near(a.x, b.x) && near(a.y, b.y) && near(a.w, b.w) && near(a.h, b.h) : !a && !b;

function sameJump(doc: PDFDocument, item: PDFDict, bookmark: Bookmark): boolean {
  const wanted = bookmark.action;
  if (!wanted) {
    const target = targetOf(doc, item);
    return target.pageIndex === bookmark.pageIndex && sameRect(target.rect, bookmark.rect) && near(target.zoom, bookmark.zoom ?? 0);
  }
  // The app reads no actions in, so one here was chosen in the working copy: is it the file's?
  const action = item.lookupMaybe(key('A'), PDFDict);
  if (wanted.kind === 'url') return action?.get(key('S')) === key('URI') && textOf(action.lookup(key('URI'))) === wanted.url;
  if (wanted.kind === 'file') {
    if (action?.get(key('S')) !== key('GoToR') || textOf(action.lookup(key('F'))) !== wanted.name) return false;
    const page = action.lookupMaybe(key('D'), PDFArray)?.lookup(0);
    return page instanceof PDFNumber && page.asNumber() === wanted.pageIndex;
  }
  return false;
}

/** Whether the file's outline has these bookmarks: the same titles, nesting, and places they go. */
export function outlineMatches(doc: PDFDocument, bookmarks: readonly Bookmark[]): boolean {
  const seen = new Set<PDFDict>();
  const level = (parent: PDFDict | undefined, wanted: readonly Bookmark[]): boolean => {
    let item = parent?.lookupMaybe(key('First'), PDFDict);
    let i = 0;
    for (; item && !seen.has(item); item = item.lookupMaybe(key('Next'), PDFDict)) {
      seen.add(item);
      const bookmark = wanted[i++];
      if (!bookmark || (textOf(item.lookup(key('Title'))) ?? '').trim() !== bookmark.title.trim()) return false;
      if (!sameJump(doc, item, bookmark) || !level(item, bookmark.children)) return false;
    }
    return i === wanted.length;
  };
  return level(doc.catalog.lookupMaybe(key('Outlines'), PDFDict), bookmarks);
}

function roman(n: number): string {
  let out = '';
  for (const [value, digits] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as const) {
    for (; n >= value; n -= value) out += digits;
  }
  return out;
}

const letters = (n: number): string => String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);

/** Each page's label from the file's /PageLabels number tree, or null where it gives none. */
export function pageLabelsOfFile(doc: PDFDocument): (string | null)[] {
  const ranges: [number, PDFDict][] = [];
  const seen = new Set<PDFDict>();
  const walk = (node: PDFDict | undefined) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    const nums = node.lookupMaybe(key('Nums'), PDFArray);
    for (let i = 0; nums && i + 1 < nums.size(); i += 2) ranges.push([nums.lookup(i, PDFNumber).asNumber(), nums.lookup(i + 1, PDFDict)]);
    const kids = node.lookupMaybe(key('Kids'), PDFArray);
    for (let i = 0; kids && i < kids.size(); i++) walk(kids.lookup(i, PDFDict));
  };
  walk(doc.catalog.lookupMaybe(key('PageLabels'), PDFDict));
  ranges.sort((a, b) => a[0] - b[0]);
  return doc.getPages().map((_, i) => {
    const range = ranges.findLast(([start]) => start <= i);
    if (!range) return null;
    const [start, entry] = range;
    const n = (entry.lookupMaybe(key('St'), PDFNumber)?.asNumber() ?? 1) + i - start;
    const style = entry.get(key('S'));
    const counted =
      style === key('D') ? String(n)
      : style === key('R') ? roman(n).toUpperCase()
      : style === key('r') ? roman(n)
      : style === key('A') ? letters(n).toUpperCase()
      : style === key('a') ? letters(n)
      : '';
    return `${textOf(entry.lookup(key('P'))) ?? ''}${counted}` || null;
  });
}
