import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_STYLES, type CustomColumn, type FieldLink, type Markup } from '@nb/markup';
import type { Scale } from '@nb/measure';
import { linkLoops, linkProblem, linkState, planLinkUpdates } from './fieldLinks';
import type { CellContext } from './listColumns';

// One page point is 0.1 m, lengths in metres to two places.
const SCALE: Scale = { metersPerPoint: 0.1, unit: 'm', feetInches: false, precision: 2, label: 'test' };

const WALL_LENGTH: CustomColumn = { id: 'wl', name: 'Wall Length', type: 'number' };
const HEIGHT: CustomColumn = { id: 'h', name: 'Height', type: 'number' };
const WALL_AREA: CustomColumn = { id: 'wa', name: 'Wall Area Calc', type: 'formula', formula: '[Wall Length] * [Height]' };
const COLUMNS = [WALL_LENGTH, HEIGHT, WALL_AREA];

const ctx = (columns: CustomColumn[] = COLUMNS): CellContext => ({ scaleOf: () => SCALE, sheets: {}, statuses: [], columns });

const markup = (id: string, type: Markup['type'], points: Markup['points'], extra: Partial<Markup> = {}): Markup => ({
  id,
  type,
  pageIndex: 0,
  points,
  style: { ...DEFAULT_STYLES[type] },
  status: 'none',
  author: 'Tester',
  createdAt: 1,
  modifiedAt: 1,
  ...extra,
});

// Walls: 30 pt × 0.1 = 3 m, and 45 pt × 0.1 = 4.5 m.
const wall1 = markup('w1', 'length', [[0, 0], [30, 0]]);
const wall2 = markup('w2', 'length', [[0, 0], [0, 45]]);
const link = (sources: FieldLink['sources'], extra: Partial<FieldLink> = {}): FieldLink => ({ column: 'Wall Length', sources, value: '', ...extra });
const room = (l: FieldLink, fields: Record<string, string> = {}) =>
  markup('room', 'area', [[0, 0], [10, 0], [10, 20], [0, 20]], { fields, fieldLinks: { wl: l } });

test('a linked field gets the total of its markups’ measurements', () => {
  const r = room(link([{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }]));
  const updates = planLinkUpdates([r, wall1, wall2], ctx());
  // 3 m + 4.5 m = 7.5 m, written as a plain number; the link records what it wrote.
  assert.deepEqual(updates, [{ id: 'room', fields: { wl: '7.5' }, fieldLinks: { wl: link([{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }], { value: '7.5' }) } }]);
});

test('the total keeps the column’s decimal places, and nothing is written when it is up to date', () => {
  const columns = [{ ...WALL_LENGTH, decimals: 2 }, HEIGHT, WALL_AREA];
  const r = room(link([{ id: 'w1', key: 'measurement' }]));
  // 3 m with two places.
  assert.equal(planLinkUpdates([r, wall1], ctx(columns))[0]!.fields.wl, '3.00');
  const settled = room(link([{ id: 'w1', key: 'measurement' }], { value: '3.00' }), { wl: '3.00' });
  assert.deepEqual(planLinkUpdates([settled, wall1], ctx(columns)), []);
});

test('each linked value counts as its measurement shows it, to the scale’s precision', () => {
  // Two places of metres: 29.99 pt is 2.999 m, shown 3.00; 45.04 pt is 4.504 m, shown 4.50. 3 + 4.5 = 7.5.
  const a = markup('w1', 'length', [[0, 0], [29.99, 0]]);
  const b = markup('w2', 'length', [[0, 0], [0, 45.04]]);
  const r = room(link([{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }]));
  assert.equal(planLinkUpdates([r, a, b], ctx())[0]!.fields.wl, '7.5');
  // Feet-inches to 1/16": one point is 1/10 ft, so 10.001 pt is 1.0001 ft (12.0012"), shown 1'-0": 1.
  const feet: Scale = { metersPerPoint: 0.03048, unit: 'ft', feetInches: true, precision: 16, label: 'ft' };
  const imperial = { ...ctx(), scaleOf: () => feet };
  const c = markup('w1', 'length', [[0, 0], [10.001, 0]]);
  assert.equal(planLinkUpdates([room(link([{ id: 'w1', key: 'measurement' }])), c], imperial)[0]!.fields.wl, '1');
  // An area: 10 × 20 pt is 1 m × 2 m = 2 m² at two places; 10.003 pt wide is 2.0006 m², shown 2.00.
  const area = markup('a1', 'area', [[0, 0], [10.003, 0], [10.003, 20], [0, 20]]);
  assert.equal(planLinkUpdates([room(link([{ id: 'a1', key: 'measurement' }])), area], ctx())[0]!.fields.wl, '2');
});

test('a field follows a measurement that changed', () => {
  const r = room(link([{ id: 'w1', key: 'measurement' }], { value: '3' }), { wl: '3' });
  // The wall dragged out to 52 pt: 5.2 m.
  const moved = { ...wall1, points: [[0, 0], [52, 0]] as Markup['points'] };
  assert.equal(planLinkUpdates([r, moved], ctx())[0]!.fields.wl, '5.2');
});

test('a link can take another markup’s column, and links to links settle in one pass', () => {
  // The room's Wall Length comes from the walls (7.5); a second room copies the first's Wall Length.
  const r = room(link([{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }]));
  const copy = markup('copy', 'area', [[0, 0], [5, 0], [5, 5]], { fieldLinks: { wl: link([{ id: 'room', key: 'custom:wl', column: 'Wall Length' }]) } });
  const updates = planLinkUpdates([copy, r, wall1, wall2], ctx());
  assert.deepEqual(
    updates.map((u) => [u.id, u.fields.wl]),
    [['copy', '7.5'], ['room', '7.5']],
  );
});

test('a calculation column on the same markup uses the linked value', async () => {
  const { cellsFor } = await import('./listColumns');
  const r = room(link([{ id: 'w1', key: 'measurement' }]), { h: '2' });
  const [u] = planLinkUpdates([r, wall1], ctx());
  // Wall Length 3 × Height 2 = 6.
  assert.equal(cellsFor({ ...r, fields: u!.fields }, ctx())['custom:wa']!.num, 6);
});

test('a broken link, or one whose markup is missing, is left as it is', () => {
  const broken = room(link([{ id: 'w1', key: 'measurement' }], { value: '3', broken: true }), { wl: '9' });
  assert.deepEqual(planLinkUpdates([broken, wall1], ctx()), []);
  const missing = room(link([{ id: 'w1', key: 'measurement' }, { id: 'gone', key: 'measurement' }], { value: '3' }), { wl: '3' });
  assert.deepEqual(planLinkUpdates([missing, wall1], ctx()), []);
  const state = linkState(missing, 'wl', (id) => id === 'w1');
  assert.deepEqual([state?.broken, state?.missing], [true, ['gone']]);
});

test('the link keeps its columns’ current names, for a file read again', () => {
  const r = room({ column: 'Old Name', sources: [{ id: 'copy', key: 'custom:h', column: 'Old' }], value: '2', broken: true }, { wl: '2' });
  const other = markup('copy', 'area', [[0, 0], [5, 0], [5, 5]], { fields: { h: '2' } });
  const [u] = planLinkUpdates([r, other], ctx());
  assert.deepEqual(u!.fieldLinks.wl, { column: 'Wall Length', sources: [{ id: 'copy', key: 'custom:h', column: 'Height' }], value: '2', broken: true });
  // Broken: the value itself is not touched.
  assert.equal(u!.fields.wl, '2');
});

test('a link that would make a field depend on itself is refused', () => {
  const r = room(link([{ id: 'w1', key: 'measurement' }]));
  const other = markup('o', 'area', [[0, 0], [5, 0], [5, 5]], { fieldLinks: { wl: link([{ id: 'room', key: 'custom:wl' }]) } });
  const all = [r, other, wall1];
  // room.Wall Length ← o.Wall Length, which is room.Wall Length: a loop.
  assert.equal(linkLoops(all, COLUMNS, 'room', 'wl', [{ id: 'o', key: 'custom:wl' }]), true);
  // room.Wall Length ← room's Wall Area Calc = [Wall Length] × [Height]: a loop through the formula.
  assert.equal(linkLoops(all, COLUMNS, 'room', 'wl', [{ id: 'room', key: 'custom:wa' }]), true);
  // Its own area, a wall, or another markup's Height: no loop.
  assert.equal(linkLoops(all, COLUMNS, 'room', 'wl', [{ id: 'room', key: 'area' }, { id: 'w1', key: 'measurement' }, { id: 'o', key: 'custom:h' }]), false);
  assert.ok(linkProblem(all, COLUMNS, 'room', 'wl', [{ id: 'o', key: 'custom:wl' }]));
  assert.ok(linkProblem(all, COLUMNS, 'room', 'wl', []));
  assert.equal(linkProblem(all, COLUMNS, 'room', 'wl', [{ id: 'w1', key: 'measurement' }]), null);
});

// Cycles that are already in a document (read from a file, or half made by each of two people)
// never reach a fixed point: each round adds the walls again. They must be stopped and left alone.
const cyclic = (id: string, source: string): Markup =>
  markup(id, 'area', [[0, 0], [5, 0], [5, 5]], { fieldLinks: { wl: link([{ id: source, key: 'custom:wl', column: 'Wall Length' }, { id: 'w1', key: 'measurement' }]) } });

/** Applies a plan to the markups, as the store would. */
const applied = (markups: Markup[], updates: ReturnType<typeof planLinkUpdates>): Markup[] =>
  markups.map((m) => {
    const u = updates.find((x) => x.id === m.id);
    return u ? { ...m, fields: u.fields, fieldLinks: u.fieldLinks } : m;
  });

test('a field linked to itself is marked broken once, then left alone', () => {
  // wl = wl + 3 m has no solution: without the check each pass would write a larger number.
  const self = cyclic('self', 'self');
  const first = planLinkUpdates([self, wall1], ctx());
  assert.equal(first.length, 1);
  assert.equal(first[0]!.fieldLinks.wl!.broken, true);
  // Its value is not written.
  assert.deepEqual(first[0]!.fields, {});
  // A second plan of the result changes nothing: the sync stops rescheduling.
  assert.deepEqual(planLinkUpdates(applied([self, wall1], first), ctx()), []);
});

test('two markups linked to each other settle, and the links outside the loop still update', () => {
  const a = cyclic('a', 'b');
  const b = cyclic('b', 'a');
  // `tail` takes a's value (which is in the loop) and a wall; `ok` is a plain link to the wall.
  const tail = markup('tail', 'area', [[0, 0], [5, 0], [5, 5]], { fieldLinks: { wl: link([{ id: 'w2', key: 'measurement' }]) } });
  const markups = [a, b, tail, wall1, wall2];
  const first = planLinkUpdates(markups, ctx());
  const byId = new Map(first.map((u) => [u.id, u]));
  assert.equal(byId.get('a')!.fieldLinks.wl!.broken, true);
  assert.equal(byId.get('b')!.fieldLinks.wl!.broken, true);
  assert.equal(byId.get('a')!.fields.wl, undefined);
  assert.equal(byId.get('b')!.fields.wl, undefined);
  // The link outside the loop is worked out as usual: wall 2 is 4.5 m.
  assert.equal(byId.get('tail')!.fields.wl, '4.5');
  assert.deepEqual(planLinkUpdates(applied(markups, first), ctx()), []);
});

test('a link that reads from a loop is not part of it, and reads what the loop has', () => {
  const a = cyclic('a', 'b');
  const b = cyclic('b', 'a');
  const reader = markup('reader', 'area', [[0, 0], [5, 0], [5, 5]], { fieldLinks: { wl: link([{ id: 'a', key: 'custom:wl', column: 'Wall Length' }]) } });
  const first = planLinkUpdates([reader, a, b, wall1], ctx());
  const readerUpdate = first.find((u) => u.id === 'reader')!;
  // a has no value (its link is broken, nothing written), so the reader's total is 0.
  assert.equal(readerUpdate.fieldLinks.wl!.broken, undefined);
  assert.equal(readerUpdate.fields.wl, '0');
  assert.deepEqual(planLinkUpdates(applied([reader, a, b, wall1], first), ctx()), []);
});

test('a loop through a calculation column is stopped too', () => {
  // room.Wall Length ← room.Wall Area Calc = [Wall Length] × [Height], and w1 so it would grow.
  const r = markup('room', 'area', [[0, 0], [5, 0], [5, 5]], { fields: { h: '2' }, fieldLinks: { wl: link([{ id: 'room', key: 'custom:wa', column: 'Wall Area Calc' }, { id: 'w1', key: 'measurement' }]) } });
  const first = planLinkUpdates([r, wall1], ctx());
  assert.equal(first[0]!.fieldLinks.wl!.broken, true);
  assert.deepEqual(planLinkUpdates(applied([r, wall1], first), ctx()), []);
});
