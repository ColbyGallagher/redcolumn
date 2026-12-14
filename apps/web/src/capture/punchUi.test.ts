import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STATUSES, PUNCH_STATUSES } from '@nb/markup';
import { buildRows, type CellContext } from '../columns/listColumns.ts';
import { openItemsFilter, punchSnapshotRegion, statusChoicesFor, steppedStatuses } from './punchUi.ts';
import type { Markup } from '@nb/markup';

const columns = [{ id: 't', name: 'Trade', type: 'choice' as const, options: ['Electrical', 'Plumbing'] }];
const statuses = [{ id: 'none', name: 'None', color: '#000' }, ...PUNCH_STATUSES];
const mk = (id: string, subject: string, status: string, trade: string): Markup => ({ id, type: 'flagLabel', pageIndex: 0, points: [[0, 0], [1, 1]], style: { stroke: '#000', fill: null, width: 1, opacity: 1 }, status, author: 'T', createdAt: 1, modifiedAt: 1, subject, text: id, fields: { t: trade } });

test('the open-items filter keeps open items of the trade asked for, in the Markups list', () => {
  const filters = openItemsFilter(columns, 'punch', 'Electrical');
  assert.deepEqual(filters, { subject: '=Punch Item', status: '<>Closed', 'custom:t': '=Electrical' });
  const ms = [mk('P-001', 'Punch Item', 'open', 'Electrical'), mk('P-002', 'Punch Item', 'closed', 'Electrical'), mk('P-003', 'Punch Item', 'inProgress', 'Plumbing'), mk('RFI-001', 'RFI', 'open', 'Electrical')];
  const ctx: CellContext = { scaleOf: () => ({ metersPerPoint: 1, unit: 'm' }) as never, sheets: {}, statuses, columns };
  assert.deepEqual(buildRows(ms, ctx, filters, null).map((r) => r.markup.id), ['P-001']);
  // Every trade: no trade filter.
  assert.deepEqual(buildRows(ms, ctx, openItemsFilter(columns, 'punch', ''), null).map((r) => r.markup.id), ['P-001', 'P-003']);
});

test('the status keys step each selected item on, leaving those at the end alone', () => {
  const got = steppedStatuses([{ id: 'a', status: 'none' }, { id: 'b', status: 'readyForReview' }, { id: 'c', status: 'closed' }], statuses, 1);
  assert.deepEqual([...got], [['a', 'open'], ['b', 'closed']]);
});

test('punch items are offered the punch statuses only; other markups every status', () => {
  const both = [...DEFAULT_STATUSES, ...PUNCH_STATUSES];
  const punch = mk('P-001', 'Punch Item', 'open', '');
  assert.deepEqual(statusChoicesFor([punch], both).map((s) => s.name), ['None', 'Open', 'In Progress', 'Ready for Review', 'Closed']);
  // An item already Completed keeps that status on offer.
  assert.deepEqual(statusChoicesFor([{ ...punch, status: 'completed' }], both).map((s) => s.name).at(-1), 'Completed');
  // A cloud (or a mix with one) gets every status.
  assert.equal(statusChoicesFor([punch, mk('c', 'Cloud', 'none', '')], both).length, both.length);
  // Next Status from Ready for Review goes to Closed, not to Accepted.
  assert.deepEqual([...steppedStatuses([{ id: 'p', status: 'readyForReview', subject: 'Punch Item' }], both, 1)], [['p', 'closed']]);
});

test('a punch snapshot shows the drawing around the item, not just the flag', () => {
  const page = { w: 1224, h: 792 };
  // A 20 x 16 pt flag in the middle of the sheet: 8 x 20 = 160 pt is under the 360 pt minimum, so 360 x 270, centred on it.
  const small = punchSnapshotRegion({ x: 600, y: 400, w: 20, h: 16 }, page);
  assert.deepEqual(small, { x: 610 - 180, y: 408 - 135, w: 360, h: 270 });
  // A 60 x 30 pt callout: eight times its width, 480 x 360.
  const big = punchSnapshotRegion({ x: 300, y: 300, w: 60, h: 30 }, page);
  assert.deepEqual(big, { x: 330 - 240, y: 315 - 180, w: 480, h: 360 });
  // At the corner of the sheet the region stays on the page.
  assert.deepEqual(punchSnapshotRegion({ x: 2, y: 2, w: 20, h: 16 }, page), { x: 0, y: 0, w: 360, h: 270 });
});

test('the Snapshot Zoom and Smallest Snapshot preferences size the punch snapshot', () => {
  const page = { w: 1224, h: 792 };
  // The 60 x 30 pt callout at 4 times: 240 pt wide, under a 300 pt minimum, so 300 x 225.
  assert.deepEqual(punchSnapshotRegion({ x: 300, y: 300, w: 60, h: 30 }, page, { zoom: 4, minWidth: 300 }), { x: 330 - 150, y: 315 - 112.5, w: 300, h: 225 });
  // At 10 times: 600 x 450.
  assert.deepEqual(punchSnapshotRegion({ x: 300, y: 300, w: 60, h: 30 }, page, { zoom: 10, minWidth: 300 }), { x: 330 - 300, y: 315 - 225, w: 600, h: 450 });
  // The 20 x 16 pt flag with a 200 pt minimum: 8 x 16 x 4/3 = 170.7 is still under it, so 200 x 150.
  assert.deepEqual(punchSnapshotRegion({ x: 600, y: 400, w: 20, h: 16 }, page, { zoom: 8, minWidth: 200 }), { x: 610 - 100, y: 408 - 75, w: 200, h: 150 });
});
