import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { measureLabel, SCALE_PRESETS, type Scale } from '@nb/measure';
import type { DetectedLink } from '@nb/sheets';
import type { Assembly } from './assemblies.ts';
import { userToPage } from './bluebeam.ts';
import { exportWithAnnotations } from './export.ts';
import { importableFromDict, importAnnotations } from './import.ts';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { readPdfExtras, restoreFileRecords } from './pdfExtras.ts';
import { decodePdfString } from './pdfText.ts';
import { MarkupStore } from './store.ts';
import type { TakeoffProposal } from './aiReview.ts';
import type { Viewport } from './viewports.ts';

/**
 * A takeoff PDF whose /NBAssemblies grows past what pdf-lib can decode in one piece (about 125,000
 * characters in V8): opening it used to lose the assemblies and, with them, every scale the file
 * records, so a measurement drew at 1:1 without any message (#740, part B).
 */

const scale = SCALE_PRESETS.find((p) => p.label === '1:50')!.scale;

/** A staircase of 1,230 steps of half a point each: 615 points long, so 615 / 72 × 0.0254 × 50 = 10.85 m at 1:50. */
const staircase: Point[] = Array.from({ length: 1231 }, (_, i) => [10 + 0.5 * Math.ceil(i / 2), 10 + 0.5 * Math.floor(i / 2)]);
const EXPECTED_LENGTH = '10.85 m';

/** 203 assemblies with 650 items between them, whose JSON is exactly `size` characters (the padding is in the names). */
function assemblies(size: number): Assembly[] {
  const make = (pad: number): Assembly[] =>
    Array.from({ length: 203 }, (_, a) => ({
      id: `asm-${a}`,
      name: `Assembly ${a}${'x'.repeat(a === 0 ? 0 : pad)}`,
      variables: [{ name: 'Spacing', value: 0.4 }],
      items: Array.from({ length: a < 41 ? 4 : 3 }, (_, i) => ({ id: `it-${a}-${i}`, name: `Item ${a}.${i}`, unit: 'ea', formula: '[Length] / [Spacing] + 1' })),
    }));
  const base = JSON.stringify(make(0)).length;
  const pad = Math.floor((size - base) / 202);
  const list = make(pad);
  // The rest goes into the first name, so the size is exact.
  list[0]!.name += 'x'.repeat(size - JSON.stringify(list).length);
  assert.equal(JSON.stringify(list).length, size);
  assert.equal(list.reduce((n, a) => n + a.items.length, 0), 650);
  return list;
}

/** A long review history: proposals the person has decided on, each with its reasoning. */
function history(count: number): TakeoffProposal[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i}`,
    markupId: 'mark',
    assemblyId: 'asm-0',
    reasoning: `The legend on sheet ${i % 40} shows this run as the first assembly, which agrees with the notes beside it. `.repeat(2),
    source: 'Claude',
    createdAt: 1000 + i,
    ...(i % 2 ? { rejected: { by: 'Hana', at: 2000 + i } } : {}),
  }));
}

const mark = (): Markup => ({
  id: 'mark',
  seq: 1,
  type: 'polylength',
  pageIndex: 0,
  points: staircase,
  subject: 'Kerb',
  assemblyId: 'asm-0',
  style: { ...DEFAULT_STYLES.polylength },
  status: 'none',
  author: 'me',
  createdAt: 1,
  modifiedAt: 1,
});

async function blank(pages = 1): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]);
  return (await doc.save()).slice().buffer as ArrayBuffer;
}

/** A saved takeoff: the mark linked to the first assembly, a 1:50 page scale, the catalogue and the review history. */
async function takeoffFile(size: number, reviews: number): Promise<Uint8Array> {
  return exportWithAnnotations(await blank(), [mark()], {
    scaleFor: () => scale,
    pageScales: { 0: scale },
    assemblies: assemblies(size),
    aiReview: { takeoff: history(reviews), counts: [], rejected: [], columns: [], findings: [] },
  });
}

/** What the app does on opening a file: read the extras, import the markups, hand both to the store. */
async function open(bytes: Uint8Array, { records = true } = {}) {
  const extras = (await readPdfExtras(bytes))!;
  assert.ok(extras, 'the file is read');
  const markups: Markup[] = [];
  const links: DetectedLink[] = [];
  const imported: Record<number, number[]> = {};
  const scales: Record<number, Scale> = {};
  const viewports: Viewport[] = [];
  extras.pages.forEach((page, p) => {
    const toPage = userToPage(page.matrix);
    const annotations = page.annots.flatMap((a, i) => (a ? [importableFromDict(i, a, toPage, page.objectNumbers[i])] : []));
    const result = importAnnotations(p, annotations, () => null, extras);
    markups.push(...result.markups);
    links.push(...result.links);
    imported[p] = result.imported;
    if (result.scale) scales[p] = result.scale;
    if (result.viewports) viewports.push(...result.viewports);
  });
  const store = await MarkupStore.open(`large-${Math.random()}`, { persist: false });
  store.importAnnotations(markups, links, imported, {
    // Without `records`, as 0.2.0 imported a file whose records it could not read.
    ...(records
      ? {
          scales,
          viewports,
          ...(extras.assemblies ? { assemblies: extras.assemblies } : {}),
          ...(extras.estimating ? { estimating: extras.estimating } : {}),
          ...(extras.aiReview ? { aiReview: extras.aiReview } : {}),
          unreadRecords: extras.unreadRecords ?? [],
        }
      : {}),
    pageCount: extras.pages.length,
  });
  return { extras, store };
}

/** What the app writes on Save. */
function save(original: Uint8Array, store: MarkupStore): Promise<Uint8Array> {
  return exportWithAnnotations(original.slice().buffer as ArrayBuffer, store.all(), {
    scaleFor: (i) => store.scaleFor(i),
    pageScales: store.allScales(),
    viewports: store.allViewports(),
    imported: store.importedAnnotations(),
    assemblies: store.assemblies(),
    estimating: store.estimating(),
    aiReview: store.aiReviewForSave(),
    unreadRecords: store.unreadRecords(),
  });
}

/** The scale, counts, the mark's link and its calculated quantity, as a person would see them. */
function check(store: MarkupStore, reviews: number) {
  const found = store.all().filter((m) => m.type === 'polylength');
  assert.equal(found.length, 1, 'the mark is there');
  const m = found[0]!;
  assert.equal(store.scaleOf(m).label, '1:50', 'the stored scale, not 1:1');
  assert.equal(measureLabel('polylength', m.points, store.scaleOf(m)), EXPECTED_LENGTH);
  assert.equal(store.assemblies().length, 203);
  assert.equal(store.assemblies().reduce((n, a) => n + a.items.length, 0), 650);
  assert.equal(m.assemblyId, 'asm-0', 'the mark is still linked to the first assembly');
  assert.equal(store.aiReview().takeoff.length, reviews, 'the review history');
}

// The two sizes of the report's test files, and a catalogue ten times as big with a long review history.
const CASES: [size: number, reviews: number][] = [[120_720, 0], [124_499, 0], [1_100_000, 2000]];

for (const [size, reviews] of CASES) {
  test(`${size.toLocaleString('en')} characters of assemblies and ${reviews} past reviews: open, save, close and reopen keep scale, counts, link and quantity`, async () => {
    const original = await takeoffFile(size, reviews);
    const text = (await PDFDocument.load(original)).catalog.lookup(PDFName.of('NBAssemblies'), PDFHexString);
    assert.equal(decodePdfString(text).length, size, 'the catalogue is as long as the case says');

    const first = await open(original);
    assert.equal(first.extras.unreadRecords, undefined);
    check(first.store, reviews);
    const saved = await save(original, first.store);
    await first.store.destroy();

    // Close and reopen from what was saved, twice over.
    const second = await open(saved);
    assert.equal(second.extras.unreadRecords, undefined);
    check(second.store, reviews);
    const again = await save(saved, second.store);
    await second.store.destroy();
    const third = await open(again);
    check(third.store, reviews);
    assert.deepEqual(third.store.assemblies(), assemblies(size).map((a) => ({ ...a })), 'every assembly is as it was written');
    await third.store.destroy();
  });
}

test('a catalogue that cannot be read does not take the scale with it, and saving keeps the file’s own copy', async () => {
  const original = await takeoffFile(124_499, 10);
  const doc = await PDFDocument.load(original);
  // Damaged JSON: the file's own record, which this app cannot make anything of.
  const damaged = JSON.stringify(assemblies(124_499)).slice(0, 100_000);
  doc.catalog.set(PDFName.of('NBAssemblies'), PDFHexString.fromText(damaged));
  const broken = await doc.save();

  const { extras, store } = await open(broken);
  assert.deepEqual(extras.unreadRecords, ['assemblies']);
  assert.deepEqual(store.unreadRecords(), ['assemblies']);
  assert.equal(store.assemblies().length, 0);
  const m = store.all().find((x) => x.type === 'polylength')!;
  assert.equal(store.scaleOf(m).label, '1:50', 'the page scale is read on its own');
  assert.equal(measureLabel('polylength', m.points, store.scaleOf(m)), EXPECTED_LENGTH);

  // Saving writes the (empty) assemblies the store has, unless it knows the file's are unread.
  const saved = await save(broken, store);
  const after = (await PDFDocument.load(saved)).catalog.lookupMaybe(PDFName.of('NBAssemblies'), PDFString, PDFHexString);
  assert.ok(after, 'the record is still in the file');
  assert.equal(decodePdfString(after), damaged, 'and is exactly what the file had');
  assert.equal(store.aiReview().takeoff.length, 10, 'what could be read still loads');
  await store.destroy();
});

test('decoding in pieces gives the text the whole-string decoder does, across piece boundaries', () => {
  // An astral character straddling every possible piece boundary, in UTF-16 with a byte order mark.
  for (const lead of [16382, 16383, 16384, 16385, 40000]) {
    const s = `${'a'.repeat(lead)}😀${'é'.repeat(30000)}😀z`;
    const hex = PDFHexString.fromText(s);
    assert.equal(decodePdfString(hex), s);
  }
  // PDFDocEncoding, one byte a character, well past the length pdf-lib can decode at once.
  const plain = 'x'.repeat(300_000);
  assert.equal(decodePdfString(PDFString.of(plain)), plain);
  assert.equal(decodePdfString(PDFHexString.fromText('short')), 'short');
});

test('a document imported before the file’s records could be read gets them back before it is saved', async () => {
  const original = await takeoffFile(124_499, 5);
  // As 0.2.0 left it: markups imported, but no assemblies, no review list and no page scale.
  const { store } = await open(original, { records: false });
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  assert.equal(store.recordsChecked(), false);
  assert.equal(store.assemblies().length, 0);
  assert.notEqual(store.scaleOf(store.all()[0]!).label, '1:50');

  await restoreFileRecords(original, store);
  assert.equal(store.recordsChecked(), true);
  check(store, 5);

  // Saving writes the records and the scale back, not an empty list and no scale.
  const saved = await save(original, store);
  const again = await open(saved);
  check(again.store, 5);
  assert.equal((await readPdfExtras(saved))!.pages[0]!.viewports.length, 1, 'the page scale is still in the file');
  // Once only: a later reading does not undo what was changed since.
  store.setAssemblies([]);
  await restoreFileRecords(original, store);
  assert.equal(store.assemblies().length, 0);
  await store.destroy();
  await again.store.destroy();
});

test('the re-read puts back only a kind of record the document has none of: renames, deletions and changes since stay', async () => {
  const detail = (id: string, x: number) => ({ id, pageIndex: 0, name: id, rect: { x, y: 50, w: 100, h: 100 }, scale: SCALE_PRESETS.find((q) => q.label === '1:20')!.scale });
  const original = await exportWithAnnotations(await blank(), [mark()], {
    scaleFor: () => scale,
    pageScales: { 0: scale },
    viewports: [detail('vp-a', 50), detail('vp-b', 300)],
    assemblies: assemblies(120_720),
  });
  // A healthy document that predates the flag, then edited.
  const { store } = await open(original);
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  assert.equal(store.assemblies().length, 203);
  assert.equal(store.allViewports().length, 2);
  const list = store.assemblies().filter((a) => a.id !== 'asm-2').map((a) => (a.id === 'asm-1' ? { ...a, name: 'Renamed since' } : a));
  store.setAssemblies(list);
  store.setScale([0], SCALE_PRESETS.find((q) => q.label === '1:100')!.scale);
  store.removeViewport(store.allViewports()[0]!.id);
  const kept = store.allViewports().map((v) => v.id);

  assert.equal(await restoreFileRecords(original, store), true);
  assert.equal(store.recordsChecked(), true);
  assert.equal(store.assemblies().length, 202, 'a deleted assembly stays deleted');
  assert.equal(store.assemblies().find((a) => a.id === 'asm-1')!.name, 'Renamed since', 'a rename is not undone');
  assert.equal(store.assemblies().some((a) => a.id === 'asm-2'), false);
  assert.equal(store.allScales()[0]!.label, '1:100', 'a changed page scale is not put back');
  assert.deepEqual(store.allViewports().map((v) => v.id), kept, 'a removed viewport is not put back');
  await store.destroy();
});

test('a file that cannot be read at all leaves the document unchecked', async () => {
  const { store } = await open(await takeoffFile(120_720, 0), { records: false });
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  assert.equal(await restoreFileRecords(new Uint8Array([1, 2, 3]), store), false);
  assert.equal(store.recordsChecked(), false);
  await store.destroy();
});

test('reading the file again replaces the unreadable-records flag, so it does not stay for good', async () => {
  const original = await takeoffFile(124_499, 0);
  const doc = await PDFDocument.load(original);
  doc.catalog.set(PDFName.of('NBAssemblies'), PDFHexString.fromText('{ not json'));
  const broken = await doc.save();
  const { store } = await open(broken);
  assert.deepEqual(store.unreadRecords(), ['assemblies']);

  // The same document reopened from a file that reads fine (a new revision, say).
  const fresh = (await readPdfExtras(original))!;
  store.importAnnotations([], [], {}, { unreadRecords: fresh.unreadRecords ?? [], assemblies: fresh.assemblies });
  assert.deepEqual(store.unreadRecords(), []);
  assert.equal(store.assemblies().length, 203);
  const saved = await save(original, store);
  assert.equal((await readPdfExtras(saved))!.assemblies?.length, 203, 'assemblies are written again');
  await store.destroy();
});

test('an empty record is no record, and one annotation that cannot be read does not stop the file loading', async () => {
  const original = await takeoffFile(120_720, 0);
  const doc = await PDFDocument.load(original);
  doc.catalog.set(PDFName.of('NBAssemblies'), PDFHexString.fromText(''));
  const ctx = doc.context;
  // A value nested so deep that reading it overflows the stack, on one annotation next to a readable one.
  let deep = ctx.obj([1]);
  for (let i = 0; i < 3000; i++) deep = ctx.obj([deep]);
  const bad = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 10, 10], Contents: PDFHexString.fromText('bad'), Deep: deep }));
  const good = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [20, 20, 30, 30], Contents: PDFHexString.fromText('good'), X: PDFNumber.of(1) }));
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([bad, good]));
  const bytes = await doc.save();

  const extras = (await readPdfExtras(bytes))!;
  assert.ok(extras, 'the file is read');
  assert.equal(extras.unreadRecords, undefined, 'an empty /NBAssemblies is not unreadable');
  // How deep a value can be before it overflows the stack depends on the engine, so what becomes of the deep
  // annotation itself is not asserted: that the file is read at all, scale included, is.
  assert.equal(extras.pages[0]!.annots.length, 2);
  assert.equal(extras.pages[0]!.viewports.length, 1, 'and so is the page scale');
  assert.equal(extras.aiReview?.takeoff.length ?? 0, 0);
  // Saving leaves both annotations in the file, the one that could not be read included.
  const saved = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [], {});
  const annots = (await PDFDocument.load(saved)).getPage(0).node.Annots()!.asArray();
  assert.equal(annots.length, 2);
});

test('the re-read restores page scales per page when another page was re-set since import', async () => {
  const scale100 = SCALE_PRESETS.find((q) => q.label === '1:100')!.scale;
  const original = await exportWithAnnotations(await blank(2), [], {
    scaleFor: () => scale,
    pageScales: { 0: scale, 1: scale },
  });
  // Imported without scales (0.2.0 state), then the user re-set page 1 to 1:100.
  const { store } = await open(original, { records: false });
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  store.setScale([1], scale100);

  assert.equal(await restoreFileRecords(original, store), true);
  assert.equal(store.allScales()[0]?.label, '1:50', 'untouched page 0 gets the file scale back');
  assert.equal(store.allScales()[1]?.label, '1:100', 'page 1 keeps the scale set since import');

  const saved = await save(original, store);
  const savedExtras = (await readPdfExtras(saved))!;
  assert.equal(savedExtras.pages[0]!.viewports.length, 1, 'page 0 still has its /VP in the saved file');
  assert.equal(savedExtras.pages[1]!.viewports.length, 1, 'page 1 still has its /VP in the saved file');
  const again = await open(saved);
  assert.equal(again.store.allScales()[0]?.label, '1:50', 'saved file keeps page 0 at 1:50');
  assert.equal(again.store.allScales()[1]?.label, '1:100', 'saved file keeps page 1 at 1:100');
  await store.destroy();
  await again.store.destroy();
});

test('the re-read restores viewports per page without touching a page that already has one', async () => {
  const scale20 = SCALE_PRESETS.find((q) => q.label === '1:20')!.scale;
  const scale100 = SCALE_PRESETS.find((q) => q.label === '1:100')!.scale;
  const detail = (id: string, pageIndex: number, x: number, s: Scale): Viewport => ({ id, pageIndex, name: id, rect: { x, y: 50, w: 100, h: 100 }, scale: s });
  const original = await exportWithAnnotations(await blank(2), [], {
    scaleFor: () => scale,
    pageScales: { 0: scale, 1: scale },
    viewports: [detail('vp-p0-a', 0, 50, scale20), detail('vp-p0-b', 0, 250, scale20), detail('vp-p1-file', 1, 50, scale20)],
  });
  // Imported without viewports (0.2.0 state), then the user added a viewport on page 1.
  const { store } = await open(original, { records: false });
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  store.setViewport(detail('vp-p1-user', 1, 300, scale100));

  assert.equal(await restoreFileRecords(original, store), true);
  const p0Names = store.allViewports().filter((v) => v.pageIndex === 0).map((v) => v.name).sort();
  const p1Names = store.allViewports().filter((v) => v.pageIndex === 1).map((v) => v.name);
  assert.deepEqual(p0Names, ['vp-p0-a', 'vp-p0-b'], 'untouched page 0 gets all of its file viewports back');
  assert.deepEqual(p1Names, ['vp-p1-user'], 'page 1 keeps only the viewport added since import');

  const saved = await save(original, store);
  const again = await open(saved);
  assert.deepEqual(again.store.allViewports().filter((v) => v.pageIndex === 0).map((v) => v.name).sort(), ['vp-p0-a', 'vp-p0-b']);
  assert.deepEqual(again.store.allViewports().filter((v) => v.pageIndex === 1).map((v) => v.name), ['vp-p1-user']);
  await store.destroy();
  await again.store.destroy();
});

test('the re-read does not restore assemblies when the user deleted every one of them', async () => {
  const original = await takeoffFile(120_720, 0);
  const { store } = await open(original);
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  assert.equal(store.assemblies().length, 203);

  store.setAssemblies([]);
  assert.equal(await restoreFileRecords(original, store), true);
  assert.equal(store.recordsChecked(), true);
  assert.equal(store.assemblies().length, 0, 'clearing all assemblies stays cleared');
  await store.destroy();
});

test('a locked store reports not-checked from restoreFileRecords', async () => {
  const original = await takeoffFile(120_720, 0);
  const { store } = await open(original, { records: false });
  (store as unknown as { meta: Map<string, unknown> }).meta.delete('recordsChecked');
  store.setReadOnly(true);

  assert.equal(await restoreFileRecords(original, store), false, 'locked store cannot apply restored records');
  assert.equal(store.recordsChecked(), false);
  assert.equal(store.assemblies().length, 0);

  store.setReadOnly(false);
  assert.equal(await restoreFileRecords(original, store), true);
  assert.equal(store.recordsChecked(), true);
  assert.equal(store.assemblies().length, 203);
  await store.destroy();
});
