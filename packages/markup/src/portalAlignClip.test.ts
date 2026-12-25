import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { MarkupStore } from './store.ts';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { exportWithAnnotations } from './export.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { alignedByPoints, orphanedLinks, outlineOn, peerChangesFor, planPeerChanges, planPortalSync, realignedPortals, relinkPlan, remapPortals, sanitizePortals, withPageAligned, type Portal, type PortalPeerChange } from './portals.ts';
import { polygonArea } from './portalGeometry.ts';
import { planPageOps } from './pages.ts';

// Portals whose pages are plotted differently (alignment), markups cut at the portal's edge,
// pages replaced by a revision (Slip Sheet), and portals linking pages of two documents.

const SQUARE: Point[] = [[100, 100], [300, 100], [300, 300], [100, 300]];
const PORTAL: Portal = { id: 'p1', name: 'Typical floor', points: SQUARE, pages: [0, 1, 2], sourcePage: 0 };
/** Page 2 (index 1) plotted 30 pt right and 20 pt down. */
const SHIFTED: Portal = { ...PORTAL, align: { '1': [1, 0, 0, 1, 30, 20] } };

const near = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const pathLength = (pts: readonly Point[]) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i]![0], p[1] - pts[i]![1]), 0);
const netArea = (m: Markup) => Math.abs(polygonArea(m.points)) - (m.holes ?? []).reduce((s, h) => s + Math.abs(polygonArea(h)), 0);

function mk(id: string, type: Markup['type'], page: number, points: Point[], extra: Partial<Markup> = {}): Markup {
  const style = (DEFAULT_STYLES as Record<string, Markup['style']>)[type] ?? DEFAULT_STYLES.rect;
  return { id, type, pageIndex: page, points, style: { ...style }, status: 'none', author: '', createdAt: 1, modifiedAt: 1, ...extra };
}
const rect = (id: string, page: number, x: number, y: number, w = 20, h = 20) => mk(id, 'rect', page, [[x, y], [x + w, y + h]]);
const square = (x0: number, y0: number, x1: number, y1: number): Point[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

let n = 0;
const ids = () => `n${++n}`;

async function storeWith(portal: Portal, name = 'portal-align') {
  const store = await MarkupStore.open(name, { persist: false });
  store.setPortal(portal);
  store.checkpoint();
  return store;
}
const onPage = (store: MarkupStore, page: number) => store.all().filter((m) => m.pageIndex === page);

// ---- Aligning offset sheets -----------------------------------------------------------------

test('aligned: a markup drawn on the portal page lands where the drawing sits on an offset page', () => {
  const m = rect('a', 0, 150, 150);
  const plan = planPortalSync({ changes: [{ now: m }], markups: [m], portals: [SHIFTED], newId: ids });
  const on = (p: number) => plan.set.find((x) => x.pageIndex === p)!;
  assert.deepEqual(on(1).points, [[180, 170], [200, 190]]);
  assert.deepEqual(on(2).points, [[150, 150], [170, 170]]);
  // Drawn on the offset page, it is judged against the outline as it sits there (130..330, 120..320):
  // at x 305 it is inside there, and lands 30 left and 20 up on the others.
  const b = rect('b', 1, 305, 150);
  const back = planPortalSync({ changes: [{ now: b }], markups: [b], portals: [SHIFTED], newId: ids });
  assert.deepEqual(back.set.find((x) => x.pageIndex === 0)!.points, [[275, 130], [295, 150]]);
});

test('aligned: a sheet plotted at half size gets a copy half as long, measuring the same with its own scale halved', () => {
  const half: Portal = { ...PORTAL, align: { '2': [0.5, 0, 0, 0.5, 0, 0] } };
  // 100 pt at 0.01 m/pt = 1 m. At half size: 50 pt, and 0.02 m/pt keeps it 1 m.
  const m = mk('a', 'length', 0, [[150, 200], [250, 200]], { measureScale: { metersPerPoint: 0.01, unit: 'm' } as Markup['measureScale'] });
  // The half-size page's outline is 50..150: 75..125 is inside it.
  const plan = planPortalSync({ changes: [{ now: m }], markups: [m], portals: [half], newId: ids });
  const copy = plan.set.find((x) => x.pageIndex === 2)!;
  assert.deepEqual(copy.points, [[75, 100], [125, 100]]);
  near(pathLength(copy.points) * copy.measureScale!.metersPerPoint, 1);
});

test('aligned store: moving the offset copy moves the others by the same amount, each where its drawing sits', async () => {
  const store = await storeWith(SHIFTED);
  store.add(rect('a', 0, 150, 150));
  const copy = onPage(store, 1)[0]!;
  store.checkpoint();
  store.update(copy.id, { points: [[190, 175], [210, 195]] });
  assert.deepEqual(store.get('a')!.points, [[160, 155], [180, 175]]);
  assert.deepEqual(onPage(store, 2)[0]!.points, [[160, 155], [180, 175]]);
  await store.destroy();
});

test('aligning a page anew moves the copies already there (one undo step)', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  store.add(rect('other', 1, 10, 10));
  store.checkpoint();
  assert.deepEqual(onPage(store, 1).find((m) => m.portalLink)!.points, [[150, 150], [170, 170]]);
  const r = store.setPortal(SHIFTED);
  assert.equal(r.moved, 1);
  assert.deepEqual(onPage(store, 1).find((m) => m.portalLink)!.points, [[180, 170], [200, 190]]);
  // A markup that is not mirrored stays where it is; the portal page's own markup too.
  assert.deepEqual(store.get('other')!.points, [[10, 10], [30, 30]]);
  assert.deepEqual(store.get('a')!.points, [[150, 150], [170, 170]]);
  store.undo();
  assert.deepEqual(onPage(store, 1).find((m) => m.portalLink)!.points, [[150, 150], [170, 170]]);
  assert.equal(store.portals()[0]!.align, undefined);
  await store.destroy();
});

// ---- Clipping at the portal's edge ----------------------------------------------------------

test('clipped: a length crossing the edge is copied cut at the edge, 150 of its 200 pt; the drawn one is whole', async () => {
  const store = await storeWith(PORTAL);
  store.add(mk('a', 'length', 0, [[50, 200], [250, 200]]));
  assert.deepEqual(store.get('a')!.points, [[50, 200], [250, 200]]);
  assert.equal(store.get('a')!.portalLink!.clipped, undefined);
  for (const page of [1, 2]) {
    const [copy, ...more] = onPage(store, page);
    assert.equal(more.length, 0);
    assert.equal(copy!.portalLink!.clipped, true);
    assert.deepEqual(copy!.points, [[100, 200], [250, 200]]);
    near(pathLength(copy!.points), 150);
  }
  await store.destroy();
});

test('clipped: an area over the corner is copied as the 50 × 50 = 2500 inside; moving it follows, cut again', async () => {
  const store = await storeWith(PORTAL);
  store.add(mk('a', 'area', 0, square(50, 50, 150, 150)));
  for (const page of [1, 2]) near(netArea(onPage(store, page)[0]!), 2500);
  store.checkpoint();
  // 50 pt right: 100..200 across, 100..150 down inside: 100 × 50 = 5000.
  store.update('a', { points: square(100, 50, 200, 150) });
  for (const page of [1, 2]) {
    assert.equal(onPage(store, page).length, 1);
    near(netArea(onPage(store, page)[0]!), 5000, 1e-3);
  }
  // Moved wholly inside: the copies are whole again (150..250 squared, 10000).
  store.update('a', { points: square(150, 150, 250, 250) });
  for (const page of [1, 2]) {
    const copy = onPage(store, page)[0]!;
    assert.equal(copy.portalLink!.clipped, undefined);
    assert.deepEqual(copy.points, square(150, 150, 250, 250));
  }
  await store.destroy();
});

test('clipped: an area with a cutout over the edge measures 150 × 150 less the 20 × 40 cutout inside', async () => {
  const store = await storeWith(PORTAL);
  store.add(mk('a', 'area', 0, square(50, 50, 250, 250), { holes: [square(80, 180, 120, 220)] }));
  near(netArea(onPage(store, 1)[0]!), 150 * 150 - 20 * 40, 1e-3);
  await store.destroy();
});

test('clipped: a U-shaped area whose base is outside gives two copies per page; moved inside, one each again', async () => {
  const store = await storeWith(PORTAL);
  const u: Point[] = [[150, 200], [170, 200], [170, 320], [230, 320], [230, 200], [250, 200], [250, 340], [150, 340]];
  store.add(mk('a', 'area', 0, u));
  for (const page of [1, 2]) {
    const copies = onPage(store, page);
    assert.equal(copies.length, 2);
    for (const c of copies) near(netArea(c), 20 * 100);
  }
  store.checkpoint();
  store.update('a', { points: u.map(([x, y]) => [x, y - 100] as Point) });
  for (const page of [1, 2]) assert.equal(onPage(store, page).length, 1);
  assert.equal(store.all().length, 3);
  await store.destroy();
});

test('clipped: a cut copy reshaped by hand leaves the link; a comment on one reaches all', async () => {
  const store = await storeWith(PORTAL);
  store.add(mk('a', 'polylength', 0, [[50, 200], [250, 200]]));
  const [c1] = onPage(store, 1);
  const [c2] = onPage(store, 2);
  store.checkpoint();
  store.update(c1!.id, { comment: 'Typical run' });
  assert.equal(store.get('a')!.comment, 'Typical run');
  assert.equal(store.get(c2!.id)!.comment, 'Typical run');
  store.checkpoint();
  store.update(c2!.id, { points: [[100, 210], [200, 210]] });
  assert.equal(store.get(c2!.id)!.portalLink, undefined);
  // The drawn one is unchanged, and still mirrored to page 2.
  assert.deepEqual(store.get('a')!.points, [[50, 200], [250, 200]]);
  assert.deepEqual(store.get(c1!.id)!.points, [[100, 200], [250, 200]]);
  await store.destroy();
});

test('clipped on an aligned page: cut at the edge where the outline sits there', () => {
  const m = mk('a', 'length', 0, [[50, 200], [250, 200]]);
  const plan = planPortalSync({ changes: [{ now: m }], markups: [m], portals: [SHIFTED], newId: ids });
  const copy = plan.set.find((x) => x.pageIndex === 1)!;
  // Cut to (100,200)–(250,200) in the portal's coordinates, then 30 right and 20 down.
  assert.deepEqual(copy.points, [[130, 220], [280, 220]]);
  assert.equal(copy.portalLink!.clipped, true);
});

test('clipped: a count keeps the items inside on the copies; a box over the edge still stays on its own page', async () => {
  const store = await storeWith(PORTAL);
  store.add(mk('c', 'count', 0, [[150, 150], [50, 50], [200, 200]]));
  assert.deepEqual(onPage(store, 1)[0]!.points, [[150, 150], [200, 200]]);
  store.add(rect('r', 0, 290, 150));
  assert.equal(store.get('r')!.portalLink, undefined);
  assert.equal(store.all().length, 4);
  await store.destroy();
});

test('relinking a page copies an item crossing the edge onto it cut', () => {
  const was: Portal = { ...PORTAL, pages: [0, 1] };
  const src = { ...mk('a', 'length', 0, [[50, 200], [250, 200]]), portalLink: { portalId: 'p1', linkId: 'L' } };
  const cut = { ...mk('b', 'length', 1, [[100, 200], [250, 200]]), portalLink: { portalId: 'p1', linkId: 'L', clipped: true } };
  const plan = relinkPlan(was, PORTAL, [src, cut], ids);
  assert.equal(plan.copied, 1);
  assert.deepEqual(plan.set[0]!.points, [[100, 200], [250, 200]]);
  assert.deepEqual(plan.set[0]!.portalLink, { portalId: 'p1', linkId: 'L', clipped: true });
});

// ---- Slip-sheeted revisions -----------------------------------------------------------------

test('slip sheet with markups lined up: the portal follows the replaced page, and new copies land on the moved drawing', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  store.transformPages(new Map([[1, { scale: 1, dx: 24, dy: 16 }]]));
  assert.deepEqual(store.portals()[0]!.pages, [0, 1, 2]);
  assert.deepEqual(store.portals()[0]!.align, { '1': [1, 0, 0, 1, 24, 16] });
  assert.deepEqual(onPage(store, 1)[0]!.points, [[174, 166], [194, 186]]);
  store.add(rect('b', 0, 200, 200));
  assert.deepEqual(onPage(store, 1).find((m) => m.portalLink!.linkId === store.get('b')!.portalLink!.linkId)!.points, [[224, 216], [244, 236]]);
  await store.destroy();
});

test('slip sheet without lining markups up: only the portal\'s copies follow the drawing; other markups stay', async () => {
  const store = await storeWith(SHIFTED);
  store.add(rect('a', 0, 150, 150));
  store.add(rect('own', 1, 10, 10));
  // The new revision of page 2 is plotted 10 pt further left: its alignment becomes +20, +20.
  store.realignPortalPages(new Map([[1, { scale: 1, dx: -10, dy: 0 }]]));
  assert.deepEqual(store.portals()[0]!.align, { '1': [1, 0, 0, 1, 20, 20] });
  assert.deepEqual(onPage(store, 1).find((m) => m.portalLink)!.points, [[170, 170], [190, 190]]);
  assert.deepEqual(store.get('own')!.points, [[10, 10], [30, 30]]);
  // Still mirrored, from either side.
  store.checkpoint();
  store.update('a', { comment: 'after the revision' });
  assert.equal(onPage(store, 1).find((m) => m.portalLink)!.comment, 'after the revision');
  await store.destroy();
});

test('page operations carry each page\'s alignment with it', () => {
  // Pages 0 and 1 swap.
  const [p] = remapPortals([SHIFTED], (i) => (i === 0 ? 1 : i === 1 ? 0 : i));
  assert.deepEqual(p!.align, { '0': [1, 0, 0, 1, 30, 20] });
  assert.equal(p!.sourcePage, 1);
});

// ---- Portals across documents ---------------------------------------------------------------

/** Level 2 (one page) and Level 3 (two pages, the second plotted 30 right and 20 down), linked both ways. */
async function twoDocuments() {
  const a = await MarkupStore.open('portal-level-2', { persist: false });
  const b = await MarkupStore.open('portal-level-3', { persist: false });
  a.setPortal({ ...PORTAL, pages: [0], doc: 'L2', peers: [{ doc: 'L3', name: 'Level 3.pdf' }] });
  b.setPortal({ ...PORTAL, pages: [0, 1], doc: 'L3', peers: [{ doc: 'L2', name: 'Level 2.pdf' }], align: { '1': [1, 0, 0, 1, 30, 20] } });
  const sent: PortalPeerChange[][] = [];
  a.onPortalPeerChanges((c) => {
    sent.push(c);
    b.applyPortalPeerChanges(c);
  });
  b.onPortalPeerChanges((c) => a.applyPortalPeerChanges(c));
  a.checkpoint();
  b.checkpoint();
  return { a, b, sent };
}

test('across documents: a markup drawn in one document is mirrored onto the other\'s linked pages, aligned', async () => {
  const { a, b } = await twoDocuments();
  a.add(rect('a', 0, 150, 150));
  assert.equal(a.all().length, 1);
  assert.deepEqual(onPage(b, 0)[0]!.points, [[150, 150], [170, 170]]);
  assert.deepEqual(onPage(b, 1)[0]!.points, [[180, 170], [200, 190]]);
  const link = a.get('a')!.portalLink!.linkId;
  assert.ok(b.all().every((m) => m.portalLink?.linkId === link));
  // An edit in the other document comes back, and spreads there too.
  b.checkpoint();
  b.update(onPage(b, 1)[0]!.id, { points: [[190, 170], [210, 190]], comment: 'moved' });
  assert.deepEqual(a.get('a')!.points, [[160, 150], [180, 170]]);
  assert.equal(a.get('a')!.comment, 'moved');
  assert.deepEqual(onPage(b, 0)[0]!.points, [[160, 150], [180, 170]]);
  await a.destroy();
  await b.destroy();
});

test('across documents: deleting, and undoing the delete, reach the other document; Break Link does not', async () => {
  const { a, b } = await twoDocuments();
  a.add(rect('a', 0, 150, 150));
  a.checkpoint();
  a.remove(['a']);
  assert.equal(b.all().length, 0);
  a.undo();
  assert.equal(a.all().length, 1);
  assert.equal(b.all().length, 2);
  a.checkpoint();
  a.breakPortalLinks(['a']);
  assert.equal(b.all().length, 2);
  // The other document's undo is its own: only setting up its portal, nothing of A's edits.
  assert.equal(b.undoHistory().length, 1);
  await a.destroy();
  await b.destroy();
});

test('across documents: an area crossing the edge arrives cut, measuring the 2500 inside', async () => {
  const { a, b, sent } = await twoDocuments();
  a.add(mk('a', 'area', 0, square(50, 50, 150, 150)));
  assert.equal(sent.at(-1)![0]!.whole, true);
  for (const page of [0, 1]) {
    const copy = onPage(b, page)[0]!;
    assert.equal(copy.portalLink!.clipped, true);
    near(netArea(copy), 2500);
  }
  await a.destroy();
  await b.destroy();
});

test('portals read from a file keep alignment and the other documents; anything malformed is dropped', () => {
  const raw = [
    { ...PORTAL, id: 'ok', pages: [0], doc: 'L2', peers: [{ doc: 'L3', name: 'Level 3.pdf' }, { doc: 'L2' }, { nope: 1 }], align: { '0': [1, 0, 0, 1, 5, 5], '7': [1, 0, 0, 1, 1, 1], x: [1, 0, 0, 1, 1, 1] } },
    // One page and no other document links nothing.
    { ...PORTAL, id: 'alone', pages: [0] },
    // A flat transform (no area) is no alignment.
    { ...PORTAL, id: 'flat', align: { '1': [0, 0, 0, 0, 1, 1] } },
  ];
  const out = sanitizePortals(raw, 3);
  assert.deepEqual(out.map((p) => p.id), ['ok', 'flat']);
  assert.deepEqual(out[0]!.peers, [{ doc: 'L3', name: 'Level 3.pdf' }]);
  assert.deepEqual(out[0]!.align, { '0': [1, 0, 0, 1, 5, 5] });
  assert.equal(out[1]!.align, undefined);
});

test('alignment and the other documents are saved with the portal, and a cut copy keeps its mark', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  doc.addPage([400, 400]);
  const bytes = (await doc.save()).slice().buffer as ArrayBuffer;
  // Outlined in Level 3: its coordinates are that document's.
  const portal: Portal = { ...PORTAL, pages: [0, 1], align: { '1': [1, 0, 0, 1, 30, 20] }, doc: 'L2', peers: [{ doc: 'L3', name: 'Level 3.pdf' }], home: 'L3' };
  const cut = { ...mk('c', 'length', 1, [[130, 220], [280, 220]]), portalLink: { portalId: 'p1', linkId: 'L', clipped: true } };
  const saved = await exportWithAnnotations(bytes, [cut], { portals: [portal] });
  const extras = (await readPdfExtras(saved))!;
  assert.deepEqual(extras.portals, [portal]);
  const data = JSON.parse(String(extras.pages[1]!.annots.find((x) => typeof x?.NBData === 'string')!.NBData)) as Markup;
  assert.deepEqual(data.portalLink, { portalId: 'p1', linkId: 'L', clipped: true });
});

test('two picked points per page give the page\'s alignment, on top of the portal page\'s own', () => {
  // Grid corners at (100,100) and (300,100) on the portal page are at (130,120) and (330,120) on page 2.
  const p = alignedByPoints(PORTAL, 1, [[100, 100], [300, 100]], [[130, 120], [330, 120]])!;
  assert.deepEqual(p.align, { '1': [1, 0, 0, 1, 30, 20] });
  // Picking the same points again leaves page 2 registered as it is: no alignment kept.
  assert.equal(alignedByPoints(p, 1, [[100, 100], [300, 100]], [[100, 100], [300, 100]])!.align, undefined);
  // When the portal page itself sits 10 right (after a slip sheet), page 2's points are measured
  // against it: portal (x, y) → page (x + 10, y) → page 2 (x + 40, y + 20).
  const moved: Portal = { ...PORTAL, align: { '0': [1, 0, 0, 1, 10, 0] } };
  const q = alignedByPoints(moved, 1, [[110, 100], [310, 100]], [[140, 120], [340, 120]])!;
  assert.deepEqual(q.align!['1'], [1, 0, 0, 1, 40, 20]);
  assert.equal(alignedByPoints(PORTAL, 1, [[1, 1], [1, 1]], [[0, 0], [5, 5]]), null);
});

test('a stored alignment never holds -0 (it would not equal 0 once read back)', () => {
  // Points picked a hair off level give a turn that rounds to -0.
  const p = alignedByPoints(PORTAL, 1, [[100, 100], [300, 100]], [[130, 120], [330, 120 - 1e-12]])!;
  assert.ok(p.align!['1']!.every((v) => !Object.is(v, -0)));
});

// ---- Untrusted saved data -------------------------------------------------------------------

const one = (patch: Record<string, unknown>) => sanitizePortals([{ ...PORTAL, ...patch }]);

test('a portal with any bad corner is dropped whole, not reshaped', () => {
  for (const bad of [NaN, Infinity, -0, 1e8, '100', null]) assert.deepEqual(one({ points: [...SQUARE, [bad, 100]] }), [], String(bad));
});

test('bad page indices are dropped, and -0 is never kept as the portal page', () => {
  const [p] = one({ pages: [-0, -1, 1.5, '2', 1e300, 1, 2], sourcePage: -0 });
  assert.deepEqual(p!.pages, [1, 2]);
  assert.ok(Object.is(p!.sourcePage, 1));
});

test('a page whose alignment is unusable leaves the portal, so no copy lands where the drawing is not', () => {
  const bad: unknown[] = [
    [NaN, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, Infinity, 0],
    [1, -0, 0, 1, 0, 0],
    [0, 0, 0, 0, 1, 1], // collapses the page
    [1, 0, 0.5, 1, 0, 0], // sheared
    [1, 0, 0, -1, 0, 0], // mirrored
    [1e7, 0, 0, 1e7, 0, 0], // absurd scale
    [1, 0, 0, 1, 1e8, 0], // absurd offset
    [1, 0, 0, 1], // short
    'identity',
  ];
  for (const t of bad) assert.deepEqual(one({ align: { '1': t } })[0]!.pages, [0, 2], JSON.stringify(t));
  assert.deepEqual(one({ align: [1, 0, 0, 1, 0, 0] }), []);
});

test('ids must be short strings, and lists past their limits are refused', () => {
  for (const id of ['', 'x'.repeat(101), 7, undefined]) assert.deepEqual(one({ id }), [], String(id));
  assert.deepEqual(one({ points: Array.from({ length: 2001 }, (_, i) => [i, i * i]) }), []);
  assert.deepEqual(one({ pages: Array.from({ length: 5001 }, (_, i) => i) }), []);
  assert.equal(sanitizePortals(Array.from({ length: 201 }, (_, i) => ({ ...PORTAL, id: `p${i}` }))).length, 200);
});

test('portals saved in a PDF with infinite or -0 numbers are read back without them', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  doc.addPage([400, 400]);
  doc.addPage([400, 400]);
  // JSON.stringify cannot write these, a hand-made file can.
  const flat = JSON.stringify({ ...PORTAL, id: 'far' }).replace('[100,100]', '[1e999,100]');
  const skewed = JSON.stringify({ ...PORTAL, id: 'zero', align: { '1': [1, 0, 0, 1, 7, 0] } }).replace('[1,0,0,1,7,0]', '[1,-0,0,1,7,0]');
  doc.catalog.set(PDFName.of('NBPortals'), PDFHexString.fromText(`[${flat},${skewed}]`));
  const extras = (await readPdfExtras((await doc.save()).slice().buffer as ArrayBuffer))!;
  assert.deepEqual(extras.portals, [{ ...PORTAL, id: 'zero', pages: [0, 2] }]);
});

test('import checks the portal link that came with a markup', async () => {
  const store = await MarkupStore.open('portal-import-links', { persist: false });
  const link = (id: string, portalLink: unknown) => ({ ...rect(id, 0, 150, 150), portalLink: portalLink as Markup['portalLink'] });
  store.importAnnotations(
    [link('good', { portalId: 'p1', linkId: 'L', clipped: true }), link('stray', { portalId: 'p1', linkId: 'M', clipped: 'yes', extra: 1 }), link('number', { portalId: 'p1', linkId: 5 }), link('long', { portalId: 'p1', linkId: 'x'.repeat(101) }), link('text', 'p1')],
    [],
    {},
    { portals: [PORTAL] },
  );
  assert.deepEqual(store.get('good')!.portalLink, { portalId: 'p1', linkId: 'L', clipped: true });
  assert.deepEqual(store.get('stray')!.portalLink, { portalId: 'p1', linkId: 'M' });
  for (const id of ['number', 'long', 'text']) assert.equal(store.get(id)!.portalLink, undefined, id);
  await store.destroy();
});

test('an unusable alignment handed to the planner writes nothing on that page', () => {
  const flat: Portal = { ...PORTAL, align: { '1': [0, 0, 0, 0, 1, 1] } };
  const m = rect('a', 0, 150, 150);
  const plan = planPortalSync({ changes: [{ now: m }], markups: [m], portals: [flat], newId: ids });
  assert.deepEqual(plan.set.map((x) => x.pageIndex).sort(), [0, 2]);
  // Drawn on the flat page itself, it cannot be taken back into the portal's coordinates.
  const b = rect('b', 1, 150, 150);
  assert.deepEqual(planPortalSync({ changes: [{ now: b }], markups: [b], portals: [flat], newId: ids }).set, []);
});

test('an item that cannot be placed is not sent to other documents as a deletion', () => {
  const portal: Portal = { ...PORTAL, peers: [{ doc: 'L3', name: 'Level 3.pdf' }], doc: 'L2', align: { '1': [0, 0, 0, 0, 1, 1] } };
  const m = { ...rect('a', 1, 150, 150), portalLink: { portalId: 'p1', linkId: 'L' } };
  assert.deepEqual(peerChangesFor([{ was: m, now: m }], [m], [portal]), []);
});

test('a malformed change from another document is ignored', () => {
  const item = { ...rect('x', -1, 150, 150), points: [[NaN, 0], [1, 1]] as Point[] };
  const plan = planPeerChanges([{ portalId: 'p1', linkId: 'L', item, whole: true }, { portalId: 'p1', linkId: '', item: rect('y', -1, 150, 150), whole: true }], [], [PORTAL], ids);
  assert.deepEqual(plan, { set: [], remove: [] });
});

test('a slip sheet move or an alignment that cannot be applied changes nothing', async () => {
  const store = await storeWith(SHIFTED);
  store.add(rect('a', 0, 150, 150));
  const before = structuredClone([store.portals(), store.all()]);
  store.realignPortalPages(new Map([[1, { scale: 0, dx: 0, dy: 0 }]]));
  store.realignPortalPages(new Map([[1, { scale: 1, dx: NaN, dy: 0 }]]));
  store.setPortal({ ...PORTAL, points: [[NaN, 0], [1, 0], [1, 1]] });
  assert.deepEqual([store.portals(), store.all()], before);
  assert.equal(withPageAligned(PORTAL, 1, [1, 0, 0.5, 1, 0, 0]), null);
  await store.destroy();
});

test('aligned: bending a side of a mirrored area moves the curve to where each page\'s drawing sits', async () => {
  const store = await storeWith(SHIFTED);
  store.add(mk('a', 'area', 0, square(150, 150, 250, 250)));
  store.checkpoint();
  store.update('a', { curves: [[[170, 130], [230, 130]], null, null, null] });
  assert.deepEqual(onPage(store, 1)[0]!.curves![0], [[200, 150], [260, 150]]);
  assert.deepEqual(onPage(store, 2)[0]!.curves![0], [[170, 130], [230, 130]]);
  await store.destroy();
});

// ---- Moves and alignments that cannot be applied --------------------------------------------

const FLAT: Portal = { ...PORTAL, align: { '1': [0, 0, 0, 0, 1, 1] } };

test('a slip sheet move too large to store moves neither the copy nor the alignment', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  const before = structuredClone([store.portals(), store.all()]);
  store.realignPortalPages(new Map([[1, { scale: 1, dx: 2e7, dy: 0 }]]));
  assert.deepEqual([store.portals(), store.all()], before);
  await store.destroy();
});

test('a second slip sheet move that takes the alignment past the limit is ignored: the page stays linked', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  store.realignPortalPages(new Map([[1, { scale: 1, dx: 6e6, dy: 0 }]]));
  const before = structuredClone([store.portals(), store.all()]);
  store.realignPortalPages(new Map([[1, { scale: 1, dx: 6e6, dy: 0 }]]));
  assert.deepEqual([store.portals(), store.all()], before);
  assert.deepEqual(store.portals()[0]!.pages, [0, 1, 2]);
  await store.destroy();
});

test('a sheared move is not taken up as an alignment', () => {
  assert.equal(realignedPortals([PORTAL], new Map([[1, [1, 0, 0.5, 1, 0, 0]]]))[0]!.align, undefined);
});

test('narrowing a portal to one page removes it and unlinks its copies (one undo step)', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  store.checkpoint();
  assert.equal(store.setPortal({ ...PORTAL, pages: [0] }).unlinked, 2);
  assert.deepEqual(store.portals(), []);
  assert.equal(store.all().length, 3);
  assert.ok(store.all().every((m) => !m.portalLink));
  store.undo();
  assert.deepEqual(store.portals()[0]!.pages, [0, 1, 2]);
  assert.ok(store.all().every((m) => m.portalLink));
  await store.destroy();
});

test('a portal left with one page only because an alignment is unusable is not removed', async () => {
  const store = await storeWith(PORTAL);
  store.add(rect('a', 0, 150, 150));
  const before = structuredClone([store.portals(), store.all()]);
  store.setPortal({ ...PORTAL, pages: [0, 1], align: { '1': [0, 0, 0, 0, 1, 1] } });
  assert.deepEqual([store.portals(), store.all()], before);
  await store.destroy();
});

test('a new outline and alignment that hold one leg of a U delete the spare cut copy', async () => {
  const store = await storeWith(PORTAL);
  const u: Point[] = [[150, 200], [170, 200], [170, 320], [230, 320], [230, 200], [250, 200], [250, 340], [150, 340]];
  store.add(mk('a', 'area', 0, u));
  assert.equal(onPage(store, 1).length, 2);
  store.setPortal({ ...PORTAL, points: square(100, 100, 200, 300), align: { '1': [1, 0, 0, 1, 10, 0] } });
  assert.equal(onPage(store, 1).length, 1);
  await store.destroy();
});

test('the planners keep the copies on a page that cannot be placed', () => {
  const link = { portalId: 'p1', linkId: 'L' };
  const all = [0, 1, 2].map((page) => ({ ...rect(`m${page}`, page, 150, 150), portalLink: link }));
  const moved = { ...all[0]!, points: [[160, 160], [180, 180]] as Point[] };
  const sync = planPortalSync({ changes: [{ was: all[0]!, now: moved }], markups: [moved, all[1]!, all[2]!], portals: [FLAT], newId: ids });
  assert.deepEqual([sync.set.map((m) => m.id), sync.remove], [['m2'], []]);
  const relink = relinkPlan(PORTAL, FLAT, all, ids);
  assert.deepEqual([relink.set, relink.remove, relink.moved], [[], [], 0]);
  const peer = planPeerChanges([{ portalId: 'p1', linkId: 'L', item: rect('x', -1, 160, 160), whole: true }], all, [FLAT], ids);
  assert.deepEqual([peer.set.map((m) => m.id).sort(), peer.remove], [['m0', 'm2'], []]);
});

test('an unusable alignment gives no outline, and a reference that is no transform aligns nothing', () => {
  assert.deepEqual(outlineOn(FLAT, 1), []);
  assert.equal(withPageAligned(PORTAL, 1, [1, 0, 0, 1, 5, 5], [1, 0, 0, 1, 0, 0, 9]), null);
});

test('turned corners are never -0', () => {
  const [p] = remapPortals([PORTAL], (i) => i, { key: () => 'k', point: (_, [x, y]) => [x === 100 ? -0 : x, y] });
  assert.ok(Object.is(p!.points[0]![0], 0));
});

test('over-long document keys, peers past 50 and a home that is not a peer are left out', () => {
  const peers = (keys: string[]) => keys.map((doc) => ({ doc, name: doc }));
  const long = 'x'.repeat(101);
  assert.equal(one({ doc: long, peers: peers(['L3']) })[0]!.doc, undefined);
  assert.deepEqual(one({ doc: 'L2', peers: peers([long, 'L3']) })[0]!.peers, peers(['L3']));
  assert.equal(one({ doc: 'L2', peers: peers(Array.from({ length: 60 }, (_, i) => `d${i}`)) })[0]!.peers!.length, 50);
  for (const home of ['L9', 'L2', long, 7]) assert.equal(one({ doc: 'L2', peers: peers(['L3']), home })[0]!.home, undefined, String(home));
});

test('a change from another document with bad cutouts or curves is ignored', () => {
  const area = mk('x', 'area', -1, square(150, 150, 250, 250));
  const bad: Record<string, unknown>[] = [
    { holes: 5 },
    { holes: [[[NaN, 0], [1, 1], [2, 2]]] },
    { curves: 5 },
    { curves: [[[NaN, 0], [1, 1]]] },
    { curves: [[[1, 1]]] },
    { holeCurves: 5 },
    { holeCurves: [5] },
    { holeCurves: [[[[Infinity, 0], [1, 1]]]] },
  ];
  for (const patch of bad) {
    const plan = planPeerChanges([{ portalId: 'p1', linkId: 'L', item: { ...area, ...patch } as Markup, whole: true }], [], [PORTAL], ids);
    assert.deepEqual(plan, { set: [], remove: [] }, JSON.stringify(patch));
  }
});

test('a link with a bad id counts as orphaned', () => {
  const m = { ...rect('a', 0, 150, 150), portalLink: { portalId: 'p1', linkId: 5 } as unknown as Markup['portalLink'] };
  assert.deepEqual(orphanedLinks([m], [PORTAL]).map((x) => [x.id, x.portalLink]), [['a', undefined]]);
});

// ---- Rotating pages -------------------------------------------------------------------------

test('across documents: rotating the home document\'s page keeps the portal\'s coordinates, so both ways still sync', async () => {
  const a = await MarkupStore.open('portal-turn-home', { persist: false });
  const b = await MarkupStore.open('portal-turn-other', { persist: false });
  const outline = square(50, 100, 200, 300);
  a.setPortal({ ...PORTAL, points: outline, pages: [0], doc: 'L2', peers: [{ doc: 'L3', name: 'Level 3.pdf' }] });
  b.setPortal({ ...PORTAL, points: outline, pages: [0], doc: 'L3', peers: [{ doc: 'L2', name: 'Level 2.pdf' }], home: 'L2' });
  a.onPortalPeerChanges((c) => b.applyPortalPeerChanges(c));
  b.onPortalPeerChanges((c) => a.applyPortalPeerChanges(c));
  a.remapPages(planPageOps(1, [{ type: 'rotate', pages: [0], quarterTurns: 1 }]), [{ width: 400, height: 400 }]);
  assert.deepEqual(a.portals()[0]!.points, outline);
  // A quarter turn clockwise on a 400 pt page takes (x, y) to (400 − y, x).
  a.add(mk('a', 'line', 0, [[270, 60], [290, 80]]));
  assert.deepEqual(onPage(b, 0)[0]!.points, [[60, 130], [80, 110]]);
  b.add(mk('b', 'line', 0, [[100, 200], [150, 250]]));
  assert.deepEqual(a.all().find((m) => m.id !== 'a')!.points, [[200, 100], [150, 150]]);
  await a.destroy();
  await b.destroy();
});

test('rotating every page keeps pages whose size differs by rounding (841.92 and 842)', async () => {
  const store = await storeWith(PORTAL);
  const sizes = [841.92, 842, 842].map((width) => ({ width, height: 595 }));
  store.remapPages(planPageOps(3, [{ type: 'rotate', pages: [0, 1, 2], quarterTurns: 1 }]), sizes);
  assert.deepEqual(store.portals()[0]!.pages, [0, 1, 2]);
  await store.destroy();
});
