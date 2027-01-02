import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts, rgb } from 'pdf-lib';
import type { Markup, StoredLink, Viewport } from '@nb/markup';
import { exportWithAnnotations } from '@nb/markup/export';
import { DEFAULT_SCALE, type Scale } from '@nb/measure';
import { splitPdf } from './pageTools.ts';
import { extractAnnotatedPages } from './extractPdf.ts';
import { createExtractedPdfCache } from './extractPdfCache.ts';
import { projectMarkupsForPdfExport } from '../review/annotatedPdfExport.ts';

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

function makeMarkup(overrides: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'pageIndex' | 'points'>): Markup {
  return {
    style: { stroke: '#e11d48', fill: null, width: 2, opacity: 1 },
    author: 'Tester',
    status: 'none',
    subject: overrides.type,
    createdAt: 1000,
    modifiedAt: 1000,
    ...overrides,
  };
}

/** Summarises each page's annotations and layers so old and new extracted PDFs can be compared. */
async function summarizePdf(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const pages = doc.getPages().map((page) => {
    const annots = (page.node.Annots()?.asArray() ?? []).map((entry) => {
      const d = doc.context.lookup(entry);
      if (!(d instanceof PDFDict)) return null;
      const subtype = d.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText() ?? null;
      const contents = d.lookupMaybe(PDFName.of('Contents'), PDFString, PDFHexString)?.decodeText() ?? null;
      const subj = d.lookupMaybe(PDFName.of('Subj'), PDFString, PDFHexString)?.decodeText() ?? null;
      const nm = d.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString)?.decodeText() ?? null;
      const hasMeasure = d.has(PDFName.of('Measure'));
      const oc = d.lookupMaybe(PDFName.of('OC'), PDFDict)?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText() ?? null;
      const dest = d.lookupMaybe(PDFName.of('Dest'), PDFArray);
      const destPage = dest ? doc.getPages().findIndex((p) => p.ref === dest.get(0)) : null;
      return { subtype, contents, subj, nm, hasMeasure, oc, destPage };
    });
    const vpCount = page.node.lookupMaybe(PDFName.of('VP'), PDFArray)?.size() ?? 0;
    return { annots, vpCount };
  });
  const ocProps = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
  const ocgs = (ocProps?.lookupMaybe(PDFName.of('OCGs'), PDFArray)?.asArray() ?? [])
    .map((r) => doc.context.lookupMaybe(r, PDFDict)?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText() ?? null)
    .filter(Boolean);
  const offOcgs = (ocProps?.lookupMaybe(PDFName.of('D'), PDFDict)?.lookupMaybe(PDFName.of('OFF'), PDFArray)?.asArray() ?? [])
    .map((r) => doc.context.lookupMaybe(r, PDFDict)?.lookupMaybe(PDFName.of('Name'), PDFString, PDFHexString)?.decodeText() ?? null)
    .filter(Boolean);
  return { pageCount: doc.getPageCount(), pages, ocgs, offOcgs };
}

async function makeBasePdf(pageCount: number): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Page ${i + 1}`, { x: 40, y: 740, size: 14, font, color: rgb(0, 0, 0) });
  }
  return toArrayBuffer(await doc.save());
}

test('fast extract matches whole-document extract for markups, measurements, scales, viewports and internal links', async () => {
  const stored = await makeBasePdf(6);
  const scale2: Scale = { metersPerPoint: 0.01, unit: 'm', label: '1:100', precision: 2, feetInches: false };
  const scale4: Scale = { metersPerPoint: 0.02, unit: 'm', label: '1:200', precision: 2, feetInches: false };
  const viewports: Viewport[] = [
    { id: 'vp-4', pageIndex: 4, name: 'Detail', rect: { x: 100, y: 100, w: 200, h: 200 }, scale: { metersPerPoint: 0.005, unit: 'm', label: '1:50', precision: 2, feetInches: false } },
    { id: 'vp-0', pageIndex: 0, name: 'Other', rect: { x: 50, y: 50, w: 100, h: 100 }, scale: scale2 },
  ];
  const markups: Markup[] = [
    makeMarkup({ id: 'm0', type: 'rect', pageIndex: 0, points: [[10, 10], [80, 80]] }),
    makeMarkup({ id: 'm2-rect', type: 'rect', pageIndex: 2, points: [[50, 50], [150, 120]], subject: 'Wall' }),
    makeMarkup({ id: 'm2-text', type: 'text', pageIndex: 2, points: [[60, 150], [200, 190]], text: 'Check joint', subject: 'Note' }),
    makeMarkup({ id: 'm2-len', type: 'length', pageIndex: 2, points: [[100, 220], [200, 220]], style: { stroke: '#16a34a', fill: null, width: 1.5, opacity: 1, showLabel: true }, subject: 'Span' }),
    makeMarkup({ id: 'm4-len', type: 'length', pageIndex: 4, points: [[120, 120], [220, 120]], style: { stroke: '#16a34a', fill: null, width: 1.5, opacity: 1, showLabel: true }, subject: 'Detail Span' }),
    makeMarkup({ id: 'm5-other', type: 'rect', pageIndex: 5, points: [[20, 20], [90, 90]] }),
  ];
  const links: StoredLink[] = [
    { id: 'lnk-in', pageIndex: 2, targetPage: 4, targetRect: null, confidence: 1, rect: { x: 20, y: 20, w: 40, h: 20 }, kind: 'detail', detail: 'A', label: 'Sheet 5', status: 'accepted' },
    { id: 'lnk-out', pageIndex: 2, targetPage: 5, targetRect: null, confidence: 1, rect: { x: 80, y: 20, w: 40, h: 20 }, kind: 'detail', detail: 'B', label: 'Sheet 6', status: 'accepted' },
  ];
  const pageScales: Record<number, Scale> = { 2: scale2, 4: scale4 };
  const scaleFor = (p: number) => pageScales[p] ?? DEFAULT_SCALE;
  const pages = [2, 4];

  const whole = await exportWithAnnotations(stored, markups, { scaleFor, pageScales, viewports, links });
  const [oldBytes] = await splitPdf(whole, [pages]);

  const { bytes: newBytes, usedFallback } = await extractAnnotatedPages(
    stored,
    pages,
    markups,
    { scaleFor, pageScales, viewports, links },
    async () => {
      throw new Error('should not fall back');
    },
  );
  assert.equal(usedFallback, false);

  const oldSum = await summarizePdf(oldBytes!);
  const newSum = await summarizePdf(newBytes);
  assert.equal(newSum.pageCount, oldSum.pageCount);
  assert.equal(newSum.pages[0]!.vpCount, oldSum.pages[0]!.vpCount);
  assert.equal(newSum.pages[1]!.vpCount, oldSum.pages[1]!.vpCount);

  // Page 0 (extracted page 2): markup annotations match identically; internal link points to
  // extracted page 1 (in the old splitPdf path, pdf-lib copyPages left link Dest refs broken at -1).
  assert.deepEqual(
    newSum.pages[0]!.annots.filter((a) => a?.subtype !== 'Link'),
    oldSum.pages[0]!.annots.filter((a) => a?.subtype !== 'Link'),
  );
  const internalLink = newSum.pages[0]!.annots.find((a) => a?.nm === 'lnk-in');
  assert.equal(internalLink?.destPage, 1);
  assert.equal(newSum.pages[0]!.annots.find((a) => a?.nm === 'lnk-out'), undefined);

  // Page 1 (extracted page 4): identical annotations including viewport-scaled measurement.
  assert.deepEqual(newSum.pages[1]!.annots, oldSum.pages[1]!.annots);
});

test('fast extract preserves unchanged imported annotations and updates edited imported annotations', async () => {
  const base = await makeBasePdf(4);
  const initialMarkups: Markup[] = [
    makeMarkup({ id: 'imp-keep', type: 'rect', pageIndex: 2, points: [[30, 30], [110, 90]], subject: 'KeepMe' }),
    makeMarkup({ id: 'imp-edit', type: 'text', pageIndex: 2, points: [[30, 120], [150, 160]], text: 'Before', subject: 'EditMe' }),
  ];
  const savedWithAnnots = toArrayBuffer(await exportWithAnnotations(base, initialMarkups));
  // Mark both as imported at /Annots indices 0 and 1 on page 2; edit only the second one.
  const { markupDigest } = await import('@nb/markup');
  const keep: Markup = { ...initialMarkups[0]!, pdfAnnot: { index: 0, id: 'imp-keep', digest: markupDigest(initialMarkups[0]!) } };
  const edited: Markup = {
    ...initialMarkups[1]!,
    text: 'After',
    pdfAnnot: { index: 1, id: 'imp-edit', digest: markupDigest(initialMarkups[1]!) },
  };
  const imported = { 2: [0, 1] };

  const whole = await exportWithAnnotations(savedWithAnnots, [keep, edited], { imported });
  const [oldBytes] = await splitPdf(whole, [[2]]);
  const { bytes: newBytes, usedFallback } = await extractAnnotatedPages(
    savedWithAnnots,
    [2],
    [keep, edited],
    { imported },
    async () => {
      throw new Error('should not fall back');
    },
  );
  assert.equal(usedFallback, false);
  assert.deepEqual(await summarizePdf(newBytes), await summarizePdf(oldBytes!));
});

test('fast extract preserves existing PDF layers and adds new markup layers', async () => {
  const doc = await PDFDocument.create();
  const ocgOn = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Arch') }));
  const ocgOff = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('HiddenGrid') }));
  doc.catalog.set(
    PDFName.of('OCProperties'),
    doc.context.obj({
      OCGs: [ocgOn, ocgOff],
      D: { Order: [ocgOn, ocgOff], OFF: [ocgOff] },
    }),
  );
  doc.addPage([612, 792]);
  const p1 = doc.addPage([612, 792]);
  p1.node.set(PDFName.of('Resources'), doc.context.obj({ Properties: { L1: ocgOn } }));
  const stored = toArrayBuffer(await doc.save());

  // Markup on a brand-new layer -> fast path succeeds and preserves Arch + adds MarkupLayer.
  const markups = [makeMarkup({ id: 'm1', type: 'rect', pageIndex: 1, points: [[10, 10], [80, 80]], layer: 'MarkupLayer' })];
  const whole = await exportWithAnnotations(stored, markups);
  const [oldBytes] = await splitPdf(whole, [[1]]);
  const { bytes: newBytes, usedFallback } = await extractAnnotatedPages(stored, [1], markups, {}, async () => oldBytes!);
  assert.equal(usedFallback, false);
  assert.deepEqual(await summarizePdf(newBytes), await summarizePdf(oldBytes!));

  // Markup assigned to source's HiddenGrid layer (not referenced on page 1) -> falls back to preserve OFF state.
  const hiddenMarkups = [makeMarkup({ id: 'm2', type: 'rect', pageIndex: 1, points: [[10, 10], [80, 80]], layer: 'HiddenGrid' })];
  const wholeHidden = await exportWithAnnotations(stored, hiddenMarkups);
  const [oldHidden] = await splitPdf(wholeHidden, [[1]]);
  const resHidden = await extractAnnotatedPages(stored, [1], hiddenMarkups, {}, async () => oldHidden!);
  assert.equal(resHidden.usedFallback, true);
  const sumHidden = await summarizePdf(resHidden.bytes);
  assert.ok(sumHidden.offOcgs.includes('HiddenGrid'));
});

test('fast extract preserves form widgets on extracted pages', async () => {
  const doc = await PDFDocument.create();
  const form = doc.getForm();
  const p0 = doc.addPage([612, 792]);
  const p1 = doc.addPage([612, 792]);
  const f0 = form.createTextField('field0');
  f0.setText('Ignore');
  f0.addToPage(p0, { x: 40, y: 700, width: 120, height: 20 });
  const f1 = form.createTextField('field1');
  f1.setText('Keep');
  f1.addToPage(p1, { x: 40, y: 700, width: 120, height: 20 });
  const stored = toArrayBuffer(await doc.save());

  const markups = [makeMarkup({ id: 'm1', type: 'rect', pageIndex: 1, points: [[10, 10], [80, 80]] })];
  const whole = await exportWithAnnotations(stored, markups);
  const [oldBytes] = await splitPdf(whole, [[1]]);
  const { bytes: newBytes, usedFallback } = await extractAnnotatedPages(stored, [1], markups, {}, async () => oldBytes!);
  assert.equal(usedFallback, false);
  const oldSum = await summarizePdf(oldBytes!);
  const newSum = await summarizePdf(newBytes);
  assert.deepEqual(newSum, oldSum);
  assert.ok(newSum.pages[0]!.annots.some((a) => a?.subtype === 'Widget'));
});

test('fast extract calls embedFont only for fonts used on extracted pages', async () => {
  const stored = await makeBasePdf(3);
  const markups: Markup[] = [
    makeMarkup({ id: 'm0', type: 'text', pageIndex: 0, points: [[10, 10], [100, 40]], text: 'Page 0 mono', style: { stroke: '#000', fill: null, width: 1, opacity: 1, fontFamily: 'mono' } }),
    makeMarkup({ id: 'm2', type: 'text', pageIndex: 2, points: [[10, 10], [100, 40]], text: 'Page 2 sans', style: { stroke: '#000', fill: null, width: 1, opacity: 1, fontFamily: 'sans' } }),
  ];
  const embedded: string[] = [];
  const { bytes, usedFallback } = await extractAnnotatedPages(
    stored,
    [2],
    markups,
    {
      embedFont: async (d, name) => {
        embedded.push(name);
        return d.embedFont(name);
      },
    },
    async () => {
      throw new Error('should not fall back');
    },
  );
  assert.equal(usedFallback, false);
  assert.deepEqual(embedded, [StandardFonts.Helvetica]);
  const sum = await summarizePdf(bytes);
  assert.equal(sum.pages[0]!.annots.length, 1);
});

test('fast extract handles review-document projected markups and signed PDFs', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ SigFlags: PDFNumber.of(3), Fields: [] }));
  const stored = toArrayBuffer(await doc.save());

  const rawMarkups: Markup[] = [
    makeMarkup({ id: 'r0', type: 'rect', pageIndex: 0, points: [[10, 10], [80, 80]], seq: 1 }),
    makeMarkup({ id: 'r1', type: 'rect', pageIndex: 1, points: [[20, 20], [90, 90]], seq: 2, status: 'accepted' }),
  ];
  const projected = projectMarkupsForPdfExport(rawMarkups, { statuses: [] });

  const whole = await exportWithAnnotations(stored, projected.markups, { columns: projected.columns, statuses: projected.statuses });
  const [oldBytes] = await splitPdf(whole, [[1]]);
  const { bytes: newBytes, usedFallback } = await extractAnnotatedPages(
    stored,
    [1],
    projected.markups,
    { columns: projected.columns, statuses: projected.statuses },
    async () => oldBytes!,
  );
  assert.equal(usedFallback, false);
  assert.deepEqual(await summarizePdf(newBytes), await summarizePdf(oldBytes!));
});

test('falls back for duplicate pages, legends on extracted pages, and pre-existing BSIAnnotColumns', async () => {
  const stored = await makeBasePdf(3);
  let fallbacks = 0;
  const fb = async () => {
    fallbacks += 1;
    return new Uint8Array([1]);
  };

  // Duplicate pages -> fallback.
  assert.equal((await extractAnnotatedPages(stored, [1, 1], [], {}, fb)).usedFallback, true);
  assert.equal(fallbacks, 1);

  // Legend on non-extracted page -> fast path!
  const legendOn0 = makeMarkup({ id: 'leg0', type: 'legend', pageIndex: 0, points: [[10, 10], [200, 120]] });
  assert.equal((await extractAnnotatedPages(stored, [1], [legendOn0], {}, fb)).usedFallback, false);
  assert.equal(fallbacks, 1);

  // Legend on extracted page -> fallback!
  assert.equal((await extractAnnotatedPages(stored, [0], [legendOn0], {}, fb)).usedFallback, true);
  assert.equal(fallbacks, 2);

  // Pre-existing /BSIAnnotColumns in source catalog -> fallback!
  const colDoc = await PDFDocument.create();
  colDoc.addPage([612, 792]);
  colDoc.catalog.set(PDFName.of('BSIAnnotColumns'), colDoc.context.register(colDoc.context.obj([{ Name: PDFString.of('Priority') }])));
  const colStored = toArrayBuffer(await colDoc.save());
  assert.equal((await extractAnnotatedPages(colStored, [0], [], {}, fb)).usedFallback, true);
  assert.equal(fallbacks, 3);
});

test('ExtractedPdfCache reuses in-flight and completed builds and invalidates on edits', async () => {
  const listeners = new Set<() => void>();
  const store = {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    emit() {
      for (const fn of listeners) fn();
    },
  };
  const cache = createExtractedPdfCache();
  let builds = 0;
  let resolveBuild!: (u: Uint8Array) => void;
  const startBuild = () => {
    builds += 1;
    return new Promise<Uint8Array>((resolve) => {
      resolveBuild = resolve;
    });
  };
  const key = { fileHash: 'h1', settingsKey: 's1', pages: [1, 2] };

  // Prewarm starts build; subsequent get reuses the exact in-flight promise.
  cache.prewarm(store, key, startBuild);
  assert.equal(builds, 1);
  const hit1 = cache.get(store, key, startBuild);
  assert.equal(builds, 1);
  assert.equal(hit1.ready, false);

  const bytes1 = new Uint8Array([10, 20]);
  resolveBuild(bytes1);
  assert.equal(await hit1.promise, bytes1);

  // Completed build is reused and marked ready.
  const hit2 = cache.get(store, key, startBuild);
  assert.equal(builds, 1);
  assert.equal(hit2.ready, true);
  assert.equal(await hit2.promise, bytes1);

  // Store edit invalidates cache immediately.
  store.emit();
  const hit3 = cache.get(store, key, startBuild);
  assert.equal(builds, 2);
  assert.equal(hit3.ready, false);
  // Edit while build #2 is still in flight: resolving #2 must not pollute cache for #3.
  const resolveBuild2 = resolveBuild;
  store.emit();
  resolveBuild2(new Uint8Array([30]));
  await hit3.promise;

  const hit4 = cache.get(store, key, startBuild);
  assert.equal(builds, 3);
  const bytes4 = new Uint8Array([40]);
  resolveBuild(bytes4);
  assert.equal(await hit4.promise, bytes4);

  // Different pages or settings or fileHash miss the cache.
  const hit5 = cache.get(store, { ...key, pages: [1] }, async () => new Uint8Array([50]));
  assert.deepEqual(await hit5.promise, new Uint8Array([50]));

  // Rejected prewarm does not poison subsequent get and does not cause unhandled rejection.
  let failOnce = true;
  cache.prewarm(store, { ...key, pages: [0] }, async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient');
    }
    return new Uint8Array([60]);
  });
  await new Promise((r) => setTimeout(r, 0));
  const hit6 = cache.get(store, { ...key, pages: [0] }, async () => new Uint8Array([60]));
  assert.deepEqual(await hit6.promise, new Uint8Array([60]));
});
