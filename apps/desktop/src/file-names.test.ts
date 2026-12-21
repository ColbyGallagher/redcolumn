import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { isInside, safeFileName, unsafeFileName } from './file-names.ts';

test('ordinary names are fine, including spaces, dots, brackets and non-English letters', () => {
  for (const name of ['Level 1.pdf', 'A-101 (rev 2).pdf', 'plan.v2.final.docx', 'Übersicht 平面図.pdf', 'a;b&c$(d)\'e.xlsx', 'console.pdf', 'com10.pdf']) assert.equal(unsafeFileName(name), null, name);
});

test('a name that could be read as an option, a device or a stream is refused', () => {
  const bad = ['-rf.pdf', '--convert-to.docx', 'CON', 'con.pdf', 'NUL.docx', 'aux.txt', 'COM1.pdf', 'lpt9.xlsx', 'CONIN$', 'a.docx:stream', 'trailing.pdf.', 'trailing.pdf ', 'tab\t.pdf', 'new\nline.pdf', 'nul\0.pdf', 'bell\x07.pdf', 'del\x7f.pdf', 'gnp\u202etxt.pdf', 'a/b.pdf', 'a\\b.pdf', 'star*.pdf', 'q?.pdf', '', '.', '..', 'x'.repeat(256)];
  for (const name of bad) assert.notEqual(unsafeFileName(name), null, JSON.stringify(name));
});

test('a cleaned name passes the check and keeps its extension', () => {
  for (const name of ['-rf.pdf', 'CON.pdf', 'a\u202eb.pdf', 'bell\x07.pdf', 'a:b?.docx', 'tail. ', '--x', 'nul', 'x'.repeat(300) + '.pdf']) {
    const cleaned = safeFileName(name);
    assert.equal(unsafeFileName(cleaned), null, `${JSON.stringify(name)} -> ${JSON.stringify(cleaned)}`);
  }
  assert.equal(safeFileName('-rf.pdf'), '_rf.pdf');
  assert.equal(safeFileName('CON.pdf'), '_CON.pdf');
  assert.equal(safeFileName('a:b?.docx'), 'a_b_.docx');
  assert.equal(safeFileName('Level 1.pdf'), 'Level 1.pdf');
  assert.ok(safeFileName('x'.repeat(300) + '.pdf').endsWith('.pdf'));
});

test('a path is inside a folder only when it stays in it', () => {
  const dir = path.resolve('hot');
  assert.equal(isInside(dir, path.join(dir, 'a.pdf'), path), true);
  assert.equal(isInside(dir, path.join(dir, '..cache.pdf'), path), true, 'a name that starts with two dots is still a name');
  assert.equal(isInside(dir, path.join(dir, '..', 'a.pdf'), path), false);
  assert.equal(isInside(dir, path.resolve('elsewhere', 'a.pdf'), path), false);
  assert.equal(isInside('/hot', '/hot/../etc/passwd', path.posix), false);
  assert.equal(isInside('C:\\hot', 'D:\\a.pdf', path.win32), false);
});
