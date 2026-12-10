import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePDFRawStream, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, type PDFContext } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { drawMarkup, textBoxLines } from './render.ts';
import type { Markup, Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

// How markups from Bluebeam look here: custom count symbols, translucent shapes and stamps, and
// text boxes of mixed sizes and fonts. Every fixture is made up and built here.

const text = (s: string) => PDFHexString.fromText(s);
const key = (s: string) => PDFName.of(s);
/** A 1 × 1 PNG, standing in for the renderer's picture of an appearance. */
const PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

type Box = [number, number, number, number];
/** A page (400 × 400) holding the annotations `make` describes, each with a drawn appearance. */
async function pdfWith(make: (ctx: PDFContext) => { dict: Record<string, unknown>; rect: Box }[]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const refs: PDFRef[] = [];
  for (const { dict, rect } of make(ctx)) {
    const ap = ctx.register(ctx.stream(`${rect[0]} ${rect[1]} m ${rect[2]} ${rect[3]} l S`, { Type: 'XObject', Subtype: 'Form', BBox: rect }));
    // 'first' stands for the first annotation, which leads a group.
    const lead = dict.IRT === 'first' ? { IRT: refs[0]!, RT: 'Group' } : {};
    refs.push(ctx.register(ctx.obj({ Type: 'Annot', Rect: rect, F: 4, AP: { N: ap }, ...dict, ...lead } as never)));
  }
  page.node.set(key('Annots'), ctx.obj(refs));
  return doc.save();
}

async function annotations(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return (doc.getPage(0).node.Annots()?.asArray() ?? []).map((entry) => ({ doc, ref: entry as PDFRef, d: doc.context.lookup(entry, PDFDict) }));
}
const numbersOf = (d: PDFDict, k: string) => (d.lookup(key(k)) as unknown as { asArray(): PDFNumber[] }).asArray().map((n) => n.asNumber());
const apText = (a: { doc: PDFDocument; d: PDFDict }) => {
  const n = a.d.lookup(key('AP'), PDFDict).lookup(key('N')) as PDFRawStream;
  return new TextDecoder('latin1').decode(decodePDFRawStream(n).decode());
};

/** Opens a file as the app does: the renderer's list of annotations, the raw dictionaries and the appearance pictures. */
async function open(bytes: Uint8Array, pictured: number[] = []) {
  const list = (await annotations(bytes)).map(({ ref, d }, index): ImportableAnnotation => {
    const [x0, y0, x1, y1] = numbersOf(d, 'Rect') as Box;
    return {
      index,
      objectNumber: ref.objectNumber,
      subtype: d.lookup(key('Subtype'), PDFName).decodeText(),
      intent: d.lookupMaybe(key('IT'), PDFName)?.decodeText() ?? '',
      appData: d.lookupMaybe(key('NBData'), PDFString, PDFHexString)?.decodeText() ?? '',
      rect: { x: x0, y: 400 - y1, w: x1 - x0, h: y1 - y0 },
      opacity: d.lookupMaybe(key('CA'), PDFNumber)?.asNumber() ?? 1,
      color: '#ff0000', interior: null, borderWidth: 1, contents: d.lookupMaybe(key('Contents'), PDFString, PDFHexString)?.decodeText() ?? '', author: 'Pat', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
    };
  });
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  extras.appearances = new Map(pictured.map((i) => [`0:${i}`, PICTURE]));
  return importAnnotations(0, list, () => null, extras);
}

const save = async (bytes: Uint8Array, imported: number[], markups: Markup[]) => {
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, markups, { imported: { 0: imported } });
  assertValidPdf(out, 'bluebeam look');
  return out;
};

const moved = (m: Markup, dx: number): Markup => ({ ...m, points: m.points.map(([x, y]): Point => [x + dx, y]) });

// --- Custom count symbols ------------------------------------------------------------------------

/** Two items of a count whose marker is the user's own symbol, 30 wide and 20 tall. */
const customCount = () =>
  pdfWith(() => {
    const item = (x: number, y: number, extra: Record<string, unknown>): { dict: Record<string, unknown>; rect: Box } => ({
      rect: [x, y, x + 30, y + 20],
      dict: { Subtype: 'Polygon', IT: 'PolygonCount', CountStyle: 'Custom', Subj: text('Beacon'), C: [1, 0, 0], IC: [1, 0, 0], Vertices: [x, y, x + 30, y, x + 30, y + 20, x, y + 20], NumCounts: 2, Contents: text('2'), ...extra },
    });
    return [item(100, 200, { NM: text('ONE'), GroupNesting: [PDFString.of('Beacon'), PDFName.of('ONE'), PDFName.of('TWO')] }), item(200, 200, { NM: text('TWO'), IRT: 'first' })];
  });

test('a custom count symbol is drawn as its appearance, not as a circle', async () => {
  const opened = await open(await customCount(), [0, 1]);
  const [count] = opened.markups;
  assert.equal(opened.markups.length, 1);
  assert.equal(count!.points.length, 2);
  assert.equal(count!.style.countSymbol?.image, PICTURE);
  assert.equal(count!.style.countSymbol?.name, 'Beacon');
  assert.equal(count!.style.countSymbol?.aspect, 1.5);
  assert.equal(count!.style.arcRadius, 15, 'half its longer side');
});

test('an unchanged custom count is written back exactly', async () => {
  const bytes = await customCount();
  const opened = await open(bytes, [0, 1]);
  const out = await save(bytes, opened.imported, opened.markups);
  assert.deepEqual((await annotations(out)).map((a) => a.d.toString()), (await annotations(bytes)).map((a) => a.d.toString()));
});

test('a moved custom count keeps its own symbol appearance for other viewers', async () => {
  const bytes = await customCount();
  const opened = await open(bytes, [0, 1]);
  const out = await save(bytes, opened.imported, [moved(opened.markups[0]!, 10)]);
  const items = await annotations(out);
  const before = await annotations(bytes);
  assert.equal(items.length, 2);
  items.forEach((a, i) => {
    assert.equal(a.d.get(key('CountStyle'))?.toString(), '/Custom');
    assert.equal(apText(a), apText(before[i]!));
    const [x0, y0, x1, y1] = numbersOf(before[i]!.d, 'Rect') as Box;
    assert.deepEqual(numbersOf(a.d, 'Rect'), [x0 + 10, y0, x1 + 10, y1]);
  });
});

// --- Translucent stamps --------------------------------------------------------------------------

const stamp = () => pdfWith(() => [{ rect: [100, 100, 200, 180], dict: { Subtype: 'Stamp', Name: 'Seal', CA: 0.5, NM: text('SEAL') } }]);

test('a translucent stamp is not faded twice: its picture already is', async () => {
  const [m] = (await open(await stamp(), [0])).markups;
  assert.equal(m!.type, 'image');
  assert.equal(m!.style.opacity, 1);
});

test('a moved translucent stamp keeps its appearance and its /CA', async () => {
  const bytes = await stamp();
  const opened = await open(bytes, [0]);
  const [a] = await annotations(await save(bytes, opened.imported, [moved(opened.markups[0]!, 10)]));
  assert.equal(a!.d.lookup(key('CA'), PDFNumber).asNumber(), 0.5);
  assert.equal(apText(a!), apText((await annotations(bytes))[0]!));
});

test('a stamp faded here is written as faded', async () => {
  const bytes = await stamp();
  const opened = await open(bytes, [0]);
  const m = opened.markups[0]!;
  const [a] = await annotations(await save(bytes, opened.imported, [{ ...m, style: { ...m.style, opacity: 0.3 } }]));
  assert.equal(a!.d.lookup(key('CA'), PDFNumber).asNumber(), 0.3);
  assert.notEqual(apText(a!), apText((await annotations(bytes))[0]!));
});

// --- Translucent filled shapes -------------------------------------------------------------------

/** A canvas context that records what is painted, with the alpha and compositing in force. */
function recorder(log: string[], name: string) {
  const state: Record<string, unknown> = { globalAlpha: 1, globalCompositeOperation: 'source-over' };
  const stack: Record<string, unknown>[] = [];
  return new Proxy(state, {
    get(_t, p: string) {
      if (p in state) return state[p];
      if (p === 'save') return () => stack.push({ ...state });
      if (p === 'restore') return () => Object.assign(state, stack.pop());
      if (p === 'getTransform') return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
      if (p === 'getLineDash') return () => [];
      if (p === 'canvas') return { width: 800, height: 800 };
      if (p === 'measureText') return (s: string) => ({ width: s.length * 5 });
      return () => {
        if (p === 'fill' || p === 'stroke' || p === 'drawImage') log.push(`${name} ${p} ${state.globalAlpha} ${state.globalCompositeOperation}`);
      };
    },
  }) as unknown as CanvasRenderingContext2D;
}

const rect = (opacity: number): Markup => ({ id: 'r', type: 'rect', pageIndex: 0, points: [[10, 10], [90, 60]], style: { stroke: '#ff0000', fill: '#ff0000', width: 8, opacity }, status: 'none', author: 'Pat', createdAt: 1, modifiedAt: 1 });

function painted(m: Markup): string[] {
  const log: string[] = [];
  const had = Reflect.get(globalThis, 'OffscreenCanvas');
  Reflect.set(globalThis, 'OffscreenCanvas', class {
    getContext() {
      return recorder(log, 'layer');
    }
  });
  try {
    drawMarkup(recorder(log, 'page'), m, 1);
  } finally {
    Reflect.set(globalThis, 'OffscreenCanvas', had);
  }
  return log;
}

test('a translucent border does not darken the fill under it', () => {
  // As PDF paints fill-and-stroke: the border takes the fill's place, then the two go on the page once.
  assert.deepEqual(painted(rect(0.5)), ['layer fill 0.5 source-over', 'layer stroke 1 destination-out', 'layer stroke 0.5 lighter', 'page drawImage 1 source-over']);
});

test('an opaque shape is painted straight onto the page', () => {
  assert.deepEqual(painted(rect(1)), ['page fill 1 source-over', 'page stroke 1 source-over']);
});

// --- Text of mixed sizes and fonts ---------------------------------------------------------------

const CSS = "font:Helvetica 24pt; text-align:left; margin:3pt; line-height:27.6pt; color:#FF0000";
const RC = `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" style="${CSS}"><p style="font-size:24pt; font-family:Helvetica"><span style="font-size:24pt">Big words </span><span style="line-height:13.8pt; font-size:12pt">small <span style="font-family:Times-Roman">serif</span></span></p></body>`;
const mixed = () => pdfWith(() => [{ rect: [50, 100, 350, 300], dict: { Subtype: 'FreeText', DA: PDFString.of('1 0 0 rg /Helv 24 Tf'), DS: text(CSS), RC: text(RC), Contents: text('Big words small serif'), BS: { W: 0 }, NM: text('MIXED') } }]);

test('each part of a text box keeps its own size and font', async () => {
  const [m] = (await open(await mixed())).markups;
  assert.equal(m!.style.fontSize, 24);
  assert.deepEqual(m!.spans, [
    { start: 10, end: 16, style: { size: 12 } },
    { start: 16, end: 21, style: { size: 12, font: 'serif' } },
  ]);
});

test('lines of smaller text sit closer together', () => {
  const m: Markup = { id: 't', type: 'text', pageIndex: 0, points: [[0, 0], [300, 200]], text: 'big\nsmall\nsmall', spans: [{ start: 4, end: 15, style: { size: 12 } }], style: { stroke: '#000000', fill: null, width: 0, opacity: 1, fontSize: 24, lineHeight: 1.15, textMargin: 4 }, status: 'none', author: 'Pat', createdAt: 1, modifiedAt: 1 };
  const lines = textBoxLines(m, (s) => s.length * 12, (s, _b, _i, size) => s.length * (size ?? 24) * 0.5);
  // Helvetica's baseline is 0.931 of the size below a line's top; each baseline is its own line's height on.
  const baselines = lines.map((l) => l.y + 0.931 * (l.size ?? 24));
  assert.ok(Math.abs(baselines[1]! - baselines[0]! - 12 * 1.15) < 1e-6, `${baselines[1]! - baselines[0]!}`);
  assert.ok(Math.abs(baselines[2]! - baselines[1]! - 12 * 1.15) < 1e-6);
  assert.equal(lines[1]!.runs![0]!.width, 5 * 12 * 0.5);
});

test('an edited text box is written with each part at its size and font', async () => {
  const bytes = await mixed();
  const opened = await open(bytes);
  const [a] = await annotations(await save(bytes, opened.imported, [moved(opened.markups[0]!, 5)]));
  const drawn = apText(a!);
  assert.match(drawn, / 24 Tf/);
  assert.match(drawn, / 12 Tf/);
  const rc = a!.d.lookup(key('RC'), PDFString, PDFHexString).decodeText();
  assert.match(rc, /font-size:12pt/);
  assert.match(rc, /font-family:'Times New Roman'/);
  // And reads back the same.
  const again = await open(await save(bytes, opened.imported, [moved(opened.markups[0]!, 5)]));
  assert.deepEqual(again.markups[0]!.spans, opened.markups[0]!.spans);
});
