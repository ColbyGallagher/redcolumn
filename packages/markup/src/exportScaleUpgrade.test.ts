import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFContext, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString, type PDFObject } from 'pdf-lib';
import { importViewports } from './bluebeam.ts';
import { exportWithAnnotations, pageMatrix } from './export.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { assertValidPdf } from '../test/qpdf.ts';

type LiteralObject = NonNullable<Parameters<PDFContext['flateStream']>[1]>;

// The page scales redcolumn up to 0.2.2 wrote have no /TargetUnitConversion, and /R is the label
// ("1:100"), so Revu takes the page as unscaled (#855). They are built here by hand, key for key as
// that version's writer built them.

// One point of paper is 0.0254 / 72 m. At 1:100 in mm, /X is 100 times that in mm per point; at
// 1:50 in m, it is 50 times that in metres per point.
const MM_PER_POINT = 25.4 / 72;
const X_100_MM = 100 * MM_PER_POINT;
const X_50_M = (50 * MM_PER_POINT) / 1000;

const format = (unit: string, factor: number): LiteralObject => ({ Type: 'NumberFormat', U: PDFString.of(unit), C: factor, D: 100 });

/** A /Measure as 0.2.2 wrote it for a metric scale. */
function oldMeasure(unit: 'mm' | 'm', label: string, x: number, more: { y?: number; area?: [string, number]; volume?: [string, number] } = {}): LiteralObject {
  const [areaName, areaFactor] = more.area ?? [unit === 'm' ? 'sq m' : 'sq mm', 1];
  const [volumeName, volumeFactor] = more.volume ?? [unit === 'm' ? 'cu m' : 'cu mm', 1];
  return {
    Type: 'Measure',
    Subtype: 'RL',
    R: PDFString.of(label),
    X: [format(unit, x)],
    ...(more.y ? { Y: [format(unit, more.y)] } : {}),
    D: [format(unit, 1)],
    A: [format(areaName, areaFactor)],
    V: [format(volumeName, volumeFactor)],
    T: [{ Type: 'NumberFormat', U: PDFHexString.fromText('°'), C: 1, D: 10 }],
  };
}

const PAGE: [number, number] = [612, 792];
const wholePage = (measure: LiteralObject): LiteralObject => ({ Type: 'Viewport', BBox: [0, 0, ...PAGE], Measure: measure });
const detail = (measure: LiteralObject): LiteralObject => ({ Type: 'Viewport', BBox: [50, 60, 250, 260], Name: PDFHexString.fromText('Detail A'), Measure: measure });
const geospatial: LiteralObject = {
  Type: 'Viewport',
  BBox: [300, 300, 500, 500],
  Name: PDFHexString.fromText('Site map'),
  Measure: { Type: 'Measure', Subtype: 'GEO', Bounds: [0, 0, 0, 1, 1, 1, 1, 0], GPTS: [10, 20, 10.001, 20, 10.001, 20.001, 10, 20.001], LPTS: [0, 0, 0, 1, 1, 1, 1, 0], GCS: { Type: 'GEOGCS', EPSG: 4326 } },
};

async function fileWith(...viewports: LiteralObject[]): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  doc.addPage(PAGE).node.set(PDFName.of('VP'), doc.context.obj(viewports.map((v) => doc.context.obj(v))));
  return (await doc.save()).slice().buffer;
}

/** The scales redcolumn reads from the file, as the app holds them after opening it. */
async function scalesOf(bytes: ArrayBuffer | Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const page = (await readPdfExtras(bytes.slice(0)))!.pages[0]!;
  return importViewports(0, { ...page, matrix: pageMatrix(doc.getPage(0)), width: PAGE[0], height: PAGE[1] });
}

/** Opens and saves the file with nothing changed. */
async function resave(bytes: ArrayBuffer, more: Parameters<typeof exportWithAnnotations>[2] = {}) {
  const { scale, viewports } = await scalesOf(bytes);
  const out = await exportWithAnnotations(bytes.slice(0), [], { pageScales: scale ? { 0: scale } : {}, viewports, ...more });
  await assertValidPdf(out);
  return out.slice().buffer;
}

const vpOf = async (bytes: ArrayBuffer) => (await PDFDocument.load(bytes)).getPage(0).node.lookup(PDFName.of('VP'), PDFArray);
const vpText = async (bytes: ArrayBuffer) => (await vpOf(bytes)).toString();
const measureOf = (vp: PDFArray, i: number) => vp.lookup(i, PDFDict).lookup(PDFName.of('Measure'), PDFDict);
const textOf = (v: PDFObject | undefined) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : undefined);

/** Everything in the /Measure but the two entries the upgrade writes. */
function rest(measure: PDFDict): string {
  return measure.entries().filter(([k]) => !['/R', '/TargetUnitConversion'].includes(k.toString())).map(([k, v]) => `${k.toString()} ${v.toString()}`).join('\n');
}

test('a page scale and viewport saved by 0.2.2 gain what Revu needs, and keep everything else', async () => {
  const old = await fileWith(
    wholePage(oldMeasure('mm', '1:100', X_100_MM, { area: ['m²', 1e-6], volume: ['m³', 1e-9] })),
    // Its own vertical scale, twice the horizontal.
    detail(oldMeasure('m', '1:50', X_50_M, { y: 2 * X_50_M })),
    geospatial,
  );
  const saved = await resave(old);
  const [before, after] = [await vpOf(old), await vpOf(saved)];
  assert.equal(after.size(), 3);
  // A metric ratio is worded in millimetres whatever /X's unit, as for a new save.
  const expected = [
    { r: '1 mm = 100 mm', conversion: MM_PER_POINT },
    { r: '1 mm = 50 mm', conversion: MM_PER_POINT / 1000 },
  ];
  expected.forEach(({ r, conversion }, i) => {
    const m = measureOf(after, i);
    assert.equal(textOf(m.lookup(PDFName.of('R'))), r);
    assert.ok(Math.abs(m.lookup(PDFName.of('TargetUnitConversion'), PDFNumber).asNumber() - conversion) < 1e-12);
    assert.equal(rest(m), rest(measureOf(before, i)));
    for (const key of ['Type', 'BBox', 'Name']) assert.equal(after.lookup(i, PDFDict).get(PDFName.of(key))?.toString(), before.lookup(i, PDFDict).get(PDFName.of(key))?.toString(), key);
  });
  assert.equal(after.lookup(2, PDFDict).toString(), before.lookup(2, PDFDict).toString());
  assert.deepEqual(await scalesOf(saved), await scalesOf(old));
});

test('the second save of an upgraded file changes nothing in its viewports', async () => {
  const once = await resave(await fileWith(wholePage(oldMeasure('mm', '1:100', X_100_MM)), detail(oldMeasure('m', '1:50', X_50_M))));
  assert.equal(await vpText(await resave(once)), await vpText(once));
});

test("Revu's own records, which have /TargetUnitConversion, stay as they are", async () => {
  const revu = { ...oldMeasure('mm', '1 mm = 100 mm', X_100_MM), TargetUnitConversion: MM_PER_POINT };
  // Even with an /R we would not write.
  const relabelled = { ...oldMeasure('m', '1:50', X_50_M), TargetUnitConversion: MM_PER_POINT / 1000 };
  const file = await fileWith(wholePage(revu), detail(relabelled));
  assert.equal(await vpText(await resave(file)), await vpText(file));
});

test("another program's records stay as they are", async () => {
  const ours = () => oldMeasure('mm', '1:100', X_100_MM);
  const without = (key: string) => Object.fromEntries(Object.entries(ours()).filter(([k]) => k !== key)) as LiteralObject;
  const theirs: [string, LiteralObject][] = [
    ['only /X, /D and /A, as the PDF specification requires', wholePage(Object.fromEntries(Object.entries(without('V')).filter(([k]) => k !== 'T')) as LiteralObject)],
    ['no /T', wholePage(without('T'))],
    ['a key we never wrote in /Measure', wholePage({ ...ours(), O: [0, 0] })],
    ['a key we never wrote in a number format', wholePage({ ...ours(), X: [{ ...format('mm', X_100_MM), F: 'D' }] })],
    ['another precision', wholePage({ ...ours(), D: [{ ...format('mm', 1), D: 1000 }] })],
    ['a second unit under /D', wholePage({ ...ours(), D: [format('mm', 1), format('mm', 1)] })],
    ['a key we never wrote in the viewport', { ...wholePage(ours()), NM: PDFString.of('abc') }],
  ];
  for (const [what, viewport] of theirs) {
    const file = await fileWith(viewport);
    assert.equal(await vpText(await resave(file)), await vpText(file), what);
  }
});

test('a save that appends to a signed file leaves an old scale as it is: nobody changed it', async () => {
  // A certified file may allow no changes, and the app refuses a save that adds any. What a save through `open` (a signed file) has changed, by object.
  const changes = async (bytes: ArrayBuffer) => {
    const changed: string[] = [];
    const out = await resave(bytes, {
      open: async (original) => {
        const doc = await PDFDocument.load(original, { updateMetadata: false });
        const all = () => new Map(doc.context.enumerateIndirectObjects().map(([ref, obj]) => [ref, obj.toString()]));
        const before = all();
        return {
          doc,
          save: async () => {
            await doc.flush();
            for (const [ref, text] of all()) if (before.get(ref) !== text) changed.push(ref === doc.getPage(0).ref ? 'page' : ref.toString());
            return doc.save();
          },
        };
      },
    });
    return { out, changed };
  };
  const old = await fileWith(wholePage(oldMeasure('mm', '1:100', X_100_MM)));
  const { out, changed } = await changes(old);
  assert.deepEqual(changed, []);
  assert.equal(await vpText(out), await vpText(old));
});
