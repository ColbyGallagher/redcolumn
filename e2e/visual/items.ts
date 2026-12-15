// The markups to compare in a PDF, and where each one is on the page as a viewer shows it. Works on
// the generated fixture and on any real file (BLUEBEAM_VISUAL_PDF).
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';

export interface Item {
  name: string;
  pageIndex: number;
  /** [x0, y0, x1, y1] in points on the displayed page, y down. */
  box: [number, number, number, number];
}

export interface PageInfo {
  rotate: number;
  /** Size as displayed. */
  width: number;
  height: number;
}

/** Not markups, or not drawn on the page by redcolumn. */
const SKIP = new Set(['Popup', 'Widget', 'Link']);

export async function readItems(bytes: Uint8Array, names?: Map<string, string>): Promise<{ pages: PageInfo[]; items: Item[] }> {
  const doc = await PDFDocument.load(bytes);
  const pages: PageInfo[] = [];
  const items: Item[] = [];
  for (const [pageIndex, page] of doc.getPages().entries()) {
    const crop = page.getCropBox();
    const rotate = ((page.getRotation().angle % 360) + 360) % 360;
    const turned = rotate % 180 !== 0;
    pages.push({ rotate, width: turned ? crop.height : crop.width, height: turned ? crop.width : crop.height });
    const toView = (px: number, py: number): [number, number] => {
      const x = px - crop.x;
      const y = py - crop.y;
      if (rotate === 90) return [y, x];
      if (rotate === 180) return [crop.width - x, y];
      if (rotate === 270) return [crop.height - y, crop.width - x];
      return [x, crop.height - y];
    };
    const annots = page.node.Annots();
    for (const [index, ref] of (annots?.asArray() ?? []).entries()) {
      const a = doc.context.lookup(ref);
      if (!(a instanceof PDFDict)) continue;
      const get = (key: string) => a.lookup(PDFName.of(key));
      const word = (key: string) => {
        const v = get(key);
        return v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : v instanceof PDFName ? v.decodeText() : '';
      };
      const subtype = word('Subtype');
      // Replies and review states hang off another annotation and draw nothing of their own here.
      const reply = a.get(PDFName.of('IRT')) instanceof PDFRef && word('RT') !== 'Group' && subtype === 'Text';
      if (SKIP.has(subtype) || reply || !get('AP')) continue;
      const rect = get('Rect');
      if (!(rect instanceof PDFArray)) continue;
      const [x0, y0, x1, y1] = rect.asArray().map((v) => (doc.context.lookup(v) as PDFNumber).asNumber()) as [number, number, number, number];
      const [p, q] = [toView(x0, y0), toView(x1, y1)];
      // A real file's markups are named by their subject; hatched ones say so, for accepted.ts.
      const pattern = word('PatternName');
      const name = names?.get(word('NM')) ?? `${pattern ? `hatch ${pattern}` : word('Subj') || subtype} #${index}`;
      items.push({ name, pageIndex, box: [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])] });
    }
  }
  return { pages, items };
}
