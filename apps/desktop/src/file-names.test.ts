import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { isInside, numberedName, safeFileName, unsafeFileName } from './file-names.ts';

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

test('spaces before the dot do not hide a reserved Windows name', () => {
  for (const name of ['CON .pdf', 'NUL   .docx', 'com1 .x', 'LPT¹ .pdf', 'aux  ']) assert.notEqual(unsafeFileName(name), null, JSON.stringify(name));
  // These are ordinary names, not devices.
  for (const name of ['CON x.pdf', 'console .pdf', 'a CON.pdf']) assert.equal(unsafeFileName(name), null, JSON.stringify(name));
  assert.equal(safeFileName('CON .pdf'), '_CON.pdf');
  assert.equal(safeFileName('NUL   .docx'), '_NUL.docx');
});

test('a name cut to the length never ends in a dot or a space, and is still safe', () => {
  const dotted = 'a'.repeat(254) + '.x' + 'y'.repeat(20);
  const spaced = 'a'.repeat(254) + ' ' + 'b'.repeat(20);
  assert.equal(safeFileName(dotted), 'a'.repeat(254));
  assert.equal(safeFileName(spaced), 'a'.repeat(254));
  for (const name of [dotted, spaced, 'a'.repeat(300) + '.pdf', '.'.repeat(300), ' '.repeat(300) + 'x', 'CON' + ' '.repeat(5) + '.' + 'y'.repeat(246)]) {
    const cleaned = safeFileName(name);
    assert.equal(unsafeFileName(cleaned), null, `${JSON.stringify(name.slice(0, 20))} -> ${JSON.stringify(cleaned.slice(0, 20))}`);
    assert.ok(cleaned.length <= 255);
  }
});

test('a number added to a name keeps the name within the length, and its extension', () => {
  assert.equal(numberedName('Spec.pdf', 1), 'Spec.pdf');
  assert.equal(numberedName('Spec.pdf', 3), 'Spec (3).pdf');
  assert.equal(numberedName('readme', 2), 'readme (2)');
  // 255 characters already: the name is shortened by what the number takes (8 characters: " (2).pdf" replaces ".pdf").
  assert.equal(numberedName('a'.repeat(251) + '.pdf', 2), 'a'.repeat(247) + ' (2).pdf');
  assert.equal(numberedName('a'.repeat(255), 12), 'a'.repeat(250) + ' (12)');
  // Folders count bytes on Linux and macOS: 125 two-byte letters and ".pdf" are 254 bytes.
  const wide = numberedName('é'.repeat(125) + '.pdf', 2);
  assert.equal(wide, 'é'.repeat(123) + ' (2).pdf');
  assert.ok(Buffer.byteLength(wide) <= 255);
  // A letter outside the first 65536 characters is not cut in half.
  assert.equal(numberedName('😀'.repeat(60) + '.pdf', 2), '😀'.repeat(60) + ' (2).pdf');
  assert.equal(unsafeFileName(numberedName('x'.repeat(251) + '.pdf', 99)), null);
});

test('a long name with an early dot is shortened, not left over the limit, when numbered', () => {
  const name = 'a.' + 'x'.repeat(253);
  assert.equal(name.length, 255);
  // The part after the dot is far too long to be an extension, so it is shortened like the rest: 251 letters and " (2)" make 255.
  assert.equal(numberedName(name, 2), 'a.' + 'x'.repeat(249) + ' (2)');
});

test('a name is cut to the byte limit and never in the middle of a letter', () => {
  // 128 emoji is 256 UTF-16 units and 512 bytes: 62 of them (248 bytes) fit beside ".pdf" in 255 bytes.
  const emoji = safeFileName('😀'.repeat(128) + '.pdf');
  assert.equal(emoji, '😀'.repeat(62) + '.pdf');
  assert.ok(emoji.isWellFormed());
  // A reserved name that is exactly 255 bytes gets "_" in front: the last letter makes room for it.
  const reservedName = 'CON.' + 'é'.repeat(123) + 'x.pdf';
  assert.equal(Buffer.byteLength(reservedName), 255);
  const fixed = safeFileName(reservedName);
  assert.equal(fixed, '_CON.' + 'é'.repeat(123) + '.pdf');
  assert.ok(Buffer.byteLength(fixed) <= 255);
  assert.equal(unsafeFileName(fixed), null);
});
