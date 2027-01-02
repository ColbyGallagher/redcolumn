// Cut and Erase Content: PDFium can only remove whole objects (and cut stroked lines), so a filled
// shape or an embedded drawing reaching outside the area stays on the page. Its part inside the area is
// hidden by clipping the page's content to everything but the area. The data stays in the file, so
// Redaction never does this.
import { PDFArray, PDFDocument, PDFName, clipEvenOdd, closePath, endPath, lineTo, moveTo, popGraphicsState, pushGraphicsState, rectangle, type PDFOperator } from 'pdf-lib';

/** The areas to hide on one page, each an outline in the page's own (user space) coordinates. */
export interface HiddenAreas {
  pageIndex: number;
  areas: [number, number][][];
}

/** Larger than any page: PDF pages are at most 14400 units across. */
const FAR = 30000;

export async function hideAreas(bytes: ArrayBuffer, pages: readonly HiddenAreas[]): Promise<ArrayBuffer> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const { context } = doc;
  const stream = (operators: PDFOperator[]) => context.register(context.contentStream(operators));
  for (const { pageIndex, areas } of pages) {
    const node = doc.getPage(pageIndex).node;
    const contents = node.get(PDFName.of('Contents'));
    if (!contents) continue;
    const resolved = context.lookup(contents);
    const streams = resolved instanceof PDFArray ? resolved.asArray() : [contents];
    // One clip for each area, so areas that overlap do not uncover each other.
    const start = [pushGraphicsState()];
    for (const [first, ...rest] of areas) {
      if (!first) continue;
      start.push(rectangle(-FAR, -FAR, 2 * FAR, 2 * FAR), moveTo(...first), ...rest.map((p) => lineTo(...p)), closePath(), clipEvenOdd(), endPath());
    }
    // This q takes a stray Q in the page's own content, so that it cannot drop the clip.
    start.push(pushGraphicsState());
    // A new array: the old one may be shared with another page.
    node.set(PDFName.of('Contents'), context.obj([stream(start), ...streams, stream([popGraphicsState(), popGraphicsState()])]));
  }
  return (await doc.save()).slice().buffer;
}
