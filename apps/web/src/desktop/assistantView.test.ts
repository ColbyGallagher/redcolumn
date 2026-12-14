import assert from 'node:assert/strict';
import test from 'node:test';
import { MarkupStore, type Markup } from '@nb/markup';
import type { PageRegion } from '@nb/pdf-core';
import { assistantCall, type AssistantDocument } from './assistant.ts';
import { contains, framed, union, type AssistantView, type ViewState } from './assistantView.ts';

function rect(id: string, seq: number, pageIndex: number, x: number, y: number): Markup {
  return { id, seq, type: 'rect', pageIndex, points: [[x, y], [x + 100, y + 50]], style: { stroke: '#000', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'Ada', createdAt: 1, modifiedAt: 1, subject: 'Wall' };
}

async function setup() {
  const store = await MarkupStore.open(`view-${Math.random()}`, { persist: false });
  store.add(rect('w1', 1, 0, 100, 100));
  store.add(rect('w2', 2, 1, 300, 400));
  store.setDetectedSheets([[1, { number: 'A-201', title: 'Second floor', discipline: null, scaleText: null, revision: null, source: 'manual', confidence: 1 }]]);
  const doc: AssistantDocument = {
    id: 'd1',
    name: 'Plan.pdf',
    pageCount: 2,
    pageIndex: 0,
    active: true,
    store,
    pageSize: () => ({ width: 1000, height: 800 }),
    text: async () => [{ text: 'DOOR', x0: 120, y0: 110, x1: 150, y1: 120, fontSize: 8 } as never, { text: 'FAR', x0: 900, y0: 700, x1: 950, y1: 710, fontSize: 8 } as never],
    render: async (_p, region, scale) => ({ png: 'UE5H', width: Math.round(region.w * scale), height: Math.round(region.h * scale), scale, region }),
  };
  const log: string[] = [];
  let state: ViewState = { documentId: 'd1', pageIndex: 0, region: { x: 0, y: 0, w: 500, h: 400 }, zoom: 2 };
  const view: AssistantView = {
    visible: () => state,
    goTo: (id, page, region) => {
      log.push(`goTo ${id} ${page + 1} ${region ? [region.x, region.y, region.w, region.h].map(Math.round).join(',') : 'page'}`);
      state = { ...state, pageIndex: page, region };
      return true;
    },
    highlight: (id, page, regions: readonly PageRegion[], options) => log.push(`highlight ${id} ${page + 1} x${regions.length} ${options.label ?? ''} ${options.seconds}s`),
  };
  return { doc, view, log };
}

test('region helpers', () => {
  assert.deepEqual(union([{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 5, w: 10, h: 20 }]), { x: 0, y: 0, w: 30, h: 25 });
  assert.equal(contains(null, { x: 1, y: 1, w: 1, h: 1 }), true);
  assert.equal(contains({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 6, h: 1 }), false);
  // A 100x50 box on a 1000-point page: 1.6 times as big (160x80, over the 60-point least), same centre (150, 125).
  assert.deepEqual(framed({ x: 100, y: 100, w: 100, h: 50 }, { width: 1000, height: 800 }), { x: 70, y: 85, w: 160, h: 80 });
  // A 10x10 count marker gets the least: 60 points.
  assert.deepEqual(framed({ x: 100, y: 100, w: 10, h: 10 }, { width: 1000, height: 800 }), { x: 75, y: 75, w: 60, h: 60 });
});

test('screenshot_view: a picture of what is on screen, the markups and words in view', async () => {
  const { doc, view } = await setup();
  const out = (await assistantCall([doc], 'screenshot_view', {}, { view })) as Record<string, unknown>;
  assert.equal(out.page, 1);
  assert.equal(out.zoomPercent, 200);
  assert.deepEqual(out.region, { x: 0, y: 0, w: 500, h: 400 });
  assert.deepEqual(out.markupsInView, [{ id: 'w1', number: 1, type: 'rect', subject: 'Wall' }]);
  assert.equal(out.textInView, 'DOOR');
  // Fit in 1400 pixels: 1400 / 500 = 2.8 pixels per point.
  assert.deepEqual(out.image, { mimeType: 'image/png', data: 'UE5H' });
});

test('go_to: a sheet, a markup by number, a region', async () => {
  const { doc, view, log } = await setup();
  assert.deepEqual(await assistantCall([doc], 'go_to', { sheet: 'a201' }, { view }), { document: 'Plan.pdf', page: 2 });
  await assistantCall([doc], 'go_to', { markup: '2' }, { view });
  await assistantCall([doc], 'go_to', { page: 1, region: { x: 10, y: 20, w: 30, h: 40 } }, { view });
  // Markup 2 is 100x50 at (300, 400): framed to 160x80 around its centre (350, 425).
  assert.deepEqual(log, ['goTo d1 2 page', 'goTo d1 2 270,385,160,80', 'goTo d1 1 10,20,30,40']);
  await assert.rejects(assistantCall([doc], 'go_to', { sheet: 'Z-9' }, { view }), /No sheet Z-9/);
});

test('highlight: scrolls only when what it points at is out of view', async () => {
  const { doc, view, log } = await setup();
  // Markup 1 is in the visible region: no scrolling.
  await assistantCall([doc], 'highlight', { markups: ['w1'], label: 'Here' }, { view });
  assert.deepEqual(log, ['highlight d1 1 x1 Here 5s']);
  // Markup 2 is on page 2: the view goes there first.
  log.length = 0;
  await assistantCall([doc], 'highlight', { markups: [2], seconds: 3 }, { view });
  assert.equal(log.length, 2);
  assert.match(log[0]!, /^goTo d1 2 /);
  assert.equal(log[1], 'highlight d1 2 x1  3s');
  await assert.rejects(assistantCall([doc], 'highlight', {}, { view }), /Say what to highlight/);
});
