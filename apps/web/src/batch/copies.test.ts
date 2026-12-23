import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uniqueEntryNames } from './copies.ts';

test('names used twice are numbered; unsafe characters become dashes', () => {
  const names = uniqueEntryNames([{ name: 'plan.pdf' }, { name: 'Plan.pdf' }, { name: 'plan.pdf' }, { name: 'A/B:C.pdf' }, { name: 'notes' }, { name: 'notes' }]).map((f) => f.name);
  // Case is ignored when comparing: Windows and macOS file systems do.
  assert.deepEqual(names, ['plan.pdf', 'Plan (2).pdf', 'plan (3).pdf', 'A-B-C.pdf', 'notes', 'notes (2)']);
});

test('other fields are kept', () => {
  const data = new Uint8Array([1]);
  assert.deepEqual(uniqueEntryNames([{ name: 'x.pdf', data }]), [{ name: 'x.pdf', data }]);
});

test('names that are empty, dots, or have control characters get safe entry names', () => {
  const names = uniqueEntryNames([{ name: '' }, { name: '   ' }, { name: '.' }, { name: '..' }, { name: '...' }, { name: 'a\u0000b\u001f.pdf' }, { name: 'x\u007f.pdf' }]).map((f) => f.name);
  // The default name is used once per empty name and numbered after that.
  assert.deepEqual(names, ['file.pdf', 'file (2).pdf', 'file (3).pdf', 'file (4).pdf', 'file (5).pdf', 'a-b-.pdf', 'x-.pdf']);
});

test('trailing dots and spaces go, and names differing only by them stay unique', () => {
  const names = uniqueEntryNames([{ name: 'plan.pdf' }, { name: 'plan.pdf.' }, { name: 'plan.pdf. .' }, { name: 'plan.pdf ' }]).map((f) => f.name);
  assert.deepEqual(names, ['plan.pdf', 'plan (2).pdf', 'plan (3).pdf', 'plan (4).pdf']);
});

test('Windows device names are prefixed, bare or with an extension, whatever their case', () => {
  const names = uniqueEntryNames([{ name: 'CON.pdf' }, { name: 'nul' }, { name: 'Com1.tar.gz' }, { name: 'lpt9.pdf' }, { name: 'AUX .pdf' }, { name: 'console.pdf' }, { name: 'com0.pdf' }, { name: '_CON.pdf' }]).map((f) => f.name);
  // 'AUX .pdf' (a space before the dot) is also the device AUX on Windows; console and com0 are ordinary names.
  assert.deepEqual(names, ['_CON.pdf', '_nul', '_Com1.tar.gz', '_lpt9.pdf', '_AUX .pdf', 'console.pdf', 'com0.pdf', '_CON (2).pdf']);
});
