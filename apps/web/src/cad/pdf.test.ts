import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { decodePdfStream } from '@nb/markup/inflate';
import { writePdf } from './pdf';

const fonts = Object.fromEntries(['sans', 'serif', 'mono'].map((key, i) => [key,
  new Uint8Array(readFileSync(new URL(`../../public/fonts/Liberation${['Sans', 'Serif', 'Mono'][i]}-Regular.ttf`, import.meta.url))),
])) as Record<'sans' | 'serif' | 'mono', Uint8Array>;

type Unit = 'mm' | 'cm' | 'm' | 'km' | 'in' | 'ft';

async function written(unit: Unit, feetInches = false, prims: unknown[] = []) {
  const pageScale = { label: '1:1', ratio: 1, standard: true, unit, feetInches, unitsPerPoint: 1 };
  const sheet = { name: 'Model', width: 100, height: 100, prims, viewports: [], pageScale, scaleChecks: [] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return PDFDocument.load(await writePdf([sheet as any], fonts, { title: 'Units', source: 'synthetic' }));
}

/** The /Measure number formats ('X' is what the viewer reads for the scale, 'D' the distance format). */
async function formats(unit: Unit, feetInches = false) {
  const doc = await written(unit, feetInches);
  const vp = doc.getPage(0).node.lookup(PDFName.of('VP'), PDFArray).lookup(0, PDFDict);
  const measure = vp.lookup(PDFName.of('Measure'), PDFDict);
  const read = (key: string) =>
    measure.lookup(PDFName.of(key), PDFArray).asArray().map((_, i) => {
      const nf = measure.lookup(PDFName.of(key), PDFArray).lookup(i, PDFDict);
      return { d: nf.lookup(PDFName.of('D'), PDFNumber).asNumber(), c: nf.lookup(PDFName.of('C'), PDFNumber).asNumber() };
    });
  return { x: read('X'), d: read('D') };
}

test('metric lengths show whole mm in mm and cm drawings, whole cm in metres, whole metres in km; other units keep two decimals', async () => {
  // /D is 10^decimals: 1 = none, 10 = one, 100 = two, 1000 = three. The viewer reads X[0].D for the scale.
  for (const [unit, d] of [['mm', 1], ['cm', 10], ['m', 100], ['km', 1000], ['in', 100]] as const) {
    const f = await formats(unit);
    assert.equal(f.x[0]!.d, d, `${unit} X[0].D`);
    assert.equal(f.d[0]!.d, d, `${unit} D[0].D`);
  }
});

test('feet and inches keep whole feet and sixteenths of an inch', async () => {
  const f = await formats('ft', true);
  assert.deepEqual(f.x.map((n) => n.d), [1, 16]);
  assert.deepEqual(f.x.map((n) => n.c), [1, 12]);
});

test('a cut dashed line is written with its dash phase', async () => {
  const stroke = { k: 'stroke', d: [['M', 10, 10], ['L', 50, 10]], rgb: [0, 0, 0], layer: 'L', width: 1, dash: [4, 2], phase: 3 };
  const doc = await written('mm', false, [stroke]);
  const contents = doc.getPage(0).node.lookup(PDFName.of('Contents'));
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
  const text = streams.map((s) => Buffer.from(decodePdfStream(s as PDFRawStream)).toString('latin1')).join(String.fromCharCode(10));
  assert.ok(text.includes('[4 2] 3 d'), text);
});
