import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dragBytes, dragFileName, registerDragOut } from './dragOut.ts';

const pdf = () => new Uint8Array(Buffer.from('%PDF-1.7\nbody'));

function setUp() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const dragged: { file: string }[] = [];
  const app = { id: 'app', startDrag: (item: { file: string }) => dragged.push(item) };
  const other = { id: 'other', startDrag: (item: { file: string }) => dragged.push(item) };
  const dispose = registerDragOut({
    ipc: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => void handlers.set(channel, fn),
      on: (channel: string, fn: (...args: unknown[]) => unknown) => void handlers.set(channel, fn) as never,
    },
    allowed: (event) => (event as unknown as { trusted: boolean }).trusted,
    icon: async () => ({}) as never,
  });
  const call = (channel: string, event: object, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
  return { call, dragged, dispose, app: { trusted: true, sender: app }, other: { trusted: true, sender: other } };
}

test('the name is made safe and ends in .pdf', () => {
  assert.equal(dragFileName('plan pages 3-5.pdf'), 'plan pages 3-5.pdf');
  assert.equal(dragFileName('plan pages 1, 3'), 'plan pages 1, 3.pdf');
  assert.equal(dragFileName('..\\..\\evil/name.exe'), '.._.._evil_name.exe.pdf');
  assert.equal(dragFileName('CON'), '_CON.pdf');
  assert.equal(dragFileName(''), 'Pages.pdf');
  assert.ok(dragFileName('a'.repeat(400)).length <= 255);
});

test('only PDF bytes within the size limit are accepted', () => {
  const bytes = pdf();
  assert.equal(dragBytes(bytes), bytes);
  assert.equal(dragBytes(bytes, bytes.length - 1), null);
  assert.equal(dragBytes(new Uint8Array()), null);
  assert.equal(dragBytes(new Uint8Array(Buffer.from('MZ not a pdf'))), null);
  assert.equal(dragBytes('%PDF-1.7'), null);
});

test('a sender that is not the app gets nothing written, dragged or confirmed', async () => {
  const { call, dragged, app, dispose } = setUp();
  const outsider = { ...app, trusted: false };
  assert.equal(await call('dragout:prepare', outsider, 'a.pdf', pdf()), null);
  const id = await call('dragout:prepare', app, 'a.pdf', pdf());
  call('dragout:start', outsider, id);
  assert.deepEqual(dragged, []);
  dispose();
});

test('the prepared file is dragged once, by the window that sent it, and removed on quit', async () => {
  const { call, dragged, app, other, dispose } = setUp();
  const id = await call('dragout:prepare', app, 'plan pages 3-5.pdf', pdf());
  assert.equal(typeof id, 'string');
  call('dragout:start', other, id);
  assert.deepEqual(dragged, []);
  call('dragout:start', app, id);
  call('dragout:start', app, id);
  assert.equal(dragged.length, 1);
  const { file } = dragged[0]!;
  assert.equal(path.basename(file), 'plan pages 3-5.pdf');
  assert.deepEqual(new Uint8Array(fs.readFileSync(file)), pdf());

  const own = (filePath: string) => {
    const event = { ...app, returnValue: undefined as unknown };
    call('dragout:is-own', event, filePath);
    return event.returnValue;
  };
  assert.equal(own(file), true);
  assert.equal(own(path.join(path.dirname(file), 'other.pdf')), false);

  dispose();
  assert.equal(fs.existsSync(path.dirname(file)), false);
});
