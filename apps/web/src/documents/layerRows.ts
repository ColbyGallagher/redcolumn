// The Layers panel's list, kept out of the component so it can be tested without a browser.
import type { PdfLayer } from './layers';

/** One row of the Layers panel: a PDF layer (`pdf:<id>`) or a markup layer (`mk:<name>`). */
export interface Row {
  key: string;
  name: string;
  depth: number;
  /** Locked by the file itself (PDF layers). */
  fileLocked: boolean;
  /** Markups on the layer (markup layers, and PDF layers that markups are on). */
  count?: number;
  /** For a PDF layer that markups are also on (by name): that markup layer, listed here instead of in a row of its own. */
  markup?: { name: string; count: number };
  children: Row[];
}

export const pdfKey = (id: string) => `pdf:${id}`;
export const mkKey = (name: string) => `mk:${name}`;

/**
 * The PDF's layers as a tree (by depth), then the markup layers in the order arranged in the panel.
 * `added` are markup layers added in the panel; `order` is the arranged order of markup layers.
 */
export function buildLayerRows(
  pdfLayers: readonly PdfLayer[],
  markupLayers: readonly { name: string; count: number }[],
  added: readonly string[],
  order: readonly string[],
): Row[] {
  const counts = new Map(markupLayers.map((l) => [l.name, l.count]));
  // Markups on a PDF layer (an annotation with /OC, as saved here and by Revu) come back with that
  // layer's name, so a markup layer named as a PDF layer is that layer: it is listed once, on the
  // first PDF layer of the name.
  const pdfNames = new Set(pdfLayers.map((l) => l.name));
  const merged = new Set<string>();
  const roots: Row[] = [];
  const stack: Row[] = [];
  for (const l of pdfLayers) {
    const row: Row = { key: pdfKey(l.id), name: l.name, depth: l.depth, fileLocked: l.locked, children: [] };
    const count = counts.get(l.name);
    if (l.name && count !== undefined && !merged.has(l.name)) {
      merged.add(l.name);
      row.count = count;
      row.markup = { name: l.name, count };
    }
    while (stack.length && stack[stack.length - 1]!.depth >= l.depth) stack.pop();
    (stack.length ? stack[stack.length - 1]!.children : roots).push(row);
    stack.push(row);
  }
  const names = [...markupLayers.map((l) => l.name), ...added.filter((n) => !counts.has(n))].filter(
    (n) => !n || !pdfNames.has(n),
  );
  const rank = (n: string) => {
    const i = order.indexOf(n);
    return i < 0 ? order.length + names.indexOf(n) : i;
  };
  for (const name of names.sort((a, b) => rank(a) - rank(b))) {
    roots.push({
      key: mkKey(name),
      name: name || '(No Layer)',
      depth: 0,
      fileLocked: false,
      count: counts.get(name) ?? 0,
      children: [],
    });
  }
  return roots;
}

/**
 * Hidden layer keys as the panel lists them. A markup layer named as a PDF layer has no row of its
 * own, so hiding it (`mk:<name>`: from before the PDF's layers were read, or in a saved
 * configuration) means hiding the PDF layers of that name, which hides the markups with them.
 */
export function asListed(keys: Iterable<string>, pdfLayers: readonly PdfLayer[]): Set<string> {
  const out = new Set<string>();
  for (const k of keys) {
    const name = k.startsWith('mk:') ? k.slice(3) : '';
    const same = name ? pdfLayers.filter((l) => l.name === name) : [];
    if (same.length) same.forEach((l) => out.add(pdfKey(l.id)));
    else out.add(k);
  }
  return out;
}
