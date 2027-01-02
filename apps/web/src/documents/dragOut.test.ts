import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dragOut, dragOutName, pageRanges, type DragOutSource, type VirtualDragLifecycleEvent } from './dragOut.ts';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function source() {
  const log: string[] = [];
  let finish!: (data: Uint8Array) => void;
  const s: DragOutSource = {
    build: () => (log.push('build'), new Promise((resolve) => (finish = resolve))),
    prepare: async () => (log.push('prepare'), 'id1'),
    start: (id) => log.push(`start ${id}`),
  };
  const drag = dragOut(s, () => log.push('started'), (err) => log.push(`error ${String(err)}`));
  return { log, drag, finish: () => finish(new Uint8Array([1])) };
}

function virtualSource() {
  const log: string[] = [];
  let resolveBuild!: (data: Uint8Array) => void;
  let rejectBuild!: (err: unknown) => void;
  let emitEvent: ((ev: VirtualDragLifecycleEvent) => void) | null = null;
  const s: DragOutSource = {
    build: () =>
      (log.push('build'),
      new Promise((resolve, reject) => {
        resolveBuild = resolve;
        rejectBuild = reject;
      })),
    prepare: async () => (log.push('prepare'), 'fallback'),
    start: (id) => log.push(`start ${id}`),
    startVirtual: async () => (log.push('startVirtual'), 'vid1'),
    finishVirtual: async (id, data) => (log.push(`finishVirtual ${id} (${data.byteLength})`), true),
    failVirtual: async (id) => (log.push(`failVirtual ${id}`), true),
    onVirtualEvent: (_id, cb) => {
      emitEvent = cb;
      return () => {
        emitEvent = null;
      };
    },
  };
  const drag = dragOut(
    s,
    () => log.push('started'),
    (err) => log.push(`error ${err instanceof Error ? err.message : String(err)}`),
  );
  return {
    log,
    drag,
    resolveBuild: (data = new Uint8Array([1, 2, 3])) => resolveBuild(data),
    rejectBuild: (err = new Error('boom')) => rejectBuild(err),
    emit: (ev: VirtualDragLifecycleEvent) => emitEvent?.(ev),
  };
}

test('page ranges and the file name', () => {
  assert.equal(pageRanges([4, 2, 3]), '3-5');
  assert.equal(pageRanges([0, 2, 3, 6]), '1, 3-4, 7');
  assert.equal(dragOutName('plan.PDF', [2, 3, 4]), 'plan pages 3-5.pdf');
  assert.equal(dragOutName('plan.pdf', [1]), 'plan page 2.pdf');
});

test('a reorder inside the panel builds nothing', () => {
  const { log, drag } = source();
  drag.move('panel');
  drag.end();
  assert.deepEqual(log, []);
});

test('the drag starts once the pages are outside and the PDF is ready', async () => {
  const { log, drag, finish } = source();
  drag.move('window');
  drag.move('outside');
  assert.deepEqual(log, ['build']);
  finish();
  await settle();
  assert.deepEqual(log, ['build', 'prepare', 'start id1', 'started']);
  drag.move('outside');
  await settle();
  assert.equal(log.length, 4);
});

test('released, or back inside the window, before the PDF is ready: no drag starts', async () => {
  const released = source();
  released.drag.move('outside');
  released.drag.end();
  released.finish();
  await settle();
  assert.deepEqual(released.log, ['build']);

  const back = source();
  back.drag.move('outside');
  back.drag.move('window');
  back.finish();
  await settle();
  assert.deepEqual(back.log, ['build']);
  // Out again: the same PDF is used.
  back.drag.move('outside');
  await settle();
  assert.deepEqual(back.log, ['build', 'prepare', 'start id1', 'started']);
});

test('a PDF that cannot be built is reported once, and only when the pages leave the window', async () => {
  const log: string[] = [];
  const drag = dragOut(
    { build: () => Promise.reject(new Error('broken')), prepare: async () => 'x', start: () => log.push('start') },
    () => undefined,
    (err) => log.push((err as Error).message),
  );
  drag.move('window');
  await settle();
  assert.deepEqual(log, []);
  drag.move('outside');
  await settle();
  drag.move('outside');
  await settle();
  assert.deepEqual(log, ['broken']);
});

test('virtual drag starts immediately before extraction finishes and delivers bytes later', async () => {
  const { log, drag, resolveBuild } = virtualSource();
  drag.move('outside');
  await settle();
  // Started immediately without waiting for build(), and end() (from PagesPanel handoff) does not abort it.
  assert.deepEqual(log, ['build', 'startVirtual', 'started']);
  drag.end();
  resolveBuild(new Uint8Array([37, 80, 68, 70, 45]));
  await settle();
  assert.deepEqual(log, ['build', 'startVirtual', 'started', 'finishVirtual vid1 (5)']);
});

test('virtual drag fails the native session and reports the error when extraction fails', async () => {
  const { log, drag, rejectBuild } = virtualSource();
  drag.move('outside');
  await settle();
  rejectBuild(new Error('disk full'));
  await settle();
  assert.deepEqual(log, ['build', 'startVirtual', 'started', 'failVirtual vid1', 'error disk full']);
});

test('virtual drag cancelled by Esc/outside drop suppresses error and does not finish', async () => {
  const { log, drag, emit, rejectBuild } = virtualSource();
  drag.move('outside');
  await settle();
  emit({ type: 'drag-ended', result: 'cancelled', asyncStarted: false, droppedOnSelf: false });
  rejectBuild(new Error('ignored'));
  await settle();
  assert.deepEqual(log, ['build', 'startVirtual', 'started', 'failVirtual vid1']);
});

test('virtual drag returning null falls back cleanly to prepare + start', async () => {
  const log: string[] = [];
  const drag = dragOut(
    {
      build: async () => (log.push('build'), new Uint8Array([1])),
      prepare: async () => (log.push('prepare'), 'id-fb'),
      start: (id) => log.push(`start ${id}`),
      startVirtual: async () => (log.push('startVirtual'), null),
      finishVirtual: async () => true,
      failVirtual: async () => true,
    },
    () => log.push('started'),
    (err) => log.push(`error ${String(err)}`),
  );
  drag.move('outside');
  await settle();
  assert.deepEqual(log, ['build', 'startVirtual', 'prepare', 'start id-fb', 'started']);
});
