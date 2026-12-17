import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { writePdf } from './pdf';

const fonts = Object.fromEntries(['sans', 'serif', 'mono'].map((key, i) => [key,
  new Uint8Array(readFileSync(new URL(`../../public/fonts/Liberation${['Sans', 'Serif', 'Mono'][i]}-Regular.ttf`, import.meta.url))),
])) as Record<'sans' | 'serif' | 'mono', Uint8Array>;

/** The /D precision of the page scale's distance format, read back from the written PDF. */
async function precision(unit: 'mm' | 'cm' | 'm' | 'km' | 'in') {
  const pageScale = { label: '1:1', ratio: 1, standard: true, unit, feetInches: false, unitsPerPoint: 1 };
  const sheet = { name: 'Model', width: 100, height: 100, prims: [], viewports: [], pageScale, scaleChecks: [] };
  const doc = await PDFDocument.load(await writePdf([sheet], fonts, { title: 'Units', source: 'synthetic' }));
  const vp = doc.getPage(0).node.lookup(PDFName.of('VP'), PDFArray).lookup(0, PDFDict);
  const d = vp.lookup(PDFName.of('Measure'), PDFDict).lookup(PDFName.of('D'), PDFArray).lookup(0, PDFDict);
  return d.lookup(PDFName.of('D'), PDFNumber).asNumber();
}

test('metric lengths show whole mm and cm, cm in metres and mm-precision in km; other units keep two decimals', async () => {
  assert.equal(await precision('mm'), 1);
  assert.equal(await precision('cm'), 10);
  assert.equal(await precision('m'), 100);
  assert.equal(await precision('km'), 1000);
  assert.equal(await precision('in'), 100);
});
