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
