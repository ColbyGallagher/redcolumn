import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { MAX_PHOTOS } from './photos.ts';
import { summaryPdf, type SummaryRow } from './summary.ts';

// A 1 x 1 PNG.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==', 'base64'));

/** The summary's page count, and how many pictures its pages place. */
const summary = async (photos: SummaryRow['photos']) => {
  const bytes = await summaryPdf({ title: 'T', columns: [{ label: 'Subject', width: 100 }], rows: [{ cells: ['a'], photos }] });
  const doc = await PDFDocument.load(bytes);
  let images = 0;
  for (const page of doc.getPages()) {
    const placed = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    for (const ref of placed?.values() ?? []) {
      const object = doc.context.lookup(ref);
      if (object instanceof PDFRawStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) images++;
    }
  }
  return { pages: doc.getPageCount(), images };
};

test('photos that will not decode are left out, not failing the summary', async () => {
  const bad = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(await summary([{ bytes: bad, kind: 'jpg' }, { bytes: bad, kind: 'png' }, { bytes: PNG, kind: 'png' }]), { pages: 1, images: 1 });
});

test('a row with more photos than a page holds runs on, and no more than the limit are drawn', async () => {
  const many = Array.from({ length: MAX_PHOTOS + 100 }, () => ({ bytes: PNG, kind: 'png' as const }));
  // 720 pt of width takes 7 photos of 96 pt (3 pt apart), so 50 photos are 8 strips of 75 pt:
  // 600 pt, more than one 612 pt page less its margins and header, and less than two.
  assert.deepEqual(await summary(many), { pages: 2, images: MAX_PHOTOS });
});
