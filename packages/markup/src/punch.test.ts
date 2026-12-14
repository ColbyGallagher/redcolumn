import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFDict } from 'pdf-lib';
import { DEFAULT_STATUSES, type CustomColumn } from './columns.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { formatItemNumber, isClosedStatus, newPunchItem, nextItemNumber, punchColumnIds, punchCsv, punchKindOf, punchRows, punchStatusChoices, punchTrades, stepStatus, withPunchColumns, PUNCH_STATUSES } from './punch.ts';
import { punchReportPdf } from './punchReport.ts';
import { summaryPdf } from './summary.ts';

const PNG_BYTES = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));

const mk = (m: Partial<Markup> & Pick<Markup, 'id'>): Markup => ({ type: 'flagLabel', pageIndex: 0, points: [[0, 0], [10, 10]], style: { ...DEFAULT_STYLES.flagLabel }, status: 'none', author: 'T', createdAt: 1, modifiedAt: 1, ...m });
let n = 0;
const newId = () => `id${++n}`;

test('punch columns and statuses are added once, keeping columns the document already has', () => {
  const own: CustomColumn = { id: 'mine', name: 'trade', type: 'text' };
  const { set, added } = withPunchColumns({ columns: [own], statuses: [...DEFAULT_STATUSES] }, newId);
  // Trade is there already (any case): Location, Assigned To and Due are added.
  assert.deepEqual(set.columns.map((c) => c.name), ['trade', 'Location', 'Assigned To', 'Due']);
  assert.deepEqual(added, { columns: 3, statuses: 4 });
  assert.deepEqual(set.statuses.slice(-4).map((s) => s.name), ['Open', 'In Progress', 'Ready for Review', 'Closed']);
  const again = withPunchColumns(set, newId);
  assert.deepEqual(again.added, { columns: 0, statuses: 0 });
  assert.deepEqual(punchColumnIds(set.columns).trade, 'mine');
});

test('item numbers go on from the highest of their kind', () => {
  const ms = [
    mk({ id: 'a', subject: 'Punch Item', text: 'P-002' }),
    mk({ id: 'b', subject: 'punch item', text: 'P-010' }),
    mk({ id: 'c', subject: 'RFI', text: 'RFI-004' }),
    // Not a punch item, though its text looks like one.
    mk({ id: 'd', subject: 'Note', text: 'P-099' }),
    mk({ id: 'e', subject: 'Punch Item', text: 'see P-050' }),
  ];
  assert.equal(nextItemNumber(ms, 'punch'), 'P-011');
  assert.equal(nextItemNumber(ms, 'rfi'), 'RFI-005');
  assert.equal(nextItemNumber([], 'punch'), 'P-001');
  assert.equal(formatItemNumber('rfi', 1234), 'RFI-1234');
  assert.equal(punchKindOf({ subject: ' RFI ' }), 'rfi');
  assert.equal(punchKindOf({}), null);
});

test('status steps on and back through the statuses, skipping None and stopping at the ends', () => {
  const statuses = [{ id: 'none', name: 'None', color: '#000' }, ...PUNCH_STATUSES];
  assert.equal(stepStatus(statuses, 'none', 1), 'open');
  assert.equal(stepStatus(statuses, 'open', 1), 'inProgress');
  assert.equal(stepStatus(statuses, 'closed', 1), 'closed');
  assert.equal(stepStatus(statuses, 'none', -1), 'closed');
  assert.equal(stepStatus(statuses, 'inProgress', -1), 'open');
  assert.equal(stepStatus([{ id: 'none', name: 'None', color: '#000' }], 'none', 1), null);
});

test('a new punch item is numbered, opened and placed in the Space it is in', () => {
  const { set } = withPunchColumns({ columns: [], statuses: [...DEFAULT_STATUSES] }, newId);
  const ids = punchColumnIds(set.columns);
  const room = mk({ id: 's', type: 'space', subject: 'Kitchen', points: [[0, 0], [100, 0], [100, 100], [0, 100]] });
  const existing = mk({ id: 'p', subject: 'Punch Item', text: 'P-003' });
  const placed = mk({ id: 'new', points: [[40, 40], [60, 50]] });
  const got = newPunchItem('punch', placed, { markups: [room, existing], columns: set.columns, statuses: set.statuses });
  assert.equal(got.text, 'P-004');
  assert.equal(got.subject, 'Punch Item');
  assert.equal(got.status, 'open');
  assert.equal(got.fields?.[ids.location!], 'Kitchen');
  // Without punch columns there is nowhere to write the location, and no Open status to set.
  const bare = newPunchItem('rfi', placed, { markups: [room], columns: [], statuses: [...DEFAULT_STATUSES] });
  assert.deepEqual(bare, { subject: 'RFI', text: 'RFI-001', status: 'none' });
});

test('the punch list filters open items by trade, in number order, and reads as CSV', () => {
  const { set } = withPunchColumns({ columns: [], statuses: [...DEFAULT_STATUSES] }, newId);
  const ids = punchColumnIds(set.columns);
  const f = (trade: string, extra: Record<string, string> = {}) => ({ [ids.trade!]: trade, ...extra });
  const ms = [
    mk({ id: '10', subject: 'Punch Item', text: 'P-010', status: 'open', fields: f('Electrical'), comment: 'Cover plate, "loose"' }),
    mk({ id: '2', subject: 'Punch Item', text: 'P-002', status: 'closed', fields: f('Electrical') }),
    mk({ id: '3', subject: 'Punch Item', text: 'P-003', status: 'inProgress', fields: f('Plumbing'), pageIndex: 2 }),
    mk({ id: '1', subject: 'Punch Item', text: 'P-001', status: 'readyForReview', fields: f('electrical', { [ids.assignee!]: 'Sparks Co', [ids.due!]: '2026-12-20' }) }),
    mk({ id: 'r', subject: 'RFI', text: 'RFI-001', status: 'open', comment: 'Which tile?' }),
    mk({ id: 'x', subject: 'Cloud', status: 'open' }),
  ];
  const all = punchRows(ms, set);
  assert.deepEqual(all.map((r) => r.number), ['P-001', 'P-002', 'P-003', 'P-010', 'RFI-001']);
  const open = punchRows(ms, set, { openOnly: true, trade: 'Electrical', kinds: ['punch'] });
  assert.deepEqual(open.map((r) => r.number), ['P-001', 'P-010']);
  assert.equal(open[0]!.status, 'Ready for Review');
  assert.equal(isClosedStatus(' closed'), true);
  // The Trade column's choices, then trades typed that are not among them ('electrical' is).
  const typed = [...ms, mk({ id: 'g', subject: 'Punch Item', text: 'P-020', fields: f('Glazing') })];
  assert.deepEqual(punchTrades(typed, set.columns), ['General', 'Electrical', 'Mechanical', 'Plumbing', 'Fire', 'Finishes', 'Structural', 'Glazing']);
  const csv = punchCsv(open).split('\r\n');
  // Sheet and Replies are columns too (empty here: no sheet labels, no replies).
  assert.equal(csv[0], 'Number,Type,Status,Trade,Assigned To,Due,Location,Sheet,Page,Comment,Replies,Photos');
  assert.equal(csv[1], 'P-001,Punch Item,Ready for Review,electrical,Sparks Co,2026-12-20,,,1,,,0');
  assert.equal(csv[2], 'P-010,Punch Item,Open,Electrical,,,,,1,"Cover plate, ""loose""",,0');
});

test('punch items: Completed counts as closed, statuses come from the punch set, rows carry the sheet label, replies and a local due date', () => {
  const { set } = withPunchColumns({ columns: [], statuses: [...DEFAULT_STATUSES] }, newId);
  const ids = punchColumnIds(set.columns);
  assert.equal(isClosedStatus('Completed'), true);
  assert.equal(isClosedStatus('Cancelled'), true);
  assert.equal(isClosedStatus('Ready for Review'), false);
  // None, then the four punch statuses; not Accepted, Rejected, Completed or Cancelled.
  assert.deepEqual(punchStatusChoices(set.statuses).map((s) => s.name), ['None', 'Open', 'In Progress', 'Ready for Review', 'Closed']);
  // A document without punch statuses keeps its own.
  assert.deepEqual(punchStatusChoices(DEFAULT_STATUSES).map((s) => s.id), DEFAULT_STATUSES.map((s) => s.id));
  const ms = [
    mk({ id: 'a', subject: 'Punch Item', text: 'P-001', status: 'completed', comment: 'Patch wall', fields: { [ids.due!]: '2026-12-18' }, replies: [{ id: 'r1', author: 'Super', text: 'Done Monday', createdAt: 2 }] }),
    mk({ id: 'b', subject: 'Punch Item', text: 'P-002', status: 'open', pageIndex: 1 }),
  ];
  assert.deepEqual(punchRows(ms, set, { openOnly: true }).map((r) => r.number), ['P-002']);
  const rows = punchRows(ms, { ...set, sheetLabel: (i) => ['A-101', null][i] });
  assert.equal(rows[0]!.sheet, 'A-101');
  assert.equal(rows[1]!.sheet, '');
  assert.deepEqual(rows[0]!.replies, [{ author: 'Super', text: 'Done Monday' }]);
  const csv = punchCsv(rows, (iso) => iso.split('-').reverse().join('/')).split('\r\n');
  assert.equal(csv[1], 'P-001,Punch Item,Completed,,,18/12/2026,,A-101,1,Patch wall,Super: Done Monday,0');
});

test('the punch report has a card per item with its snapshot and photos', async () => {
  const row = { id: 'a', kind: 'punch' as const, number: 'P-001', status: 'Open', trade: 'Electrical', assignee: 'Sparks Co', due: '2026-12-20', location: 'Kitchen', comment: 'Cover plate missing', page: 1, sheet: '', photos: 2, replies: [] };
  const picture = { bytes: PNG_BYTES, kind: 'png' as const };
  const bytes = await punchReportPdf([{ row, statusColor: '#dc2626', snapshot: picture, photos: [picture, picture] }], { title: 'Punch Report', subtitle: 'plan.pdf' });
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  // The snapshot and two photos: three drawn pictures (pdf-lib embeds each one once per call).
  const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  assert.equal(xobjects.keys().length, 3);
  // Thirty items with photos run onto more pages.
  const many = await punchReportPdf(Array.from({ length: 30 }, (_, i) => ({ row: { ...row, number: `P-${i}` }, photos: [picture] })), { title: 'Punch Report' });
  assert.ok((await PDFDocument.load(many)).getPageCount() > 1);
});

test('a markup summary shows the photos under their row', async () => {
  const picture = { bytes: PNG_BYTES, kind: 'png' as const };
  const bytes = await summaryPdf({ title: 'S', columns: [{ label: 'Subject', width: 1 }], rows: [{ cells: ['Cloud'], photos: [picture, picture] }, { cells: ['Text'] }] });
  const doc = await PDFDocument.load(bytes);
  const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  assert.equal(xobjects.keys().length, 2);
});
