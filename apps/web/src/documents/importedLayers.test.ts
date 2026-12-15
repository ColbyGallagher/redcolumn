import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { layersOnPages, readLayers } from './layers.ts';
import { appendPages, replacePages, splitPdf, splitPdfBySize } from './pageTools.ts';
import { reduceFileSize } from './process.ts';
import { insertedPages, keepExtractedLayers, keepInsertedLayers } from './importedLayers.ts';

/** A one-page document with a shown layer `a` and a hidden, locked layer `b`. */
async function sheet(a: string, b: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const ctx = doc.context;
  const [x, y] = [a, b].map((name) => ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(name) })));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Properties: { oc1: x!, oc2: y! } }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [x!, y!], D: { Order: [x!, [y!]], OFF: [y!], Locked: [y!] } }));
  return (await doc.save()).slice().buffer as ArrayBuffer;
}

/** Like PDFium's import: the pages and their layer objects arrive, the layer list does not. */
async function imported(first: ArrayBuffer, ...rest: ArrayBuffer[]) {
  const doc = await PDFDocument.load(first);
  for (const bytes of rest) for (const p of await doc.copyPages(await PDFDocument.load(bytes), [0])) doc.addPage(p);
  return (await doc.save()).slice().buffer as ArrayBuffer;
}

const append = (source: number) => ({ type: 'insert' as const, source, at: Number.MAX_SAFE_INTEGER });

test('combined documents keep every layer, with its state and place', async () => {
  const [one, two, three] = [await sheet('A1', 'B1'), await sheet('A2', 'B2'), await sheet('A3', 'B3')];
  const raw = await imported(one, two, three);
  assert.equal((await readLayers(raw)).length, 2);
  const out = await keepInsertedLayers(raw, 1, [append(0), append(1)], [two, three]);
  assert.deepEqual((await readLayers(out)).map((l) => [l.name, l.on, l.locked, l.depth]), ['1', '2', '3'].flatMap((n) => [
    [`A${n}`, true, false, 0],
    [`B${n}`, false, true, 1],
  ]));
  assert.deepEqual((await layersOnPages(out)).map((ids) => ids.length), [2, 2, 2]);
});

test('layers are added to a document that had none', async () => {
  const plain = await PDFDocument.create();
  plain.addPage([200, 200]);
  const base = (await plain.save()).slice().buffer as ArrayBuffer;
  const two = await sheet('A', 'B');
  const out = await keepInsertedLayers(await imported(base, two), 1, [append(0)], [two]);
  assert.deepEqual((await readLayers(out)).map((l) => l.name), ['A', 'B']);
});

test('inserted pages are followed through other page operations', () => {
  assert.deepEqual(insertedPages(2, [{ type: 'insert', source: 0, at: 1 }, { type: 'delete', pages: [0] }], [2]), [{ source: 0, page: 0 }, { source: 0, page: 1 }, null]);
});

const names = async (bytes: ArrayBuffer | Uint8Array) => (await readLayers(bytes)).map((l) => `${l.name}${l.on ? '' : ' off'}`);

test('page tools that copy pages keep their layers', async () => {
  const [one, two] = [await sheet('A1', 'B1'), await sheet('A2', 'B2')];
  const both = await appendPages(one, two, [0]);
  assert.deepEqual(await names(both), ['A1', 'B1 off', 'A2', 'B2 off']);
  assert.deepEqual(await names(await replacePages(one, two, [0], [0])), ['A1', 'B1 off', 'A2', 'B2 off']);
  const [first, second] = await splitPdf(both, [[0], [1]]);
  assert.deepEqual(await names(first!), ['A1', 'B1 off']);
  assert.deepEqual(await names(second!), ['A2', 'B2 off']);
  const bySize = await splitPdfBySize(both, 1e7);
  assert.deepEqual(await names(bySize.parts[0]!), ['A1', 'B1 off', 'A2', 'B2 off']);
  assert.deepEqual(await names((await reduceFileSize(both)).bytes), ['A1', 'B1 off', 'A2', 'B2 off']);
});

test('extracted pages keep their layers, once even if the list came along', async () => {
  const one = await sheet('A', 'B');
  const copy = await PDFDocument.create();
  for (const p of await copy.copyPages(await PDFDocument.load(one), [0])) copy.addPage(p);
  const bare = (await copy.save()).slice().buffer as ArrayBuffer;
  assert.deepEqual(await names(await keepExtractedLayers(one, bare, [0])), ['A', 'B off']);
  assert.deepEqual(await names(await keepExtractedLayers(one, one.slice(0), [0])), ['A', 'B off']);
});
