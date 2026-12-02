import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commonTabPrefix, formatTabLabel, reorderById, splitMiddleLabel, stripPdfExtension } from './tabLabel.ts';

test('stripPdfExtension removes .pdf case-insensitively and keeps other extensions', () => {
  assert.equal(stripPdfExtension('plan.pdf'), 'plan');
  assert.equal(stripPdfExtension('S102-RevC.PDF'), 'S102-RevC');
  assert.equal(stripPdfExtension('kestrel-road-revA.ifc'), 'kestrel-road-revA.ifc');
  assert.equal(stripPdfExtension('notes'), 'notes');
  assert.equal(stripPdfExtension('.pdf'), '.pdf');
});

test('commonTabPrefix snaps to a delimiter boundary and avoids splitting tokens', () => {
  const names = [
    'NORTHBRIDGE-2026-STR-S101-RevB',
    'NORTHBRIDGE-2026-STR-S102-RevC',
    'NORTHBRIDGE-2026-STR-S103-RevA',
  ];
  assert.equal(commonTabPrefix(names), 'NORTHBRIDGE-2026-STR-');
  assert.equal(formatTabLabel('NORTHBRIDGE-2026-STR-S102-RevC.pdf', commonTabPrefix(names)), '…S102-RevC');
});

test('commonTabPrefix handles mixed disciplines sharing a project prefix', () => {
  const names = [
    'NORTHBRIDGE-2026-STR-S101',
    'NORTHBRIDGE-2026-ARC-A201',
  ];
  assert.equal(commonTabPrefix(names), 'NORTHBRIDGE-2026-');
});

test('commonTabPrefix ignores single tabs, short prefixes, and prefixes that would blank a tab', () => {
  assert.equal(commonTabPrefix(['NORTHBRIDGE-2026-STR-S101']), '');
  assert.equal(commonTabPrefix(['A-101', 'A-102']), '');
  assert.equal(commonTabPrefix(['PROJ-1', 'PROJ-2']), '');
  // If one file is literally the prefix without a suffix, fall back to an earlier boundary.
  assert.equal(commonTabPrefix(['NORTHBRIDGE-2026-', 'NORTHBRIDGE-2026-S101']), 'NORTHBRIDGE-');
  assert.equal(commonTabPrefix(['plan', 'marks']), '');
});

test('splitMiddleLabel splits long labels and leaves short ones whole', () => {
  assert.equal(splitMiddleLabel('S102-RevC'), null);
  assert.equal(splitMiddleLabel('12345678901234'), null);
  assert.deepEqual(splitMiddleLabel('NORTHBRIDGE-2026-S102-RevC'), ['NORTHBRIDGE-2026-S', '102-RevC']);
  assert.equal(splitMiddleLabel('short-plan.pdf', 12), null);
  assert.deepEqual(splitMiddleLabel('NORTHBRIDGE-2026-STR-S102-RevC.pdf', 12), ['NORTHBRIDGE-2026-STR-S', '102-RevC.pdf']);
});

test('reorderById moves an item forward or backward cleanly', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  assert.deepEqual(reorderById(list, (x) => x.id, 'a', 'c').map((x) => x.id), ['b', 'c', 'a', 'd']);
  assert.deepEqual(reorderById(list, (x) => x.id, 'd', 'b').map((x) => x.id), ['a', 'd', 'b', 'c']);
  assert.deepEqual(reorderById(list, (x) => x.id, 'b', 'b').map((x) => x.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(reorderById(list, (x) => x.id, 'missing', 'b').map((x) => x.id), ['a', 'b', 'c', 'd']);
});
