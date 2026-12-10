import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup } from '@nb/markup';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { derivedFileBytes, type DraftContents } from './derivedFile.ts';

const buffer = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;

/** One page with two note-bearing square annotations, and the data Unflatten would read. */
async function sourcePdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  for (const [text, y] of [['Kept note', 100], ['Removed note', 300]] as const) {
    page.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [100, y, 200, y + 50], Contents: PDFString.of(text) })));
  }
  doc.catalog.set(PDFName.of('NBFlattened'), PDFHexString.fromText('[{"comment":"Hidden copy"}]'));
  return buffer(await doc.save());
}

/** Every annotation-like note anywhere in the file, referenced or not. */
async function notes(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    const contents = object.get(PDFName.of('Contents'));
    if (contents instanceof PDFString || contents instanceof PDFHexString) out.push(contents.decodeText());
  }
  return out.sort();
}

const annotCount = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size() ?? 0;

const contents = (markups: Markup[], imported: Record<number, number[]>): DraftContents => ({
  all: () => markups,
  importedAnnotations: () => imported,
  importedSpaces: () => ({}),
  scaleFor: () => ({ unitsPerPoint: 1, unit: 'ft' }) as unknown as ReturnType<DraftContents['scaleFor']>,
  allViewports: () => [],
  columnSet: () => ({ columns: [], statuses: [] }),
});

const markup = (id: string, extra: Partial<Markup> = {}): Markup =>
  ({
    id,
    type: 'rect',
    pageIndex: 0,
    points: [[100, 642], [200, 692]],
    style: { stroke: '#dc2626', fill: null, width: 1, opacity: 1 },
    author: 'Ada',
    createdAt: 1,
    status: 'none',
    comment: '',
    subject: '',
    ...extra,
  }) as Markup;

test('markups added on this device are not written into the issued file', async () => {
  const out = await derivedFileBytes(await sourcePdf(), contents([markup('mine', { comment: 'Only on this device' })], {}));
  assert.equal(await annotCount(out), 2);
  assert.deepEqual(await notes(out), ['Kept note', 'Removed note']);
});

test('an annotation of the file deleted in the working copy is gone from the issued file, object and all', async () => {
  const kept = markup('pdf-0-0', { comment: 'Kept note', pdfAnnot: { index: 0 } as Markup['pdfAnnot'] });
  const out = await derivedFileBytes(await sourcePdf(), contents([kept, markup('mine', { comment: 'Only on this device' })], { 0: [0, 1] }));
  assert.equal(await annotCount(out), 1);
  assert.deepEqual(await notes(out), ['Kept note']);
});

test('the copy of flattened markups kept for Unflatten does not go with the issued file', async () => {
  const out = await derivedFileBytes(await sourcePdf(), contents([], {}));
  const doc = await PDFDocument.load(out);
  assert.equal(doc.catalog.has(PDFName.of('NBFlattened')), false);
  assert.equal(doc.getPageCount(), 1);
});
