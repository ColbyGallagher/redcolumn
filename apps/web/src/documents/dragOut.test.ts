import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dragOut, dragOutName, pageRanges, type DragOutSource } from './dragOut.ts';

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
  const drag = dragOut({ build: () => Promise.reject(new Error('broken')), prepare: async () => 'x', start: () => log.push('start') }, () => undefined, (err) => log.push((err as Error).message));
  drag.move('window');
  await settle();
  assert.deepEqual(log, []);
  drag.move('outside');
  await settle();
  drag.move('outside');
  await settle();
  assert.deepEqual(log, ['broken']);
});
