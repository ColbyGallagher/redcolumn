import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUNCH_STATUSES } from '@nb/markup';
import { buildRows, type CellContext } from '../columns/listColumns.ts';
import { openItemsFilter, steppedStatuses } from './punchUi.ts';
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
