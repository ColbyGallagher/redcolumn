import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkHotFolderTiming, freeName, HotFolder, hotFolderAction, IMPORTED, NOT_IMPORTED, settledFiles } from './hot-folder.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hot-'));

test('what happens to each kind of file', () => {
  for (const name of ['plan.pdf', 'scan.TIF', 'site.dwg', 'site.dxf', 'model.ifc']) assert.equal(hotFolderAction(name), 'open', name);
  for (const name of ['spec.docx', 'schedule.xlsx', 'deck.pptx', 'notes.odt']) assert.equal(hotFolderAction(name), 'convert', name);
  for (const name of ['photo.heic', 'readme.txt']) assert.equal(hotFolderAction(name), 'set-aside', name);
  for (const name of ['.DS_Store', '~$spec.docx', 'plan.pdf.crdownload', 'big.pdf.part', 'x.tmp', IMPORTED, NOT_IMPORTED]) assert.equal(hotFolderAction(name), 'ignore', name);
});

test('a file is ready once two looks in a row see the same size and time, and it is not empty', () => {
  const first = settledFiles(new Map(), [{ name: 'a.pdf', size: 10, mtimeMs: 1 }, { name: 'empty.pdf', size: 0, mtimeMs: 1 }, { name: '.hidden', size: 5, mtimeMs: 1 }]);
  assert.deepEqual(first.ready, []);
  // a.pdf unchanged: ready. b.pdf new: not yet. empty.pdf still empty: never.
  const second = settledFiles(first.seen, [{ name: 'a.pdf', size: 10, mtimeMs: 1 }, { name: 'b.pdf', size: 4, mtimeMs: 2 }, { name: 'empty.pdf', size: 0, mtimeMs: 1 }]);
  assert.deepEqual(second.ready, ['a.pdf']);
  // b.pdf grew since: still being written.
  const third = settledFiles(second.seen, [{ name: 'b.pdf', size: 8, mtimeMs: 3 }]);
  assert.deepEqual(third.ready, []);
  assert.deepEqual(settledFiles(third.seen, [{ name: 'b.pdf', size: 8, mtimeMs: 3 }]).ready, ['b.pdf']);
});

test('a free name gets " (2)", " (3)" before the extension', () => {
  const taken = new Set([path.join('/d', 'a.pdf'), path.join('/d', 'a (2).pdf')]);
  assert.equal(freeName('/d', 'a.pdf', (p) => taken.has(p)), path.join('/d', 'a (3).pdf'));
  assert.equal(freeName('/d', 'b.pdf', (p) => taken.has(p)), path.join('/d', 'b.pdf'));
});

test('settled files are moved into Imported and opened from there; others are set aside or converted', async () => {
  const dir = tmp();
  const opened: string[] = [];
  const converted: string[] = [];
  const hot = new HotFolder({
    dir,
    open: (p) => opened.push(p),
    convert: async (p) => {
      converted.push(p);
      const pdf = p.replace(/\.docx$/, '.pdf');
      fs.writeFileSync(pdf, '%PDF');
      return pdf;
    },
  });
  fs.writeFileSync(path.join(dir, 'Level 1.pdf'), '%PDF-1.7 one');
  fs.writeFileSync(path.join(dir, 'Spec.docx'), 'docx');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'text');
  fs.writeFileSync(path.join(dir, 'Level 2.pdf.crdownload'), 'partial');
  // A file of that name was imported before: the new one gets its own name.
  fs.mkdirSync(path.join(dir, IMPORTED));
  fs.writeFileSync(path.join(dir, IMPORTED, 'Level 1.pdf'), 'older');

  assert.deepEqual(await hot.scan(), []);
  assert.deepEqual(opened, []);
  const done = await hot.scan();
  const imported = path.join(dir, IMPORTED);
  assert.deepEqual(done, [path.join(imported, 'Level 1 (2).pdf'), path.join(imported, 'Spec.pdf')]);
  assert.deepEqual(opened, done);
  assert.deepEqual(converted, [path.join(imported, 'Spec.docx')]);
  assert.equal(fs.readFileSync(path.join(imported, 'Level 1 (2).pdf'), 'utf8'), '%PDF-1.7 one');
  assert.equal(fs.readFileSync(path.join(imported, 'Level 1.pdf'), 'utf8'), 'older');
  assert.deepEqual(fs.readdirSync(path.join(dir, NOT_IMPORTED)), ['notes.txt']);
  // The partial download stays where it is until it is renamed to its finished name.
  assert.deepEqual(fs.readdirSync(dir).sort(), [IMPORTED, 'Level 2.pdf.crdownload', NOT_IMPORTED].sort());
  fs.renameSync(path.join(dir, 'Level 2.pdf.crdownload'), path.join(dir, 'Level 2.pdf'));
  await hot.scan();
  assert.deepEqual(await hot.scan(), [path.join(imported, 'Level 2.pdf')]);
});

test('a conversion that fails opens nothing but still clears the hot folder', async () => {
  const dir = tmp();
  const opened: string[] = [];
  const hot = new HotFolder({ dir, open: (p) => opened.push(p), convert: async () => null });
  fs.writeFileSync(path.join(dir, 'Spec.docx'), 'docx');
  await hot.scan();
  assert.deepEqual(await hot.scan(), []);
  assert.deepEqual(opened, []);
  assert.deepEqual(fs.readdirSync(path.join(dir, IMPORTED)), ['Spec.docx']);
  assert.deepEqual(fs.readdirSync(dir), [IMPORTED]);
});

/** A hot folder on a fake watch, with every look counted and awaitable. */
function watched(dir: string, timing?: { settleMs: number; pollMs: number }, watchable = true) {
  let fire: (() => void) | null = null;
  const opened: string[] = [];
  const hot = new HotFolder({
    dir,
    open: (p) => opened.push(p),
    convert: async () => null,
    ...(timing ? { timing } : {}),
    watch: (_dir, onChange) => {
      if (!watchable) throw new Error('cannot watch');
      fire = onChange;
      return { close: () => (fire = null) };
    },
  });
  const looks: Promise<string[]>[] = [];
  const scan = hot.scan.bind(hot);
  hot.scan = () => {
    const p = scan();
    looks.push(p);
    return p;
  };
  /** Lets every look started so far finish (real file reads), and what they start in turn. */
  const settle = async () => {
    for (let done = -1; done !== looks.length; ) {
      done = looks.length;
      await Promise.all(looks);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
  };
  return { hot, opened, looks, settle, change: () => fire!() };
}

test('hot folder: no looks while the folder is quiet, one the settle time after a change, then until the file settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = tmp();
  const w = watched(dir, { settleMs: 2000, pollMs: 0 });
  w.hot.start();
  await w.settle();
  assert.equal(w.looks.length, 1, 'one look at start');
  t.mock.timers.tick(60_000);
  await w.settle();
  assert.equal(w.looks.length, 1, 'a quiet folder is not looked at');
  fs.writeFileSync(path.join(dir, 'plan.pdf'), '%PDF-1.7');
  w.change();
  w.change(); // a second change pushes the look back rather than adding one
  t.mock.timers.tick(1999);
  await w.settle();
  assert.equal(w.looks.length, 1, 'not before the settle time');
  t.mock.timers.tick(1);
  await w.settle();
  assert.equal(w.looks.length, 2, 'the first look sees the file');
  assert.deepEqual(w.opened, []);
  t.mock.timers.tick(2000);
  await w.settle();
  assert.equal(w.looks.length, 3, 'a second look, the settle time later, finds it unchanged');
  assert.deepEqual(w.opened, [path.join(dir, IMPORTED, 'plan.pdf')]);
  t.mock.timers.tick(60_000);
  await w.settle();
  assert.equal(w.looks.length, 3, 'nothing waiting: quiet again');
  w.hot.stop();
});

test('hot folder: the Settle Time preference sets how far apart the looks are', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = tmp();
  const w = watched(dir, { settleMs: 5000, pollMs: 0 });
  w.hot.start();
  await w.settle();
  fs.writeFileSync(path.join(dir, 'plan.pdf'), '%PDF-1.7');
  w.change();
  t.mock.timers.tick(2000);
  await w.settle();
  assert.equal(w.looks.length, 1, 'at 5 s, nothing after 2 s');
  t.mock.timers.tick(3000);
  await w.settle();
  assert.equal(w.looks.length, 2);
  // Changed to 1 s: the next look comes 1 s later.
  w.hot.configure({ settleMs: 1000, pollMs: 0 });
  t.mock.timers.tick(1000);
  await w.settle();
  assert.equal(w.looks.length, 3);
  assert.deepEqual(w.opened, [path.join(dir, IMPORTED, 'plan.pdf')]);
  w.hot.stop();
});

test('hot folder: a file still being written is not taken until it stops changing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = tmp();
  const w = watched(dir, { settleMs: 2000, pollMs: 0 });
  w.hot.start();
  await w.settle();
  const file = path.join(dir, 'big.pdf');
  fs.writeFileSync(file, '%PDF-1.7 part one');
  w.change();
  t.mock.timers.tick(2000);
  await w.settle();
  fs.appendFileSync(file, ' and part two');
  t.mock.timers.tick(2000);
  await w.settle();
  assert.deepEqual(w.opened, [], 'it grew between the looks');
  t.mock.timers.tick(2000);
  await w.settle();
  assert.deepEqual(w.opened, [path.join(dir, IMPORTED, 'big.pdf')]);
  w.hot.stop();
});

test('hot folder: Look Every polls besides watching; a folder that cannot be watched is polled at the settle time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const polled = watched(tmp(), { settleMs: 2000, pollMs: 30_000 });
  polled.hot.start();
  await polled.settle();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30_000);
    await polled.settle();
  }
  assert.equal(polled.looks.length, 1 + 3, 'every 30 s');
  polled.hot.stop();
  const unwatchable = watched(tmp(), { settleMs: 2000, pollMs: 0 }, false);
  unwatchable.hot.start();
  await unwatchable.settle();
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(2000);
    await unwatchable.settle();
  }
  assert.equal(unwatchable.looks.length, 1 + 5, 'every 2 s');
  unwatchable.hot.stop();
});

test('hot folder timing from the page is kept within bounds', () => {
  assert.deepEqual(checkHotFolderTiming({ settleSeconds: 3, pollSeconds: 0 }), { settleMs: 3000, pollMs: 0 });
  assert.deepEqual(checkHotFolderTiming({ settleSeconds: 0.1, pollSeconds: 99_999 }), { settleMs: 1000, pollMs: 3_600_000 });
  assert.deepEqual(checkHotFolderTiming({ settleSeconds: 2, pollSeconds: -5 }), { settleMs: 2000, pollMs: 0 });
  assert.equal(checkHotFolderTiming({ settleSeconds: '2', pollSeconds: 0 }), null);
  assert.equal(checkHotFolderTiming(null), null);
});
