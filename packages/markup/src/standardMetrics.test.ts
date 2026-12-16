import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import { DEFAULT_STYLES, type Markup, type MarkupStyle } from './model.ts';
import { drawMarkup, textMeasurer } from './render.ts';
import { standardMeasure } from './standardMetrics.ts';

const box = (text: string, w: number, style: Partial<MarkupStyle> = {}): Markup => ({
  id: 't1',
  type: 'text',
  pageIndex: 0,
  points: [[20, 20], [20 + w, 220]],
  style: { ...DEFAULT_STYLES.text, ...style },
  text,
  status: 'none',
  author: '',
  createdAt: 1,
  modifiedAt: 1,
});

/**
 * The lines the screen draws, on a canvas whose stand-in font measures 2 % wider than the standard
 * one (Helvetica, Times or Courier at that size), as a browser's substitute may.
 */
function drawnLines(m: Markup): string[] {
  const texts: { text: string; y: number }[] = [];
  const target: Record<string | symbol, unknown> = {};
  const size = m.style.fontSize ?? 12;
  const ctx = new Proxy(target, {
    get(t, key) {
      if (key in t) return t[key];
      if (key === 'measureText') return (s: string) => ({ width: [...s].length * size * 0.6 * 1.02 });
      if (key === 'fillText') return (text: string, _x: number, y: number) => texts.push({ text, y });
      return () => undefined;
    },
    set(t, key, value) {
      t[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  drawMarkup(ctx, m);
  // Words of one justified line share a y; join them back.
  const byY = new Map<number, string[]>();
  for (const t of texts) byY.set(t.y, [...(byY.get(t.y) ?? []), t.text]);
  return [...byY.values()].map((w) => w.join(' '));
}

/** The lines the saved PDF shows, from the text box's appearance stream. */
async function savedLines(m: Markup): Promise<string[]> {
  const doc = await PDFDocument.create();
  doc.addPage([600, 600]);
  const out = await PDFDocument.load(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m]));
  const streams = out.context
    .enumerateIndirectObjects()
    .flatMap(([, o]) => (o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Form') ? [Buffer.from(decodePdfStream(o)).toString('latin1')] : []))
    .join('\n');
  return [...streams.matchAll(/<([0-9A-F]+)> Tj/g)].map((x) => Buffer.from(x[1]!, 'hex').toString('latin1'));
}

test('standard widths are the AFM widths the saved PDF uses', () => {
  const w = (family: string, bold: boolean, italic: boolean, s: string) => Math.round(standardMeasure(family, bold, italic, 10, () => -1)!(s) * 1e9) / 1e9;
  // Helvetica: U 722 + C 722 = 1444 thousandths of the size; at 10 pt, 14.44.
  assert.equal(w('sans', false, false, 'UC'), 14.44);
  // Helvetica i 222 + l 222 = 4.44; Helvetica-Bold i 278 + l 278 = 5.56.
  assert.equal(w('sans', false, false, 'il'), 4.44);
  assert.equal(w('sans', true, false, 'il'), 5.56);
  // Times-Roman U 722 + C 667 = 13.89; Courier is 600 a character: 12.
  assert.equal(w('serif', false, false, 'UC'), 13.89);
  assert.equal(w('mono', false, true, 'UC'), 12);
  // A character the font cannot encode is measured by the fallback.
  assert.equal(w('sans', false, false, '☃'), -1);
  // An installed font is embedded as itself: no standard width.
  assert.equal(standardMeasure('Arial', false, false, 10, () => 0), null);
});

test('a text box breaks its lines on screen where the saved PDF does', async () => {
  const text = 'The quick brown fox jumps over the lazy dog and keeps on running past the gate';
  for (const fontFamily of ['sans', 'serif', 'mono'] as const) {
    for (const [bold, italic] of [[false, false], [true, false], [false, true], [true, true]] as const) {
      for (const w of [90, 120, 151, 187]) {
        const m = box(text, w, { fontFamily, bold, italic, fontSize: 10 });
        assert.deepEqual(drawnLines(m), await savedLines(m), `${fontFamily} bold ${bold} italic ${italic} width ${w}`);
      }
    }
  }
});

test('a box sized as Revu sizes one keeps its words on one line, and one a hundredth narrower wraps', () => {
  // Revu: 4 pt "UC" is 1.444 × 4 = 5.776 pt of Helvetica, plus its 1 pt inset each side = 7.776,
  // stored as 7.775879 (0.00012 pt short). 0.01 pt narrower is short by 0.01012.
  const revu = (w: number) => box('UC', w, { fontSize: 4, textMargin: 1 });
  assert.deepEqual(drawnLines(revu(7.775879)), ['UC']);
  assert.deepEqual(drawnLines(revu(7.765879)), ['U', 'C']);
});

/** Each piece the screen draws, with its left edge. */
function drawnRuns(m: Markup): [string, number][] {
  const out: [string, number][] = [];
  const target: Record<string | symbol, unknown> = {};
  const ctx = new Proxy(target, {
    get(t, key) {
      if (key in t) return t[key];
      // A stand-in far from every standard width, so a run measured by it shows.
      if (key === 'measureText') return (s: string) => ({ width: [...s].length * 100 });
      if (key === 'fillText') return (text: string, x: number) => out.push([text, Math.round(x * 100) / 100]);
      return () => undefined;
    },
    set(t, key, value) {
      t[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  drawMarkup(ctx, m);
  return out;
}

test('a part in another size or font is wrapped and placed by its own standard widths', () => {
  const run = (w: number, style: { size?: number; font?: string }): Markup => ({
    ...box('UC UC', w, { fontSize: 10, textMargin: 1 }),
    spans: [{ start: 3, end: 5, style }],
  });
  // The box starts at x 20 with a 1 pt inset. Helvetica at 10 pt: "UC" 14.44, space 2.78.
  // At 20 pt the second "UC" is 28.88, so the line is 46.10 and needs a box of 48.10.
  assert.deepEqual(drawnRuns(run(48.2, { size: 20 })), [['UC ', 21], ['UC', 38.22]]);
  // One point narrower it wraps (at the box's own 10 pt it would still be only 31.66).
  assert.deepEqual(drawnRuns(run(47, { size: 20 })).map(([t, x]) => [t.trim(), x]), [['UC', 21], ['UC', 21]]);
  // In Courier the second "UC" is 12 wide: 29.22 in all, where Helvetica would make it 31.66.
  assert.deepEqual(drawnRuns(run(31.5, { font: 'mono' })), [['UC ', 21], ['UC', 38.22]]);
  assert.equal(drawnRuns(run(31, { font: 'mono' })).length, 2);
});

/** A canvas whose font is narrower than the standard one: every character 4 pt. */
const narrowCanvas = { font: '', measureText: (s: string) => ({ width: [...s].length * 4 }) as TextMetrics };

test('a box is fitted by the same widths it is wrapped by', () => {
  // Helvetica at 10 pt: "UC UC" is 14.44 + 2.78 + 14.44 = 31.66, where the canvas says 20.
  const measure = textMeasurer(narrowCanvas, { ...DEFAULT_STYLES.text, fontSize: 10 });
  assert.equal(Math.round(measure('UC UC', false, false) * 100) / 100, 31.66);
});

test('typewriter text in a box fitted to the screen font is not wrapped', () => {
  // A canvas 1 % narrower than Helvetica at 10 pt, and a box that just holds its width.
  const helvetica = standardMeasure('sans', false, false, 10, () => 0)!;
  const lines: string[] = [];
  const target: Record<string | symbol, unknown> = {};
  const ctx = new Proxy(target, {
    get(t, key) {
      if (key in t) return t[key];
      if (key === 'measureText') return (s: string) => ({ width: helvetica(s) * 0.99 });
      if (key === 'fillText') return (text: string) => lines.push(text);
      return () => undefined;
    },
    set(t, key, value) {
      t[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  // "UC UC" is 31.66 in Helvetica, 31.34 on this canvas; 1 pt inset each side.
  const typed: Markup = { ...box('UC UC', 33.4, { fontSize: 10, textMargin: 1 }), type: 'typewriter' };
  drawMarkup(ctx, typed);
  assert.deepEqual(lines, ['UC UC']);
  // A text box of that size does wrap, as the saved PDF does.
  lines.length = 0;
  drawMarkup(ctx, { ...typed, type: 'text' });
  assert.deepEqual(lines, ['UC', 'UC']);
});
