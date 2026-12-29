import { test } from 'node:test';
import assert from 'node:assert/strict';
import { degrees, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, type PDFContext } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { countMarkerOutline, ellipticalArcPoints, markupShape } from './geometry.ts';
import { drawMarkup, lineGap, textBoxLines } from './render.ts';
import { bulgeToCubic, curveHandles, mapGeometry, type Markup, type Point } from './model.ts';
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
  return new TextDecoder('latin1').decode(decodePdfStream(n));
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

test('smaller spans keep the paragraph base line height while larger spans expand it', () => {
  const m: Markup = {
    id: 't',
    type: 'text',
    pageIndex: 0,
    points: [[0, 0], [300, 200]],
    text: 'base\nsmall\nlarge',
    spans: [
      { start: 5, end: 10, style: { size: 7 } },
      { start: 11, end: 16, style: { size: 24 } },
    ],
    style: { stroke: '#000000', fill: null, width: 0, opacity: 1, fontSize: 12, lineHeight: 1.15, textMargin: 4 },
    status: 'none',
    author: 'Pat',
    createdAt: 1,
    modifiedAt: 1,
  };
  const lines = textBoxLines(m, (s) => s.length * 6, (s, _b, _i, size) => s.length * (size ?? 12) * 0.5);
  // Helvetica's baseline is 0.931 of the size below a line's top; Bluebeam floors each line drop at baseSize * lineHeight.
  const baselines = lines.map((l) => l.y + 0.931 * (l.size ?? 12));
  assert.ok(Math.abs(baselines[1]! - baselines[0]! - 12 * 1.15) < 1e-6, `${baselines[1]! - baselines[0]!}`);
  assert.ok(Math.abs(baselines[2]! - baselines[1]! - 24 * 1.15) < 1e-6, `${baselines[2]! - baselines[1]!}`);
  assert.equal(lines[1]!.runs![0]!.width, 5 * 7 * 0.5);
});

test('paragraph-level bold/italic styles on <p style> apply to the paragraph and nested spans', async () => {
  const css = 'font: Helvetica 12pt; text-align:left; margin:3pt; line-height:13.8pt; color:#FF0000';
  const rc = `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" style="${css}"><p style="font-weight:bold; font-style:italic">ALDER <span style="color:#FF00FF">PIER</span></p><p><span style="font-size:7pt">Bay 4</span></p></body>`;
  const bytes = await pdfWith(() => [{ rect: [50, 100, 200, 200], dict: { Subtype: 'FreeText', DA: PDFString.of('1 0 0 rg /Helv 12 Tf'), DS: text(css), RC: text(rc), Contents: text('ALDER PIER\rBay 4'), BS: { W: 0 }, NM: text('PSTYLE') } }]);
  const [m] = (await open(bytes)).markups;
  assert.deepEqual(m!.spans, [
    { start: 0, end: 6, style: { bold: true, italic: true } },
    { start: 6, end: 10, style: { bold: true, italic: true, color: '#ff00ff' } },
    { start: 11, end: 16, style: { size: 7 } },
  ]);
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

test('Bluebeam subscript typewriter (/RC vertical-align:-0.0pt + /AP Tf/Ts) fits on one line and round-trips (#872)', async () => {
  const ds = 'font: Verdana 14pt; text-align:left; margin:3pt; line-height:16.1pt; color:#000000';
  const rc = `<?xml version="1.0"?><body xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:contentType="text/html" xfa:APIVersion="BluebeamPDFRevu:2018" xfa:spec="2.2.0" style="${ds}" xmlns="http://www.w3.org/1999/xhtml"><p>w<span style="vertical-align:-0.0pt">total</span></p></body>`;
  const rect: Box = [100, 200, 135.347, 222];
  const bytes = await pdfWith((ctx) => {
    const ap = ctx.register(
      ctx.stream(
        'q 1 0 0 1 0 0 cm BT 0 0 0 rg /Verdana 14 Tf 1 0 0 1 104 207.135 Tm (w) Tj /Verdana 7 Tf -1.75 Ts 1 0 0 1 115.457 207.135 Tm (total) Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -100, -200] },
      ),
    );
    return [{
      rect,
      dict: {
        Subtype: 'FreeText',
        IT: 'FreeTextTypeWriter',
        DA: PDFString.of('0 0 0 rg /Verdana 14 Tf'),
        DS: text(ds),
        RC: text(rc),
        Contents: text('wtotal'),
        BS: { W: 0 },
        NM: text('WTOTAL'),
        AP: { N: ap },
      },
    }];
  });
  const opened = await open(bytes);
  const [m] = opened.markups;
  assert.equal(m!.type, 'typewriter');
  assert.equal(m!.text, 'wtotal');
  assert.deepEqual(m!.spans, [{ start: 1, end: 6, style: { size: 7, rise: -1.75 } }]);
  // With Verdana-like widths (w = 0.82em, total = 2.26em), 14pt "wtotal" (~43pt) would wrap/clip
  // inside the 27.35pt inner width, while 14pt "w" + 7pt "total" (~27.3pt) fits on one line.
  const measure = (s: string, _b?: boolean, _i?: boolean, sz = 14) =>
    [...s].reduce((sum, ch) => sum + (ch === 'w' ? 0.82 : ch === 'l' ? 0.27 : ch === 't' ? 0.39 : 0.6) * sz, 0);
  const lines = textBoxLines(m!, (s) => measure(s), measure);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.text, 'wtotal');
  assert.equal(lines[0]!.runs?.length, 2);
  assert.equal(lines[0]!.runs![1]!.size, 7);
  assert.equal(lines[0]!.runs![1]!.rise, -1.75);

  // Unchanged save preserves the original annotation untouched.
  const unchangedBytes = await save(bytes, opened.imported, opened.markups);
  const [unchangedAnnot] = await annotations(unchangedBytes);
  assert.match(apText(unchangedAnnot!), /-1\.75 Ts/);

  // Edited save writes size and vertical-align and round-trips identically.
  const editedBytes = await save(bytes, opened.imported, [moved(m!, 5)]);
  await assertValidPdf(editedBytes);
  const [editedAnnot] = await annotations(editedBytes);
  assert.match(apText(editedAnnot!), / 7 Tf/);
  const savedRc = editedAnnot!.d.lookup(key('RC'), PDFString, PDFHexString).decodeText();
  assert.match(savedRc, /font-size:7pt/);
  assert.match(savedRc, /vertical-align:-1\.75pt/);
  const again = await open(editedBytes);
  assert.deepEqual(again.markups[0]!.spans, m!.spans);
});

test('subscript and superscript parse from /RC tags and vertical-align without /AP text runs', async () => {
  const ds = 'font: Helvetica 14pt; text-align:left; margin:3pt; color:#000000';
  const rc = `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" style="${ds}"><p>H<sub>2</sub>O + x<sup>2</sup> + w<span style="vertical-align:-0.0pt">tot</span> + a<span style="vertical-align:4pt; font-size:8pt">n</span></p></body>`;
  const bytes = await pdfWith(() => [{
    rect: [50, 100, 300, 150],
    dict: { Subtype: 'FreeText', DA: PDFString.of('0 0 0 rg /Helv 14 Tf'), DS: text(ds), RC: text(rc), Contents: text('H2O + x2 + wtot + an'), BS: { W: 0 }, NM: text('SCRIPTS') },
  }]);
  const [m] = (await open(bytes)).markups;
  assert.deepEqual(m!.spans, [
    { start: 1, end: 2, style: { size: 7, rise: -1.75 } },
    { start: 7, end: 8, style: { size: 7, rise: 4.9 } },
    { start: 12, end: 15, style: { size: 7, rise: -1.75 } },
    { start: 19, end: 20, style: { size: 8, rise: 4 } },
  ]);
});

test('FreeText /AP text runs recover size and rise without /RC, and ignore mismatched glyph bytes', async () => {
  const rect: Box = [50, 100, 200, 130];
  const bytes = await pdfWith((ctx) => {
    const matchingAp = ctx.register(
      ctx.stream(
        'q BT /Helv 12 Tf 1 0 0 1 54 112 Tm (m) Tj /Helv 6 Tf 4.2 Ts 1 0 0 1 64 112 Tm (2) Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -50, -100] },
      ),
    );
    const cidAp = ctx.register(
      ctx.stream(
        'q BT /F1 12 Tf 1 0 0 1 54 112 Tm <001A> Tj /F1 6 Tf -1.5 Ts <001B> Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -50, -100] },
      ),
    );
    const rc = '<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml"><p>w<span style="font-size:6pt; vertical-align:-2pt">1</span></p></body>';
    return [
      { rect, dict: { Subtype: 'FreeText', DA: PDFString.of('0 0 0 rg /Helv 12 Tf'), Contents: text('m2'), BS: { W: 0 }, NM: text('APONLY'), AP: { N: matchingAp } } },
      { rect, dict: { Subtype: 'FreeText', DA: PDFString.of('0 0 0 rg /Helv 12 Tf'), RC: text(rc), Contents: text('w1'), BS: { W: 0 }, NM: text('APCID'), AP: { N: cidAp } } },
    ];
  });
  const [apOnly, cidFallback] = (await open(bytes)).markups;
  assert.deepEqual(apOnly!.spans, [{ start: 1, end: 2, style: { size: 6, rise: 4.2 } }]);
  assert.deepEqual(cidFallback!.spans, [{ start: 1, end: 2, style: { size: 6, rise: -2 } }]);
});

test('drawMarkup shifts canvas baseline by -rise for subscript and superscript runs', () => {
  const calls: { text: string; y: number }[] = [];
  const ctx = new Proxy({ font: '', fillStyle: '', strokeStyle: '', globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1, lineJoin: 'miter', lineCap: 'butt', miterLimit: 10, textBaseline: 'alphabetic', textAlign: 'left' }, {
    get(t, p) {
      if (p in t) return Reflect.get(t, p);
      if (p === 'measureText') return (s: string) => ({ width: s.length * 5 });
      if (p === 'fillText') return (s: string, _x: number, y: number) => calls.push({ text: s, y });
      return () => {};
    },
  }) as unknown as CanvasRenderingContext2D;
  const m: Markup = {
    id: 'sub',
    type: 'typewriter',
    pageIndex: 0,
    points: [[0, 0], [100, 30]],
    text: 'wtotal',
    spans: [{ start: 1, end: 6, style: { size: 7, rise: -1.75 } }],
    style: { stroke: '#000000', fill: null, width: 0, opacity: 1, fontSize: 14, textMargin: 4 },
    status: 'none',
    author: 'Pat',
    createdAt: 1,
    modifiedAt: 1,
  };
  drawMarkup(ctx, m, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.text, 'w');
  assert.equal(calls[1]!.text, 'total');
  assert.ok(Math.abs(calls[1]!.y - calls[0]!.y - 1.75) < 1e-6, `expected +1.75 y shift, got ${calls[1]!.y - calls[0]!.y}`);
});

test('per-paragraph alignment, line-height and indents import, lay out and round-trip', async () => {
  const ds = 'font: Helvetica 12pt; text-align:left; margin:3pt; line-height:14.4pt; color:#000000';
  const rc =
    `<?xml version="1.0"?><body xmlns="http://www.w3.org/1999/xhtml" style="${ds}">` +
    '<p>Left line</p>' +
    '<p style="text-align:center; line-height:24pt">Centered</p>' +
    '<p style="text-align:right; margin-left:16pt; text-indent:8pt">Right</p>' +
    '</body>';
  const bytes = await pdfWith(() => [{
    rect: [50, 100, 250, 220],
    dict: { Subtype: 'FreeText', DA: PDFString.of('0 0 0 rg /Helv 12 Tf'), DS: text(ds), RC: text(rc), Contents: text('Left line\rCentered\rRight'), BS: { W: 0 }, NM: text('PARAS') },
  }]);
  const opened = await open(bytes);
  const [m] = opened.markups;
  assert.deepEqual(m!.paragraphs, [null, { textAlign: 'center', lineHeight: 2 }, { textAlign: 'right', indent: 16, firstIndent: 8 }]);
  const lines = textBoxLines(m!, (s) => s.length * 6);
  assert.equal(lines.length, 3);
  // Paragraph 0 is left-aligned (x = 50 + 4 = 54); paragraph 1 is centered (~126); paragraph 2 is right-aligned.
  assert.equal(lines[0]!.x, 54);
  assert.ok(lines[1]!.x > 100 && lines[1]!.x < 150, `centered x=${lines[1]!.x}`);
  assert.ok(lines[2]!.x > lines[1]!.x, `right x=${lines[2]!.x} <= center ${lines[1]!.x}`);
  // Paragraph 1 has 2x line-height (24pt), paragraph 2 returns to base 1.2x (14.4pt).
  assert.ok(Math.abs(lines[1]!.y - lines[0]!.y - 24) < 1e-6, `drop 0->1: ${lines[1]!.y - lines[0]!.y}`);
  assert.ok(Math.abs(lines[2]!.y - lines[1]!.y - 14.4) < 1e-6, `drop 1->2: ${lines[2]!.y - lines[1]!.y}`);

  // Edited save writes per-paragraph styles into /RC and round-trips identically.
  const edited = await save(bytes, opened.imported, [moved(m!, 5)]);
  await assertValidPdf(edited);
  const again = await open(edited);
  assert.deepEqual(again.markups[0]!.paragraphs, m!.paragraphs);
});

test('FreeText /AP Tc, Tw and Tz (condensed text) import, fit without clipping, draw and round-trip', async () => {
  const rect: Box = [50, 100, 110, 124]; // 60pt wide, 52pt inner width
  const bytes = await pdfWith((ctx) => {
    const ap = ctx.register(
      ctx.stream(
        'q BT /Helv 12 Tf 75 Tz 1 0 0 1 54 108 Tm (CONDENSED) Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -50, -100] },
      ),
    );
    const spacedAp = ctx.register(
      ctx.stream(
        'q BT /Helv 12 Tf 1.5 Tc 2 Tw 1 0 0 1 54 108 Tm (A B) Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: [50, 140, 200, 164], Matrix: [1, 0, 0, 1, -50, -140] },
      ),
    );
    return [
      { rect, dict: { Subtype: 'FreeText', IT: 'FreeTextTypeWriter', DA: PDFString.of('0 0 0 rg /Helv 12 Tf'), Contents: text('CONDENSED'), BS: { W: 0 }, NM: text('TZ75'), AP: { N: ap } } },
      { rect: [50, 140, 200, 164], dict: { Subtype: 'FreeText', DA: PDFString.of('0 0 0 rg /Helv 12 Tf'), Contents: text('A B'), BS: { W: 0 }, NM: text('TCTW'), AP: { N: spacedAp } } },
    ];
  });
  const opened = await open(bytes);
  const [condensed, spaced] = opened.markups;
  assert.deepEqual(condensed!.spans, [{ start: 0, end: 9, style: { scaleX: 75 } }]);
  assert.deepEqual(spaced!.spans, [{ start: 0, end: 3, style: { charSpacing: 1.5, wordSpacing: 2 } }]);
  // At 6.5pt/char unscaled, 9 chars = 58.5pt (> 52pt inner width), but at 75% Tz = 43.875pt (fits on 1 line).
  const lines = textBoxLines(condensed!, (s) => s.length * 6.5, (s) => s.length * 6.5);
  assert.equal(lines.length, 1);
  assert.ok(Math.abs(lines[0]!.width - 9 * 6.5 * 0.75) < 1e-6);

  // drawMarkup applies ctx.scale(0.75, 1) for Tz.
  const scales: [number, number][] = [];
  const ctx = new Proxy({ font: '', fillStyle: '', strokeStyle: '', globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1, lineJoin: 'miter', lineCap: 'butt', miterLimit: 10, textBaseline: 'alphabetic', textAlign: 'left' }, {
    get(t, p) {
      if (p in t) return Reflect.get(t, p);
      if (p === 'measureText') return (s: string) => ({ width: s.length * 6.5 });
      if (p === 'scale') return (sx: number, sy: number) => scales.push([sx, sy]);
      return () => {};
    },
  }) as unknown as CanvasRenderingContext2D;
  drawMarkup(ctx, condensed!, 1);
  assert.deepEqual(scales, [[0.75, 1]]);

  // Edited save emits Tz/Tc/Tw in /AP and round-trips.
  const edited = await save(bytes, opened.imported, [moved(condensed!, 5), moved(spaced!, 5)]);
  await assertValidPdf(edited);
  const [a0, a1] = await annotations(edited);
  assert.match(apText(a0!), /75 Tz/);
  assert.match(apText(a1!), /1\.5 Tc/);
  assert.match(apText(a1!), /2 Tw/);
  const again = await open(edited);
  assert.deepEqual(again.markups[0]!.spans, condensed!.spans);
  assert.deepEqual(again.markups[1]!.spans, spaced!.spans);
});

test('CID / subsetted font /AP text decodes via /ToUnicode CMap for non-ASCII symbols (σ, ±, Δ, φ)', async () => {
  const rect: Box = [50, 100, 200, 130];
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin begincmap',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '4 beginbfchar',
    '<0001> <03C3>', // σ
    '<0005> <00B1>', // ±
    '<0006> <0394>', // Δ
    '<0007> <03C6>', // φ
    'endbfchar',
    '1 beginbfrange',
    '<0002> <0004> [<006D> <0061> <0078>]', // m a x
    'endbfrange',
    'endcmap end end',
  ].join('\n');
  const bytes = await pdfWith((ctx) => {
    const tu = ctx.register(ctx.stream(cmap));
    const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'ABCDEF+Verdana', ToUnicode: tu }));
    const ap = ctx.register(
      ctx.stream(
        'q BT /F1 14 Tf 1 0 0 1 54 112 Tm <0001> Tj /F1 7 Tf -1.75 Ts <000200030004> Tj /F1 14 Tf 0 Ts <0005> Tj <00060007> Tj ET Q',
        { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -50, -100], Resources: { Font: { F1: font } } },
      ),
    );
    return [{
      rect,
      dict: {
        Subtype: 'FreeText',
        DA: PDFString.of('0 0 0 rg /F1 14 Tf'),
        Contents: text('σmax ± Δφ'),
        BS: { W: 0 },
        NM: text('CIDSYM'),
        AP: { N: ap },
      },
    }];
  });
  const [m] = (await open(bytes)).markups;
  assert.equal(m!.text, 'σmax ± Δφ');
  assert.deepEqual(m!.spans, [{ start: 1, end: 4, style: { size: 7, rise: -1.75 } }]);
});

// --- Elliptical arc polar angles, arrowhead fill, curved polyline, triangle count, stamp blend ---

test('Bluebeam elliptical arc /Angle1 is a polar angle on non-circular ellipses', async () => {
  // 2:1 ellipse (rx = 50, ry = 25) centred at (150, 200) in user space; polar 60° hits the
  // ellipse at parametric atan2(50 sin 60°, 25 cos 60°) ≈ 73.898°, not parametric 60°.
  const bytes = await pdfWith(() => [{
    rect: [98.5, 173.5, 201.5, 226.5],
    dict: { Subtype: 'Circle', IT: 'CircleArc', C: [1, 0, 0], BS: { W: 1.5, S: 'S' }, RD: [0.75, 0.75, 0.75, 0.75], Angle1: 60, Angle2: 180, NM: text('ARC60') },
  }]);
  const [m] = (await open(bytes, [0])).markups;
  assert.equal(m!.type, 'ellipticalArc');
  const expectedParam = (Math.atan2(50 * Math.sin(Math.PI / 3), 25 * Math.cos(Math.PI / 3)) * 180) / Math.PI;
  assert.ok(Math.abs(m!.arcAngles![0] - expectedParam) < 0.05, `got ${m!.arcAngles![0]}, expected ${expectedParam}`);
  const start = ellipticalArcPoints(m!)[0]!;
  // Polar angle of start from centre (150, 200) in page space (y down) is 60° above +x.
  const polar = (Math.atan2(200 - start[1], start[0] - 150) * 180) / Math.PI;
  assert.ok(Math.abs(polar - 60) < 0.2, `polar ${polar}`);
});

test('filled line endings use /IC fill colour when it differs from stroke /C', async () => {
  const bytes = await pdfWith(() => [{
    rect: [90, 190, 210, 210],
    dict: { Subtype: 'Line', IT: 'LineArrow', L: [100, 200, 200, 200], C: [0, 0, 1], IC: [1, 1, 0], LE: ['ClosedArrow', 'ClosedArrow'], BS: { W: 2, S: 'S' }, NM: text('ARROWIC') },
  }]);
  const [m] = (await open(bytes, [0])).markups;
  assert.equal(m!.style.stroke, '#0000ff');
  assert.equal(m!.style.fill, '#ffff00');
  const heads = markupShape(m!).filter((p) => p.decoration);
  assert.equal(heads.length, 2);
  for (const h of heads) assert.equal(h.fill, '#ffff00');
});

test('a plain PolyLine with Bluebeam /Curves imports exact cubic curves, handles, and tangent arrowhead', async () => {
  const bytes = await pdfWith(() => [{
    rect: [90, 180, 220, 250],
    dict: {
      Subtype: 'PolyLine',
      C: [1, 0, 0],
      IC: [1, 0, 0],
      LE: ['None', 'ClosedArrow'],
      BS: { W: 1, S: 'S' },
      Vertices: [100, 200, 200, 200],
      Curves: [0, 100, 200, 120, 250, 1, 200, 240, 200, 200],
      NM: text('CURVEDPL'),
    },
  }]);
  const [m] = (await open(bytes, [0])).markups;
  assert.equal(m!.type, 'polyline');
  assert.ok(m!.curves?.some(Boolean), 'expected exact cubic curves');
  const shaft = markupShape(m!)[0]!.path;
  assert.equal(shaft[1]![0], 'C', 'curved polyline should emit exact cubic Bézier command');
  const handles = curveHandles(m!);
  assert.equal(handles.length, 2);
  assert.deepEqual(handles[0]!.at, [120, 150]);
  assert.deepEqual(handles[1]!.at, [200, 160]);
  const shifted = mapGeometry(m!, ([x, y]) => [x + 10, y - 5]);
  assert.deepEqual(shifted.curves![0]![0], [130, 145]);
  assert.deepEqual(shifted.curves![0]![1], [210, 155]);
});

test("a curved polygon or polyline is saved with Bluebeam's /Curves, so Bluebeam keeps the curves when it redraws it", async () => {
  const blank = await PDFDocument.create();
  blank.addPage([400, 400]);
  const base = { pageIndex: 0, status: 'none' as const, author: 'Pat', createdAt: 0, modifiedAt: 0 };
  // A triangle whose first side bows down the page, its handles (110 210) and (130 210).
  const bowed: Markup = { ...base, id: 'bowed', type: 'polygon', points: [[100, 200], [140, 200], [120, 180]], curves: [[[110, 210], [130, 210]], null, null], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } };
  // A half circle as a drawn arc: bulge 1 over a 20 pt chord.
  const half: Markup = { ...base, id: 'half', type: 'polyline', points: [[50, 100], [70, 100]], bulges: [1], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } };
  const straight: Markup = { ...base, id: 'straight', type: 'polygon', points: [[200, 200], [240, 200], [220, 180]], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } };
  const out = await exportWithAnnotations((await blank.save()).slice().buffer as ArrayBuffer, [bowed, half, straight]);
  assertValidPdf(out, 'curves');
  const [a, b, c] = (await annotations(out)).map(({ d }) => d);
  // PDF y is 400 - y. The corners stay the vertices; vertex 0's handle after it and vertex 1's
  // before it are the bowed side's (110 210) and (130 210): (110 190) and (130 190). Each entry is
  // the vertex's index, its handle before and its handle after; the other handle sits on the vertex.
  assert.deepEqual(numbersOf(a!, 'Vertices'), [100, 200, 140, 200, 120, 220]);
  assert.deepEqual(numbersOf(a!, 'Curves'), [0, 100, 200, 110, 190, 1, 130, 190, 140, 200]);
  // A half circle of radius 10 as one cubic: handles 4/3 · tan(45°) · 10 = 40/3 out from each end,
  // across the chord, both on the same side.
  assert.deepEqual(numbersOf(b!, 'Vertices'), [50, 300, 70, 300]);
  const [i0, bx0, by0, ax0, ay0, i1, bx1, by1, ax1, ay1] = numbersOf(b!, 'Curves');
  assert.deepEqual([i0, bx0, by0, i1, ax1, ay1], [0, 50, 300, 1, 70, 300]);
  assert.deepEqual([ax0, bx1], [50, 70]);
  assert.ok(Math.abs(Math.abs(ay0! - 300) - 40 / 3) < 1e-6 && Math.abs(ay0! - by1!) < 1e-6);
  assert.equal(c!.get(key('Curves')), undefined);

  // Read back by a reader without our NBData, the curves come from /Curves alone.
  const stripped = await PDFDocument.load(out);
  for (const ref of stripped.getPage(0).node.Annots()!.asArray()) stripped.context.lookup(ref, PDFDict).delete(key('NBData'));
  const [back] = (await open(await stripped.save())).markups;
  assert.deepEqual(back!.points, bowed.points);
  assert.deepEqual(back!.curves?.[0], bowed.curves![0]);
  // The straight sides: none, or handles on their own ends (a straight line either way).
  for (const i of [1, 2]) {
    const c = back!.curves?.[i];
    assert.ok(!c || (c[0][0] === back!.points[i]![0] && c[0][1] === back!.points[i]![1] && c[1][0] === back!.points[(i + 1) % 3]![0] && c[1][1] === back!.points[(i + 1) % 3]![1]), `side ${i} is straight`);
  }
});

test('a curved shape saved before /Curves were written gets them once edited; unchanged, it is written back exactly', async () => {
  // As an earlier redcolumn saved it: the corners, no /Curves, the curves in our NBData only.
  const saved: Markup = { id: 'old', type: 'polygon', pageIndex: 0, points: [[100, 200], [140, 200], [120, 180]], curves: [[[110, 210], [130, 210]], null, null], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0 };
  const bytes = await pdfWith(() => [{ rect: [99, 179, 141, 221], dict: { Subtype: 'Polygon', C: [0, 0, 0], Vertices: [100, 200, 140, 200, 120, 220], NBData: text(JSON.stringify(saved)), NM: text('OLDCURVE') } }]);
  const opened = await open(bytes);
  const [m] = opened.markups;
  assert.deepEqual(m!.curves, saved.curves);
  // Unchanged: the same dictionary, still without /Curves.
  const kept = await annotations(await save(bytes, opened.imported, [m!]));
  assert.deepEqual(kept.map(({ d }) => d.toString()), (await annotations(bytes)).map(({ d }) => d.toString()));
  // Moved 10 right: the corners and the handles move, and /Curves is written.
  const edited = await annotations(await save(bytes, opened.imported, [{ ...m!, ...mapGeometry(m!, ([x, y]) => [x + 10, y]) }]));
  assert.equal(edited.length, 1);
  assert.deepEqual(numbersOf(edited[0]!.d, 'Curves'), [0, 110, 200, 120, 190, 1, 140, 190, 150, 200]);
});

test('triangle count marker is an equilateral triangle centred on its bounding box', () => {
  const pts = countMarkerOutline('triangle', 100, 100, 10);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  assert.ok(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - 100) < 1e-6);
  assert.ok(Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - 100) < 1e-6);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 20) < 1e-6);
  assert.ok(Math.abs(Math.max(...ys) - Math.min(...ys) - 20 * 0.866) < 1e-3);
});

test('shapes ungrouped here are saved ungrouped for Bluebeam, and regrouped ones in their new group', async () => {
  const blank = await PDFDocument.create();
  blank.addPage([400, 400]);
  const line = (id: string, y: number, groupId?: string): Markup => ({ id, type: 'polyline', pageIndex: 0, points: [[100, y], [200, y]], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0, ...(groupId ? { groupId } : {}) });
  // Placed from a tool as a group and saved: one leads with /GroupNesting, the other points at it.
  const grouped = await exportWithAnnotations((await blank.save()).slice().buffer as ArrayBuffer, [line('a', 100, 'g'), line('b', 120, 'g'), line('c', 140)]);
  const before = (await annotations(grouped)).map(({ d }) => d);
  assert.ok(before[0]!.has(key('GroupNesting')) && before[1]!.lookup(key('RT'), PDFName).decodeText() === 'Group');
  const opened = await open(grouped);
  assert.deepEqual(opened.markups.map((m) => !!m.groupId), [true, true, false]);
  const link = (d: PDFDict) => [d.has(key('GroupNesting')), d.lookupMaybe(key('RT'), PDFName)?.decodeText() ?? null, d.has(key('IRT'))];

  // Ungrouped and saved: neither leads a group nor points at one.
  const ungrouped = opened.markups.map((m) => ({ ...m, groupId: undefined }));
  const after = (await annotations(await save(grouped, opened.imported, ungrouped))).map(({ d }) => d);
  assert.deepEqual(after.map(link), [[false, null, false], [false, null, false], [false, null, false]]);

  // Regrouped as b and c: b leads the new group and c points at it; a is on its own.
  const regrouped = opened.markups.map((m) => ({ ...m, groupId: m.id === 'a' ? undefined : 'h' }));
  const again = await annotations(await save(grouped, opened.imported, regrouped));
  assert.deepEqual(again.map(({ d }) => link(d)), [[false, null, false], [true, null, false], [false, 'Group', true]]);
  assert.equal(again[2]!.d.get(key('IRT'))!.toString(), again[1]!.ref.toString());
});

test("a Revu group whose shapes are only moved keeps its own links and name", async () => {
  const shape = (x: number, extra: Record<string, unknown>) => ({ rect: [x - 10, 190, x + 10, 210] as Box, dict: { Subtype: 'Square', C: [0, 0, 1], BS: { W: 1, S: 'S' }, ...extra } });
  const bytes = await pdfWith(() => [shape(100, { NM: text('ONE'), GroupNesting: [PDFString.of('Symbol'), PDFName.of('ONE'), PDFName.of('TWO')] }), shape(200, { NM: text('TWO'), IRT: 'first' })]);
  const opened = await open(bytes);
  assert.equal(new Set(opened.markups.map((m) => m.groupId)).size, 1);
  const out = await annotations(await save(bytes, opened.imported, opened.markups.map((m) => moved(m, 10))));
  assert.equal(out[0]!.d.get(key('GroupNesting'))!.toString(), '[ (Symbol) /ONE /TWO ]');
  assert.equal(out[1]!.d.lookup(key('RT'), PDFName).decodeText(), 'Group');
  assert.equal(out[1]!.d.get(key('IRT'))!.toString(), out[0]!.ref.toString());
});

test('a StampSnapshot reads /BM /Multiply from its appearance ExtGState', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', BM: 'Multiply', ca: 1, CA: 1 }));
  const ap = ctx.register(ctx.stream('/R0 gs 1 0 0 rg 50 100 100 60 re f', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [50, 100, 150, 160],
    Resources: { ExtGState: { R0: gs } },
  }));
  const ref = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Stamp',
    IT: 'StampSnapshot',
    Rect: [50, 100, 150, 160],
    F: 4,
    C: [1, 0, 0],
    AP: { N: ap },
    NM: text('MULTISTAMP'),
  }));
  page.node.set(key('Annots'), ctx.obj([ref]));
  const bytes = await doc.save();
  const [m] = (await open(bytes, [0])).markups;
  assert.equal(m!.style.blendMode, 'multiply');
});

test('curveHandles synthesizes Bézier control handles for bulged polylengths', () => {
  const m: Markup = {
    id: 'pl',
    type: 'polylength',
    pageIndex: 0,
    points: [[0, 100], [100, 100], [200, 100]],
    bulges: [1, 0],
    style: { stroke: '#e11d48', fill: null, width: 1.5, opacity: 1 },
    status: 'none',
    author: 'Pat',
    createdAt: 1,
    modifiedAt: 1,
  };
  const handles = curveHandles(m);
  assert.equal(handles.length, 2);
  assert.equal(handles[0]!.segment, 0);
  assert.equal(handles[0]!.end, 0);
  // Semicircle (bulge = 1) from (0,100) to (100,100) bows upward (y down): c1 at (0, 100 - 4/3*50), c2 at (100, 100 - 4/3*50).
  const [c1, c2] = bulgeToCubic([0, 100], [100, 100], 1);
  assert.ok(Math.abs(c1[0] - 0) < 1e-4 && Math.abs(c1[1] - (100 - (200 / 3))) < 1e-4);
  assert.ok(Math.abs(c2[0] - 100) < 1e-4 && Math.abs(c2[1] - (100 - (200 / 3))) < 1e-4);
  assert.deepEqual(handles[0]!.at, c1);
  assert.deepEqual(handles[1]!.at, c2);
});

test('a Note with a custom /Name icon imports its appearance picture while default Note stays drawn', async () => {
  const bytes = await pdfWith(() => [
    { rect: [50, 100, 70, 120], dict: { Subtype: 'Text', Name: 'Help', C: [0, 0, 1], Contents: text('help'), NM: text('HELPNOTE') } },
    { rect: [100, 100, 120, 120], dict: { Subtype: 'Text', Name: 'Note', C: [1, 1, 0], Contents: text('plain'), NM: text('PLAINNOTE') } },
  ]);
  const [help, plain] = (await open(bytes, [0, 1])).markups;
  assert.equal(help!.type, 'note');
  assert.equal(help!.image, PICTURE);
  assert.equal(plain!.type, 'note');
  assert.equal(plain!.image, undefined);
});

test("a polygon or polyline reshaped in another program since we saved it takes its new path, keeping our style", async () => {
  // Saved by us: a triangle with its first side bowed, and a straight two-segment polyline, each
  // with our data. Page y is 400 - y.
  const ours = (id: string, type: 'polygon' | 'polyline', points: Point[], extra: Partial<Markup> = {}): Markup => ({ id, type, pageIndex: 0, points, style: { stroke: '#e11d48', fill: null, width: 3, opacity: 1 }, subject: 'Duct', status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0, ...extra });
  const bowed = ours('bowed', 'polygon', [[100, 200], [140, 200], [120, 180]], { curves: [[[110, 210], [130, 210]], null, null] });
  const bent = ours('bent', 'polyline', [[50, 100], [70, 100], [70, 80]]);
  const kept = ours('kept', 'polygon', [[200, 200], [240, 200], [220, 180]], { curves: [[[210, 210], [230, 210]], null, null] });
  const old = ours('old', 'polygon', [[300, 200], [340, 200], [320, 180]], { curves: [[[310, 210], [330, 210]], null, null] });
  const item = (m: Markup, dict: Record<string, unknown>) => ({ rect: [0, 0, 400, 400] as Box, dict: { NBData: text(JSON.stringify(m)), C: [1, 0, 0], ...dict } });
  const bytes = await pdfWith(() => [
    // Reshaped there: its first side's handles dragged lower, from (110 190) (130 190) to (110 170) (130 170).
    item(bowed, { Subtype: 'Polygon', Vertices: [100, 200, 140, 200, 120, 220], Curves: [0, 100, 200, 110, 170, 1, 130, 170, 140, 200] }),
    // Its middle corner moved from (70 300) to (80 310), and its first segment curved.
    item(bent, { Subtype: 'PolyLine', Vertices: [50, 300, 80, 310, 70, 320], Curves: [0, 50, 300, 55, 290, 1, 75, 290, 80, 310] }),
    // Not reshaped: the same corners and handles as ours.
    item(kept, { Subtype: 'Polygon', Vertices: [200, 200, 240, 200, 220, 220], Curves: [0, 200, 200, 210, 190, 1, 230, 190, 240, 200] }),
    // Saved before we wrote /Curves: the corners only, as ours.
    item(old, { Subtype: 'Polygon', Vertices: [300, 200, 340, 200, 320, 220] }),
  ]);
  const [a, b, c, d] = (await open(bytes)).markups;
  // (110 170) and (130 170) on the page are (110 230) and (130 230).
  assert.deepEqual(a!.points, bowed.points);
  assert.deepEqual(a!.curves?.[0], [[110, 230], [130, 230]]);
  assert.deepEqual([a!.style.stroke, a!.style.width, a!.subject], ['#e11d48', 3, 'Duct']);
  // (80 310) on the page is (80 90); the first segment's handles (55 290) (75 290) are (55 110) (75 110).
  assert.deepEqual(b!.points, [[50, 100], [80, 90], [70, 80]]);
  assert.deepEqual(b!.curves?.[0], [[55, 110], [75, 110]]);
  assert.equal(b!.style.width, 3);
  // The other two are ours as we saved them, curves and all.
  assert.deepEqual([c!.points, c!.curves], [kept.points, kept.curves]);
  assert.deepEqual([d!.points, d!.curves], [old.points, old.curves]);
});

test('curved polygonCloud expands its bulged outline before drawing scallops', () => {
  const straight: Markup = { id: 'c1', type: 'polygonCloud', pageIndex: 0, points: [[0, 0], [100, 0], [100, 100], [0, 100]], style: { stroke: '#e11d48', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 1, modifiedAt: 1 };
  const curved: Markup = { ...straight, id: 'c2', bulges: [0.5, 0, 0, 0] };
  assert.ok(markupShape(curved)[0]!.path.length > markupShape(straight)[0]!.path.length);
});

test('lineGap widens vertically when a horizontal caption sits on an angled length line', () => {
  const m: Markup = {
    id: 'l1',
    type: 'length',
    pageIndex: 0,
    points: [[0, 0], [200, 100]],
    style: { stroke: '#ff0000', fill: null, width: 1, opacity: 1, fontSize: 12, labelInline: true, labelRotation: 0 },
    status: 'none',
    author: 'Pat',
    createdAt: 1,
    modifiedAt: 1,
  };
  const gap = lineGap(m, undefined, (s) => s.length * 6);
  assert.ok(gap);
  const ys = gap!.map((p) => p[1]);
  assert.ok(Math.max(...ys) - Math.min(...ys) > 20, `expected taller gap box for angled line, got ${Math.max(...ys) - Math.min(...ys)}`);
});

// --- Groups changed in part, and curves on a turned sheet -----------------------------------------

/** A Revu group of `n` squares (ONE leads, titled "Symbol"; the rest point at it), each moved right as `x` says. */
const revuGroup = (n: number, extra: Record<string, unknown> = {}) => {
  const names = ['ONE', 'TWO', 'THREE', 'FOUR'].slice(0, n);
  return pdfWith(() =>
    names.map((nm, i) => ({
      rect: [90 + i * 50, 190, 110 + i * 50, 210] as Box,
      dict: { Subtype: 'Square', C: [0, 0, 1], BS: { W: 1, S: 'S' }, NM: text(nm), ...(i === 0 ? { GroupNesting: [PDFString.of('Symbol'), ...names.map((x) => PDFName.of(x))] } : { IRT: 'first' }), ...extra },
    })),
  );
};
const nestingOf = (d: PDFDict) => d.get(key('GroupNesting'))?.toString();
const linksOf = (d: PDFDict) => [nestingOf(d) ?? null, d.lookupMaybe(key('RT'), PDFName)?.decodeText() ?? null, d.get(key('IRT'))?.toString() ?? null];

test('ungrouping one member of a Revu group takes it off the leader\'s list, leaving the others grouped', async () => {
  const bytes = await revuGroup(3);
  const opened = await open(bytes);
  const [one, two, three] = opened.markups;
  assert.equal(new Set(opened.markups.map((m) => m.groupId)).size, 1);
  const out = await annotations(await save(bytes, opened.imported, [one!, two!, { ...three!, groupId: undefined }]));
  const lead = out[0]!.ref.toString();
  assert.deepEqual(linksOf(out[0]!.d), ['[ (Symbol) /ONE /TWO ]', null, null]);
  assert.deepEqual(linksOf(out[1]!.d), [null, 'Group', lead]);
  assert.deepEqual(linksOf(out[2]!.d), [null, null, null]);
});

test('rewriting the leader of a Revu group while a member leaves keeps the members left as they were in it', async () => {
  const bytes = await revuGroup(4);
  const opened = await open(bytes);
  const [one, two, three, four] = opened.markups;
  // ONE and TWO moved, THREE left alone, FOUR ungrouped.
  const out = await annotations(await save(bytes, opened.imported, [moved(one!, 10), moved(two!, 10), three!, { ...four!, groupId: undefined }]));
  const lead = out[0]!.ref.toString();
  assert.deepEqual(linksOf(out[0]!.d), ['[ (Symbol) /ONE /TWO /THREE ]', null, null]);
  assert.deepEqual(linksOf(out[1]!.d), [null, 'Group', lead]);
  assert.deepEqual(linksOf(out[2]!.d), [null, 'Group', lead]);
  assert.deepEqual(linksOf(out[3]!.d), [null, null, null]);
});

test('a markup added to a Revu group joins it with the members already there', async () => {
  const bytes = await revuGroup(2);
  const opened = await open(bytes);
  const added: Markup = { id: 'n', type: 'polyline', pageIndex: 0, points: [[100, 50], [200, 50]], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0, groupId: opened.markups[0]!.groupId };
  const out = await annotations(await save(bytes, opened.imported, [...opened.markups, added]));
  assert.equal(out.length, 3);
  const lead = out[0]!.ref.toString();
  assert.deepEqual(linksOf(out[0]!.d), ['[ (Symbol) /ONE /TWO /n ]', null, null]);
  assert.deepEqual(linksOf(out[1]!.d), [null, 'Group', lead]);
  assert.deepEqual(linksOf(out[2]!.d), [null, 'Group', lead]);
});

test('a Cloud+ member ungrouped here no longer carries the Cloud+ name and PolyText intent', async () => {
  const bytes = await pdfWith(() =>
    ['ONE', 'TWO'].map((nm, i) => ({
      rect: [90 + i * 50, 190, 110 + i * 50, 210] as Box,
      dict: { Subtype: 'Square', C: [0, 0, 1], BS: { W: 1, S: 'S' }, NM: text(nm), Subj: text('Cloud+'), ITEx: 'PolyText', ...(i === 0 ? { GroupNesting: [PDFString.of('Cloud+'), PDFName.of('ONE'), PDFName.of('TWO')] } : { IRT: 'first' }) },
    })),
  );
  const opened = await open(bytes);
  const [one, two] = opened.markups;
  const out = await annotations(await save(bytes, opened.imported, [one!, { ...two!, groupId: undefined }]));
  for (const { d } of out) {
    assert.deepEqual(linksOf(d), [null, null, null]);
    assert.equal(d.has(key('Subj')), false);
    assert.equal(d.has(key('ITEx')), false);
  }
});

test('a curved polygon on a sheet turned 90° has its handles in the sheet\'s user space, and reads back through the turn', async () => {
  const blank = await PDFDocument.create();
  blank.addPage([400, 400]).setRotation(degrees(90));
  const m: Markup = { id: 'turned', type: 'polygon', pageIndex: 0, points: [[100, 200], [140, 200], [120, 180]], curves: [[[110, 210], [130, 210]], null, null], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0 };
  const out = await exportWithAnnotations((await blank.save()).slice().buffer as ArrayBuffer, [m]);
  assertValidPdf(out, 'turned curves');
  const [a] = await annotations(out);
  // A sheet turned 90° puts page (x, y) at user (y, x): the corners are (200 100), (200 140) and (180 120); the
  // first side's handles (110 210) and (130 210) are (210 110) and (210 130), the other handle of each on its corner.
  assert.deepEqual(numbersOf(a!.d, 'Vertices'), [200, 100, 200, 140, 180, 120]);
  assert.deepEqual(numbersOf(a!.d, 'Curves'), [0, 200, 100, 210, 110, 1, 210, 130, 200, 140]);
  // Read back: nothing was changed by another program.
  const [back] = (await open(out)).markups;
  assert.deepEqual(back!.points, m.points);
  assert.deepEqual(back!.curves, m.curves);
  // Another program drags the first handle to user (220 110): that is page (110 220).
  const doc = await PDFDocument.load(out);
  const dict = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict))[0]!;
  dict.set(key('Curves'), doc.context.obj([0, 200, 100, 220, 110, 1, 210, 130, 200, 140]));
  const [dragged] = (await open(await doc.save())).markups;
  assert.deepEqual(dragged!.points, m.points);
  assert.deepEqual(dragged!.curves?.[0], [[110, 220], [130, 210]]);
});

test('a curved shape whose /Curves another program drops, corners unchanged, gets its saved curves back', async () => {
  // A program that straightens every curve may drop /Curves. The file then looks like one saved before /Curves
  // were written, which must keep its curves, and nothing in the file tells the two apart: the saved curves return.
  const blank = await PDFDocument.create();
  blank.addPage([400, 400]);
  const m: Markup = { id: 'bowed', type: 'polygon', pageIndex: 0, points: [[100, 200], [140, 200], [120, 180]], curves: [[[110, 210], [130, 210]], null, null], style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Pat', createdAt: 0, modifiedAt: 0 };
  const out = await exportWithAnnotations((await blank.save()).slice().buffer as ArrayBuffer, [m]);
  const doc = await PDFDocument.load(out);
  for (const r of doc.getPage(0).node.Annots()!.asArray()) doc.context.lookup(r, PDFDict).delete(key('Curves'));
  const [back] = (await open(await doc.save())).markups;
  assert.deepEqual(back!.points, m.points);
  assert.deepEqual(back!.curves, m.curves);
});
