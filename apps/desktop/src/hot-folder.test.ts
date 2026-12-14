import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freeName, HotFolder, hotFolderAction, IMPORTED, NOT_IMPORTED, settledFiles } from './hot-folder.ts';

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
