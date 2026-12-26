// What the cursor layer asks of the page: what it measures, draws and sends. Everything here is
// fictional.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { PointerMove, PointerPlace, PresenceUser } from '@nb/sync';
import type { TileViewer } from '../viewer/TileViewer.ts';
import { attachLiveCursors } from './cursorLayer.ts';
import { CURSOR_IDLE_MS, CURSOR_SEND_INTERVAL_MS } from './cursors.ts';
import type { ReviewDocument } from './ReviewDocument.ts';
import { settings } from '../settings/settings.ts';

const person = (connectionId: string, userId: string): PresenceUser => ({ connectionId, userId, name: `${userId} Example`, pageIndex: 0 });
const BEN = person('c-ben', 'ben');

/** A page just big enough for the layer, noting each measurement and each style written. */
function setUp(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let steady = 1000;
  t.mock.method(performance, 'now', () => steady);
  settings.set({ showMyCursor: true, showOtherCursors: true });

  const log: ('read' | 'write')[] = [];
  const frames = new Map<number, () => void>();
  let frameId = 0;
  const element = (): Record<string, unknown> => {
    const children: unknown[] = [];
    const style = new Proxy({ setProperty: () => undefined } as Record<string, unknown>, {
      set: (target, key, value) => {
        log.push('write');
        target[key as string] = value;
        return true;
      },
    });
    const el: Record<string, unknown> = {
      style,
      children,
      textContent: '',
      setAttribute: () => undefined,
      append: (...more: unknown[]) => void children.push(...more),
      remove: () => void (el.removed = true),
      get lastElementChild() {
        return children.at(-1);
      },
    };
    return el;
  };
  const added: Record<string, unknown>[] = [];
  const listeners = new Map<string, (e: unknown) => void>();
  const document = {
    visibilityState: 'visible',
    createElement: () => {
      const el = element();
      added.push(el);
      return el;
    },
    createElementNS: element,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    defaultView: {
      requestAnimationFrame: (run: () => void) => {
        frames.set(++frameId, run);
        return frameId;
      },
      cancelAnimationFrame: (id: number) => void frames.delete(id),
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false }),
    },
  };
  const canvas = {
    ownerDocument: document,
    after: () => undefined,
    getBoundingClientRect: () => {
      log.push('read');
      return { left: 0, top: 0, right: 800, bottom: 600 };
    },
    offsetLeft: 0,
    offsetTop: 0,
    clientWidth: 800,
    clientHeight: 600,
    addEventListener: (type: string, listener: (e: unknown) => void) => void listeners.set(type, listener),
    removeEventListener: () => undefined,
  };

  let follow = () => {};
  const viewer = {
    isPlaced: (page: number) => page === 0,
    pageToClient: ([x, y]: [number, number]) => [x, y],
    clientToPage: (x: number, y: number) => [x, y],
    pageAtClient: () => 0,
    pageSize: () => ({ width: 800, height: 600 }),
    onViewFollow: (listener: () => void) => {
      follow = listener;
      return () => {};
    },
  };

  const sent: (PointerPlace | null)[] = [];
  let status = () => {};
  let pointers = (_: PointerMove[]) => {};
  const doc = {
    sync: { connection: 'connected' },
    pointersSupported: true,
    others: [] as PresenceUser[],
    info: { userId: 'ada', revisionId: 'rev-1' },
    sendPointer: (at: PointerPlace | null) => {
      sent.push(at);
      return true;
    },
    onPointers: (listener: (moves: PointerMove[]) => void) => {
      pointers = listener;
      return () => {};
    },
    subscribeStatus: (listener: () => void) => {
      status = listener;
      return () => {};
    },
  };

  const stop = attachLiveCursors(viewer as unknown as TileViewer, canvas as unknown as HTMLCanvasElement, doc as unknown as ReviewDocument);
  t.after(stop);
  /** Runs the frames asked for, and says how many there were. */
  const runFrames = () => {
    const due = [...frames.values()];
    frames.clear();
    for (const run of due) run();
    return due.length;
  };
  runFrames();
  log.length = 0;
  return {
    doc,
    log,
    sent,
    runFrames,
    drawn: () => added.filter((el) => el.className === 'live-cursor' && !el.removed).length,
    move: (x: number) => listeners.get('pointermove')!({ clientX: x, clientY: 10, pointerType: 'mouse' }),
    here: (...users: PresenceUser[]) => {
      doc.others = users;
      status();
    },
    hear: (pageIndex: number, x: number) => pointers([{ connectionId: 'c-ben', at: { pageIndex, x, y: 10, revisionId: 'rev-1' } }]),
    follow: () => follow(),
    tick: (ms: number) => {
      steady += ms;
      t.mock.timers.tick(ms);
    },
  };
}

test('measures and sends nothing while nobody else is there, sharing is off or the server has no pointers', (t) => {
  const page = setUp(t);
  page.move(1);
  page.follow();
  assert.deepEqual([page.log, page.sent], [[], []]);

  page.doc.pointersSupported = false;
  page.here(BEN);
  page.move(2);
  assert.deepEqual([page.log, page.sent], [[], []]);
  page.doc.pointersSupported = true;

  settings.set({ showMyCursor: false });
  page.move(3);
  page.follow();
  assert.deepEqual([page.log, page.sent], [[], []]);
});

test('takes the arrow from the others’ screens as soon as sharing is turned off', (t) => {
  const page = setUp(t);
  page.here(BEN);
  page.move(5);
  assert.equal(page.sent.at(-1)!.x, 5);
  settings.set({ showMyCursor: false });
  assert.equal(page.sent.at(-1), null);
});

test('runs no animation and measures nothing for cursors that are off or on a page not shown', (t) => {
  const page = setUp(t);
  page.here(BEN);
  page.runFrames();
  page.log.length = 0;

  page.hear(1, 10);
  page.runFrames();
  page.hear(1, 300);
  page.runFrames();
  assert.equal(page.runFrames(), 0);
  assert.deepEqual([page.drawn(), page.log], [0, []]);

  page.hear(0, 10);
  page.runFrames();
  assert.equal(page.drawn(), 1);
  settings.set({ showOtherCursors: false });
  page.runFrames();
  assert.equal(page.drawn(), 0);
  page.log.length = 0;
  page.hear(0, 300);
  assert.equal(page.runFrames(), 0);
  assert.deepEqual(page.log, []);
});

test('reads everything before writing anything when the view moves', (t) => {
  const page = setUp(t);
  page.here(BEN);
  page.hear(0, 10);
  page.runFrames();
  page.move(5);
  page.log.length = 0;
  page.follow();
  assert.ok(page.log.includes('read') && page.log.includes('write'));
  assert.ok(page.log.lastIndexOf('read') < page.log.indexOf('write'), page.log.join());
});

test('says a resting pointer again to someone who joins, only if it moved lately', (t) => {
  const page = setUp(t);
  page.here(BEN);
  page.move(5);
  page.tick(CURSOR_SEND_INTERVAL_MS);
  assert.equal(page.sent.length, 1);

  page.here(BEN, person('c-cy', 'cy'));
  assert.deepEqual(page.sent.map((at) => at!.x), [5, 5]);
  // The same people again is nobody joining.
  page.tick(CURSOR_SEND_INTERVAL_MS);
  page.here(BEN, person('c-cy', 'cy'));
  assert.equal(page.sent.length, 2);

  page.tick(CURSOR_IDLE_MS);
  page.here(BEN, person('c-cy', 'cy'), person('c-dee', 'dee'));
  assert.equal(page.sent.length, 2);
});
