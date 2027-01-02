import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dragBytes, dragFileName, registerDragOut } from './dragOut.ts';
import type { WinDragOutAddon, WinDragOutEvent } from './winDragOut.ts';

const pdf = () => new Uint8Array(Buffer.from('%PDF-1.7\nbody'));

function makeFakeWinDrag() {
  let seq = 0;
  const sessions = new Map<
    string,
    { fileName: string; onEvent: (ev: WinDragOutEvent) => void; data?: Uint8Array; failed?: boolean; cancelled?: boolean; active: boolean }
  >();
  let cancelAllCalls = 0;
  const addon: WinDragOutAddon = {
    start(fileName, _icon, onEvent) {
      const id = `vd-${++seq}`;
      sessions.set(id, { fileName, onEvent, active: true });
      return id;
    },
    finish(id, data) {
      const s = sessions.get(id);
      if (!s || s.data || s.failed || s.cancelled) return false;
      s.data = new Uint8Array(data);
      return true;
    },
    fail(id) {
      const s = sessions.get(id);
      if (!s || s.data || s.failed) return false;
      s.failed = true;
      return true;
    },
    cancel(id) {
      const s = sessions.get(id);
      if (!s) return false;
      s.cancelled = true;
      s.failed = true;
      s.active = false;
      return true;
    },
    cancelAll() {
      cancelAllCalls++;
      for (const s of sessions.values()) {
        s.cancelled = true;
        s.failed = true;
        s.active = false;
      }
    },
    hasActiveFileName(name) {
      for (const s of sessions.values()) {
        if (s.active && s.fileName.toLowerCase() === name.toLowerCase()) return true;
      }
      return false;
    },
  };
  return { addon, sessions, cancelAllCalls: () => cancelAllCalls };
}

function setUp(winDrag: WinDragOutAddon | null = null) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const dragged: { file: string }[] = [];
  const makeSender = (id: string) => {
    const sent: { channel: string; payload: unknown }[] = [];
    const destroyListeners: (() => void)[] = [];
    let destroyed = false;
    return {
      id,
      sent,
      destroy() {
        destroyed = true;
        for (const fn of destroyListeners.splice(0)) fn();
      },
      startDrag: (item: { file: string }) => dragged.push(item),
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
      isDestroyed: () => destroyed,
      once: (ev: string, fn: () => void) => {
        if (ev === 'destroyed') destroyListeners.push(fn);
      },
    };
  };
  const app = makeSender('app');
  const other = makeSender('other');
  const dispose = registerDragOut({
    ipc: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => void handlers.set(channel, fn),
      on: (channel: string, fn: (...args: unknown[]) => unknown) => void handlers.set(channel, fn) as never,
    },
    allowed: (event) => (event as unknown as { trusted: boolean }).trusted,
    icon: async () => ({}) as never,
    winDrag,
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
  assert.equal(dragFileName('Übersicht — Plan 日本語'), 'Übersicht — Plan 日本語.pdf');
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
  const fake = makeFakeWinDrag();
  const { call, dragged, app, dispose } = setUp(fake.addon);
  const outsider = { ...app, trusted: false };
  assert.equal(await call('dragout:prepare', outsider, 'a.pdf', pdf()), null);
  assert.equal(call('dragout:start-virtual', outsider, 'a.pdf'), null);
  const id = await call('dragout:prepare', app, 'a.pdf', pdf());
  call('dragout:start', outsider, id);
  assert.deepEqual(dragged, []);
  dispose();
});

test('the prepared file is dragged once, by the window that sent it, and removed on quit', async () => {
  const { call, dragged, app, other, dispose } = setUp();
  assert.equal(call('dragout:start-virtual', app, 'plan.pdf'), null);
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

test('virtual drag starts immediately, validates PDF bytes on finish, isolates windows, and forwards events', () => {
  const fake = makeFakeWinDrag();
  const { call, app, other, dispose } = setUp(fake.addon);

  const id = call('dragout:start-virtual', app, 'Übersicht — Plan 日本語') as string;
  assert.equal(typeof id, 'string');
  const native = fake.sessions.get('vd-1')!;
  assert.equal(native.fileName, 'Übersicht — Plan 日本語.pdf');

  // isOwn matches active virtual drag when path is empty
  const ownEv = { ...app, returnValue: undefined as unknown };
  call('dragout:is-own', ownEv, '', 'Übersicht — Plan 日本語.pdf');
  assert.equal(ownEv.returnValue, true);

  // Another window cannot finish, fail, or cancel this drag
  assert.equal(call('dragout:finish-virtual', other, id, pdf()), false);
  assert.equal(call('dragout:fail-virtual', other, id), false);
  assert.equal(call('dragout:cancel-virtual', other, id), false);
  assert.equal(native.data, undefined);
  assert.equal(native.failed, undefined);

  // Owning window finishes with valid PDF bytes
  assert.equal(call('dragout:finish-virtual', app, id, pdf()), true);
  assert.deepEqual(native.data, pdf());

  // Native events are forwarded to owning window
  native.onEvent({ id: 'vd-1', type: 'drag-ended', result: 'dropped', asyncStarted: true, droppedOnSelf: false, effect: 1 });
  native.onEvent({ id: 'vd-1', type: 'end-operation', hresult: 0, effect: 1 });
  native.onEvent({ id: 'vd-1', type: 'finished' });
  assert.deepEqual(
    app.sender.sent.map((m) => m.payload),
    [
      { id, type: 'drag-ended', result: 'dropped', asyncStarted: true, droppedOnSelf: false },
      { id, type: 'end-operation', ok: true },
      { id, type: 'finished' },
    ],
  );

  dispose();
  assert.equal(fake.cancelAllCalls(), 1);
});

test('virtual drag rejects invalid bytes by failing the session, supports concurrent drags, and cancels on window close', () => {
  const fake = makeFakeWinDrag();
  const { call, app, dispose } = setUp(fake.addon);

  const badId = call('dragout:start-virtual', app, 'bad.pdf') as string;
  assert.equal(call('dragout:finish-virtual', app, badId, new Uint8Array(Buffer.from('not a pdf'))), false);
  assert.equal(fake.sessions.get('vd-1')!.failed, true);

  // Two concurrent virtual drags from the same window
  const idA = call('dragout:start-virtual', app, 'first.pdf') as string;
  const idB = call('dragout:start-virtual', app, 'second.pdf') as string;
  assert.notEqual(idA, idB);
  assert.equal(call('dragout:finish-virtual', app, idB, pdf()), true);
  assert.deepEqual(fake.sessions.get('vd-3')!.data, pdf());
  assert.equal(fake.sessions.get('vd-2')!.data, undefined);

  // Destroying the window cancels any still-pending virtual drags
  app.sender.destroy();
  assert.equal(fake.sessions.get('vd-2')!.cancelled, true);

  dispose();
});
