import assert from 'node:assert/strict';
import test from 'node:test';
import { MarkupStore, type Viewport } from '@nb/markup';
import { exportWithAnnotations } from '@nb/markup/export';
import type { Scale } from '@nb/measure';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { structureOptions } from './structureOptions.ts';

/*
 * What an ordinary save (File > Save As, no server involved) must not lose. It takes the options
 * that carry a file's links, scales and bookmarks from `structureOptions`.
 */

const buffer = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;
const scale = (metersPerPoint: number): Scale => ({ metersPerPoint, unit: 'm', label: 'Calibrated', feetInches: false, precision: 2 });
const detail: Viewport = { id: 'v1', pageIndex: 0, name: 'Detail A', rect: { x: 100, y: 100, w: 200, h: 150 }, scale: scale(0.005) };

/** Two pages: the first scaled, with a viewport and a link to the second, and a bookmark to the second. */
async function drawing(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const first = doc.addPage([612, 792]);
  const second = doc.addPage([612, 792]);
  first.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [100, 100, 200, 130], Border: [0, 0, 0], Dest: [second.ref, 'Fit'] })));
  const [root, item] = [doc.context.nextRef(), doc.context.nextRef()];
  doc.context.assign(root, doc.context.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
  doc.context.assign(item, doc.context.obj({ Title: PDFString.of('Roof plan'), Parent: root, Dest: [second.ref, 'Fit'] }));
  doc.catalog.set(PDFName.of('Outlines'), root);
  return buffer(await exportWithAnnotations(buffer(await doc.save()), [], { pageScales: { 0: scale(0.01) }, viewports: [detail] }));
}

test('saving a document keeps its link between pages, its page scale and viewport, and its bookmark', async () => {
  const store = await MarkupStore.open('structure', { persist: false });
  // What opening the file above reads into the store.
  store.importAnnotations(
    [],
    [{ id: 'pdf-0-0', pageIndex: 0, rect: { x: 100, y: 662, w: 100, h: 30 }, label: 'PDF link', kind: 'sheet', detail: null, targetPage: 1, targetRect: null, confidence: 1 }],
    { 0: [0] },
    { scales: { 0: scale(0.01) }, viewports: [detail], pageCount: 2 },
  );
  store.importOutline([{ id: 'b1', title: 'Roof plan', pageIndex: 1, rect: null, children: [] }]);

  const out = await exportWithAnnotations(await drawing(), store.all(), structureOptions(store, 2));
  const doc = await PDFDocument.load(out);
  const [first, second] = doc.getPages();

  const links = (first!.node.Annots()?.asArray() ?? []).map((a) => doc.context.lookup(a, PDFDict)).filter((a) => a.get(PDFName.of('Subtype')) === PDFName.of('Link'));
  assert.equal(links.length, 1);
  assert.equal(links[0]!.lookup(PDFName.of('Dest'), PDFArray).get(0), second!.ref);

  // The page's own scale and the viewport's, as the metres one point stands for.
  const scales = first!.node.lookup(PDFName.of('VP'), PDFArray).asArray().map((entry) => {
    const measure = doc.context.lookup(entry, PDFDict).lookup(PDFName.of('Measure'), PDFDict);
    return Number(measure.lookup(PDFName.of('X'), PDFArray).lookup(0, PDFDict).lookup(PDFName.of('C'), PDFNumber).asNumber().toPrecision(3));
  });
  assert.deepEqual(scales.sort(), [0.005, 0.01]);

  const bookmark = doc.catalog.lookup(PDFName.of('Outlines'), PDFDict).lookup(PDFName.of('First'), PDFDict);
  assert.equal(bookmark.lookup(PDFName.of('Title'), PDFString, PDFHexString).decodeText(), 'Roof plan');
  assert.equal(bookmark.lookup(PDFName.of('Dest'), PDFArray).get(0), second!.ref);
});
