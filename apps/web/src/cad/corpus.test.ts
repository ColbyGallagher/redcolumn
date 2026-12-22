import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { formatLength, polygonArea, type Scale } from '@nb/measure';
import { readPdfExtras } from '@nb/markup/pdfExtras';
import { scaleOfMarkup, type Viewport } from '@nb/markup/viewports';
import { importViewports, userToPage } from '../../../../packages/markup/src/bluebeam';
import { convertCad, type ConvertOptions } from './convert';
import { readDrawing } from './convert';
import type { Prim } from './render';
import { planSheets } from './sheets';
import { readLayers } from '../documents/layers';

/**
 * The measuring accuracy corpus (scripts/make_cad_accuracy_corpus.py): every drawing is
 * converted, the PDF is read back the way the viewer reads it (PDFium's line work, which the
 * measure tools snap to, and the /VP scales), and each target is measured from the snapped
 * points through the scale the viewer would use there. Lengths must match to 1/16".
 */

type Pt = [number, number];
interface Target {
  id: string;
  kind: 'length' | 'area';
  page: string;
  /** PDF points, origin bottom-left. */
  points: Pt[];
  expected: number;
  unit: 'in' | 'mm' | 'm';
  shows?: string;
}
interface ModelTarget {
  id: string;
  kind: 'length' | 'area';
  model: Pt[];
  expected: number;
  unit: 'in' | 'mm' | 'm';
  shows?: string;
  convert?: { units?: number };
}
interface Entry {
  units: string;
  pages: string[];
  scales?: Record<string, string[]>;
  hatches?: { page: string; layer: string; expected: number; unit: 'in' | 'mm' | 'm' }[];
  lineweights?: Record<string, number>;
  layers?: string[];
  text?: string[];
  targets?: Target[];
  extents?: [number, number, number, number];
  /** Page points (PDF, origin bottom-left) where a viewport would draw if it were not cut to its frame. */
  hidden?: Record<string, Pt[]>;
  modelTargets?: ModelTarget[];
}

const dir = new URL('../../test/fixtures/cad/accuracy/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as { tolerance: { lengthMeters: number }; drawings: Record<string, Entry> };
const TOL = manifest.tolerance.lengthMeters;
const M_PER: Record<string, number> = { in: 0.0254, mm: 0.001, m: 1 };
const fontDir = new URL('../../public/fonts/', import.meta.url);
const font = (n: string) => new Uint8Array(readFileSync(new URL(`Liberation${n}-Regular.ttf`, fontDir)));
const fonts = { sans: font('Sans'), serif: font('Serif'), mono: font('Mono') };

// The app's PDFium worker, run in this process (as scripts/bench does).
await import(new URL('../../../../scripts/bench/pdf-node.mjs', import.meta.url).href);
interface PdfNode {
  open(bytes: Uint8Array): Promise<{ docId: number; pages: { width: number; height: number }[] }>;
  text(docId: number, page: number): Promise<{ text: string }[]>;
  geometry(docId: number, page: number): Promise<{ segments: Float32Array }>;
  close(docId: number): Promise<void>;
}
const pdfium = await (globalThis as unknown as { __pdfNode(): Promise<PdfNode> }).__pdfNode();

/** What a converted PDF gives the viewer, per page. */
interface ReadPage {
  name: string;
  height: number;
  ends: Pt[];
  segments: [Pt, Pt][];
  words: string;
  pageScale: Scale | null;
  viewports: Viewport[];
  toPage: (x: number, y: number) => Pt;
}

async function readBack(pdf: Uint8Array, names: string[]): Promise<ReadPage[]> {
  const extras = (await readPdfExtras(pdf))!;
  const { docId } = await pdfium.open(pdf.slice());
  const pages: ReadPage[] = [];
  for (const [i, page] of extras.pages.entries()) {
    const { segments } = await pdfium.geometry(docId, i);
    const segs: [Pt, Pt][] = [];
    for (let k = 0; k + 3 < segments.length; k += 4) segs.push([[segments[k]!, segments[k + 1]!], [segments[k + 2]!, segments[k + 3]!]]);
    const { scale, viewports } = importViewports(i, page);
    const words = (await pdfium.text(docId, i)).map((w) => w.text).join(' ');
    pages.push({ name: names[i]!, height: page.height, ends: segs.flat(), segments: segs, words, pageScale: scale, viewports, toPage: userToPage(page.matrix) });
  }
  await pdfium.close(docId);
  return pages;
}

/** The line-work end nearest `p` (page coordinates), as endpoint snapping finds it. */
function snap(page: ReadPage, p: Pt, within = 1): Pt | null {
  let best: Pt | null = null;
  let bestD = within;
  for (const q of page.ends) {
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  }
  return best;
}

function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
}

const NO_SCALE: Scale = { metersPerPoint: 0, unit: 'in', feetInches: false, precision: 2, label: 'none' };

/** Measures snapped points the way a markup is measured: through its first point's viewport, else the page scale. */
function measure(page: ReadPage, pageIndex: number, kind: 'length' | 'area', pts: Pt[]): { value: number; scale: Scale } {
  const scale = scaleOfMarkup({ points: pts, pageIndex }, page.pageScale ?? NO_SCALE, page.viewports);
  const mpp = scale.metersPerPoint;
  if (kind === 'length') return { value: Math.hypot(pts[1]![0] - pts[0]![0], pts[1]![1] - pts[0]![1]) * mpp, scale };
  return { value: polygonArea(pts) * mpp * mpp, scale };
}

export interface Result {
  drawing: string;
  id: string;
  kind: 'length' | 'area';
  expectedM: number;
  measuredM: number | null;
  shows?: string;
  shown?: string;
}
export const results: Result[] = [];

function check(drawing: string, page: ReadPage, pageIndex: number, t: { id: string; kind: 'length' | 'area'; expected: number; unit: string; shows?: string }, at: Pt[]) {
  const snapped = at.map((p) => snap(page, p));
  const expectedM = t.kind === 'length' ? t.expected * M_PER[t.unit]! : t.expected * M_PER[t.unit]! ** 2;
  if (snapped.some((p) => !p)) {
    results.push({ drawing, id: t.id, kind: t.kind, expectedM, measuredM: null });
    assert.fail(`${drawing}: ${t.id}: no line work at ${JSON.stringify(at.filter((_, i) => !snapped[i]))} on ${page.name}`);
  }
  const { value, scale } = measure(page, pageIndex, t.kind, snapped as Pt[]);
  const shown = t.kind === 'length' ? formatLength(value, scale) : undefined;
  results.push({ drawing, id: t.id, kind: t.kind, expectedM, measuredM: value, shows: t.shows, shown });
  if (t.kind === 'length') {
    assert.ok(Math.abs(value - expectedM) <= TOL, `${drawing}: ${t.id}: measured ${value / M_PER[t.unit]!} ${t.unit}, expected ${t.expected} (off by ${((value - expectedM) / 0.0254).toFixed(4)} in)`);
    if (t.shows) assert.equal(shown, t.shows, `${drawing}: ${t.id}`);
  } else {
    // An area off by at most the 1/16" length tolerance along its perimeter.
    const perimeter = (snapped as Pt[]).reduce((s, p, i, a) => s + Math.hypot(a[(i + 1) % a.length]![0] - p[0], a[(i + 1) % a.length]![1] - p[1]), 0) * scale.metersPerPoint;
    assert.ok(Math.abs(value - expectedM) <= (TOL * perimeter) / 2, `${drawing}: ${t.id}: measured ${value / M_PER[t.unit]! ** 2} sq ${t.unit}, expected ${t.expected}`);
  }
}

const prims = (ps: readonly Prim[]): Prim[] => ps.flatMap((p) => (p.k === 'clip' ? prims(p.prims) : [p]));

/** Signed area of a path's closed loops (its outline, less its holes as even-odd fills them). */
function loopsArea(d: readonly (readonly [string, ...number[]])[]): number {
  const loops: Pt[][] = [];
  for (const c of d) {
    if (c[0] === 'M') loops.push([[c[1]!, c[2]!]]);
    else if (c[0] === 'L') loops[loops.length - 1]!.push([c[1]!, c[2]!]);
  }
  const areas = loops.map((l) => polygonArea(l)).sort((a, b) => b - a);
  return areas[0]! - areas.slice(1).reduce((s, a) => s + a, 0);
}

for (const [name, entry] of Object.entries(manifest.drawings)) {
  const bytes = new Uint8Array(readFileSync(new URL(`${name}.dxf`, dir)));

  if (entry.targets?.length) {
    test(`${name}: every target measures what it was drawn at, to 1/16"`, async () => {
      const { pdf, report } = await convertCad(`${name}.dxf`, bytes, { fonts });
      assert.deepEqual(
        report.pages.map((p) => p.name),
        entry.pages,
      );
      for (const [page, labels] of Object.entries(entry.scales ?? {})) {
        assert.deepEqual(
          report.pages.find((p) => p.name === page)?.viewports.map((v) => v.scale),
          labels,
          `${name}: ${page} scales`,
        );
      }
      assert.ok(!report.warnings.some((w) => w.kind === 'scale-check' || w.kind === 'nonstandard-scale' || w.kind === 'units-assumed'), JSON.stringify(report.warnings));
      const pages = await readBack(pdf, entry.pages);
      for (const t of entry.targets!) {
        const i = entry.pages.indexOf(t.page);
        const page = pages[i]!;
        check(name, page, i, t, t.points.map(([x, y]) => page.toPage(x, y)));
      }
      for (const [pageName, pts] of Object.entries(entry.hidden ?? {})) {
        const page = pages[entry.pages.indexOf(pageName)]!;
        for (const [x, y] of pts) {
          const p = page.toPage(x, y);
          const near = page.segments.find(([a, b]) => segmentDistance(p, a, b) < 0.5);
          assert.ok(!near, `${name}: line work at ${p} on ${pageName}, outside the viewport that draws it: ${JSON.stringify(near)}`);
        }
      }
      for (const text of entry.text ?? []) assert.ok(pages.some((p) => p.words.includes(text)), `${name}: text "${text}" is searchable`);
      // CAD layers come back as the PDF's layers, by name, as the Layers panel lists them.
      const pdfLayers = (await readLayers(pdf)).map((l) => l.name);
      for (const layer of entry.layers ?? []) assert.ok(pdfLayers.includes(layer), `${name}: layer "${layer}" in ${JSON.stringify(pdfLayers)}`);
    });
  }

  if (entry.hatches?.length || entry.lineweights) {
    test(`${name}: hatch areas and lineweights`, async () => {
      const { drawing } = readDrawing(`${name}.dxf`, bytes);
      const { sheets } = planSheets(drawing, { colorMode: 'color', lineweights: true });
      for (const h of entry.hatches ?? []) {
        const sheet = sheets.find((s) => s.name === h.page)!;
        const fills = prims(sheet.prims).filter((p) => p.k === 'fill' && p.layer === h.layer);
        assert.equal(fills.length, 1, `${name}: one fill on ${h.layer}`);
        const fill = fills[0]! as Extract<Prim, { k: 'fill' }>;
        const xs = fill.d.filter((c) => c[0] !== 'Z').map((c) => [c[1] as number, c[2] as number] as Pt);
        const centre: Pt = [xs.reduce((s, p) => s + p[0], 0) / xs.length, xs.reduce((s, p) => s + p[1], 0) / xs.length];
        const vp = sheet.viewports.find((v) => centre[0] >= v.rect.x && centre[0] <= v.rect.x + v.rect.w && centre[1] >= v.rect.y && centre[1] <= v.rect.y + v.rect.h)!;
        const mpp = vp.scale.unitsPerPoint * { ft: 0.3048, in: 0.0254, mm: 0.001, cm: 0.01, m: 1, km: 1000, yd: 0.9144, mi: 1609.344 }[vp.scale.unit];
        const area = loopsArea(fill.d as never) * mpp * mpp;
        const expected = h.expected * M_PER[h.unit]! ** 2;
        assert.ok(Math.abs(area / expected - 1) < 1e-6, `${name}: hatch on ${h.layer}: ${area} m², expected ${expected}`);
      }
      for (const [layer, mm] of Object.entries(entry.lineweights ?? {})) {
        const strokes = sheets.flatMap((s) => prims(s.prims)).filter((p) => p.k === 'stroke' && p.layer === layer) as Extract<Prim, { k: 'stroke' }>[];
        assert.ok(strokes.length, `${name}: strokes on ${layer}`);
        for (const s of strokes) assert.ok(Math.abs(s.width - (mm * 72) / 25.4) < 1e-3, `${name}: ${layer} drawn ${s.width} pt wide, expected ${mm} mm`);
      }
    });
  }

  if (entry.modelTargets?.length) {
    const variants = new Map<string, ModelTarget[]>();
    for (const t of entry.modelTargets) variants.set(JSON.stringify(t.convert ?? {}), [...(variants.get(JSON.stringify(t.convert ?? {})) ?? []), t]);
    for (const [opts, targets] of variants) {
      test(`${name}: model space ${opts} measures what it was drawn at, to 1/16"`, async () => {
        const { pdf, report } = await convertCad(`${name}.dxf`, bytes, { fonts, ...(JSON.parse(opts) as Partial<ConvertOptions>) });
        assert.deepEqual(
          report.pages.map((p) => p.name),
          ['Model'],
        );
        const [page] = await readBack(pdf, ['Model']);
        // The page spans the model's extents, so a model point lands in proportion across it.
        const [x0, y0, x1, y1] = entry.extents!;
        const w = report.pages[0]!.widthPt;
        const h = report.pages[0]!.heightPt;
        for (const t of targets) {
          const at = t.model.map(([x, y]) => page!.toPage(((x - x0) / (x1 - x0)) * w, ((y - y0) / (y1 - y0)) * h));
          check(name, page!, 0, t, at);
        }
      });
    }
  }
}

after(async () => {
  if (!process.env.CAD_ACCURACY_REPORT) return;
  const rows = results.map((r) => {
    const err = r.measuredM === null ? 'not found' : r.kind === 'length' ? `${((r.measuredM - r.expectedM) / 0.0254).toFixed(4)} in` : `${((r.measuredM / r.expectedM - 1) * 100).toFixed(4)} %`;
    return `| ${r.drawing} | ${r.id} | ${err} | ${r.shows ?? ''} | ${r.shown ?? ''} |`;
  });
  console.log(['| drawing | target | error | expected shown | shown |', '|---|---|---|---|---|', ...rows].join('\n'));
});
