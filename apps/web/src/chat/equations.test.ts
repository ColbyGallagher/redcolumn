import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuantityFilter, QuantityResult, QuantityTotal } from '@nb/markup/quantityLink';
import { evaluateCells, findEquations, formatValue, parseCell, type CellDef, type EqValue, type EquationContext } from './equations';

/** No takeoff: every quantity is 0 sf. */
const none: EquationContext = { total: () => ({ ok: true, value: 0, unit: 'sf', matched: 0 }) };

/** Evaluates one unnamed equation. */
function calc(source: string, ctx: EquationContext = none): EqValue {
  const { name: _, ...v } = evaluateCells([{ id: 'a', source }], ctx).get('a')!;
  return v;
}

const num = (value: number, unit: string | null = null): EqValue => ({ ok: true, value, unit });
const err = (v: EqValue) => (v.ok ? null : v.error);

test('arithmetic follows precedence: * / before + -, ^ right to left, unary minus below ^', () => {
  assert.deepEqual(calc('=12.5 * 40'), num(500));
  assert.deepEqual(calc('=2 + 3 * 4'), num(14));
  assert.deepEqual(calc('=(2 + 3) * 4'), num(20));
  assert.deepEqual(calc('=10 - 4 - 3'), num(3));
  assert.deepEqual(calc('=24 / 4 / 2'), num(3));
  // 2^(3^2) = 2^9 = 512, not (2^3)^2 = 64.
  assert.deepEqual(calc('=2 ^ 3 ^ 2'), num(512));
  // -(2^2), as a spreadsheet's power operator binds tighter than this minus.
  assert.deepEqual(calc('=-2 ^ 2'), num(-4));
  assert.deepEqual(calc('=2 ^ -1'), num(0.5));
  assert.deepEqual(calc('=--3'), num(3));
  assert.deepEqual(calc('=1.5e3 + .5'), num(1500.5));
});

test('% divides by 100 and keeps the unit', () => {
  assert.deepEqual(calc('=10%'), num(0.1));
  assert.deepEqual(calc('=200 * 15%'), num(30));
  const ctx: EquationContext = { total: () => ({ ok: true, value: 400, unit: 'sf', matched: 2 }) };
  assert.deepEqual(calc('=area() * 110%', ctx), num(440, 'sf'));
});

test('math functions', () => {
  assert.deepEqual(calc('=sum(1, 2, 3)'), num(6));
  assert.deepEqual(calc('=min(4, -1, 7)'), num(-1));
  assert.deepEqual(calc('=max(4, -1, 7)'), num(7));
  assert.deepEqual(calc('=avg(2, 4, 9)'), num(5));
  assert.deepEqual(calc('=average(1, 2)'), num(1.5));
  assert.deepEqual(calc('=round(2.345, 2)'), num(2.35));
  assert.deepEqual(calc('=round(2.5)'), num(3));
  assert.deepEqual(calc('=round(1234, -2)'), num(1200));
  assert.deepEqual(calc('=ceil(1.2) + floor(1.8) + abs(-3)'), num(2 + 1 + 3));
  assert.deepEqual(calc('=sqrt(16)'), num(4));
  assert.equal(err(calc('=sqrt(1, 2)')), 'badArgument');
  assert.equal(err(calc('=round(1.5, 0.5)')), 'badArgument');
  assert.equal(err(calc('=nope(1)')), 'unknownFunction');
  assert.equal(err(calc('=sum')), 'syntax');
});

test('syntax errors are returned, never thrown', () => {
  for (const source of ['=', '=1 +', '=(1 + 2', '=1 2', '="text"', '=1 $ 2', '=area(subject: "x)', '=1,000']) {
    const p = parseCell(source);
    assert.equal(p.expr, null, source);
    assert.equal(p.error, 'syntax', source);
    assert.equal(err(calc(source)), 'syntax', source);
  }
  assert.equal(parseCell('area = 3').error, 'syntax');
  assert.equal(parseCell('=area(height: "x")').error, 'badArgument');
  assert.equal(parseCell('=area(subject: 3)').error, 'badArgument');
});

test('parseCell reads names and references, ignoring case for references', () => {
  assert.deepEqual(parseCell('total = 1 + 2').name, 'total');
  assert.deepEqual(parseCell('Tax = Total * 0.08').refs, ['total']);
  assert.equal(parseCell('= total * 0.08').name, null);
  assert.deepEqual(parseCell('= total * 0.08').refs, ['total']);
  assert.equal(parseCell('x == 1').error, 'syntax');
  assert.deepEqual(parseCell('sub = a + b * a').refs, ['a', 'b']);
});

test('quantity functions pass the filter and total to the context', () => {
  const calls: { filter: QuantityFilter; total: QuantityTotal }[] = [];
  const ctx: EquationContext = {
    total(filter, total) {
      calls.push({ filter, total });
      return { ok: true, value: 100, unit: 'sf', matched: 3 };
    },
  };
  assert.deepEqual(calc('=area(subject: "5/8 GWB") * 1.1', ctx), num(110.00000000000001, 'sf'));
  assert.deepEqual(calls.at(-1), { filter: { subjects: ['5/8 GWB'] }, total: 'area' });
  calc(`=length(subject: "A \\"B\\"", subjects: ['C', 'it\\'s'], layer: ["L1", "L2"], color: "#ff0000", author: "Sam", status: "Accepted", space: "Room 1", pages: "1-3", page: 5)`, ctx);
  assert.deepEqual(calls.at(-1), {
    filter: { subjects: ['A "B"', 'C', "it's"], layers: ['L1', 'L2'], colors: ['#ff0000'], authors: ['Sam'], statuses: ['Accepted'], spaces: ['Room 1'], pages: '1-3, 5' },
    total: 'length',
  });
  calc('=count()', ctx);
  assert.deepEqual(calls.at(-1), { filter: {}, total: 'count' });
  calc('=WallArea(label: "W1")', ctx);
  assert.deepEqual(calls.at(-1), { filter: { labels: ['W1'] }, total: 'wallArea' });
  calc('=custom("Hours", layer: "A")', ctx);
  assert.deepEqual(calls.at(-1), { filter: { layers: ['A'] }, total: 'custom:Hours' });
  for (const fn of ['perimeter', 'volume', 'markups', 'cost'] as const) {
    calc(`=${fn}()`, ctx);
    assert.deepEqual(calls.at(-1), { filter: {}, total: fn });
  }
});

test('quantity errors come from Quantity Link', () => {
  const failing = (error: 'mixedUnits' | 'badPages'): EquationContext => ({ total: (): QuantityResult => ({ ok: false, error, units: ['sf', 'm²'] }) });
  assert.equal(err(calc('=area()', failing('mixedUnits'))), 'mixedUnits');
  assert.equal(err(calc('=area(pages: "x")', failing('badPages'))), 'badPages');
});

test('units carry through + - * / and functions', () => {
  const ctx: EquationContext = {
    total: (_f, total) => (total === 'area' ? { ok: true, value: 50, unit: 'sf', matched: 1 } : total === 'length' ? { ok: true, value: 20, unit: 'ft', matched: 1 } : { ok: true, value: 4, unit: '', matched: 4 }),
  };
  assert.deepEqual(calc('=area() + area()', ctx), num(100, 'sf'));
  assert.deepEqual(calc('=area() + 5', ctx), num(55, 'sf'));
  assert.equal(err(calc('=area() + length()', ctx)), 'mixedUnits');
  assert.equal(err(calc('=area() - length()', ctx)), 'mixedUnits');
  assert.deepEqual(calc('=area() * 2', ctx), num(100, 'sf'));
  assert.deepEqual(calc('=area() / 2', ctx), num(25, 'sf'));
  // A ratio of two quantities has no unit.
  assert.deepEqual(calc('=area() / length()', ctx), num(2.5));
  assert.deepEqual(calc('=area() * length()', ctx), num(1000));
  // A count has no unit (an empty unit from Quantity Link).
  assert.deepEqual(calc('=count() * 3', ctx), num(12));
  assert.deepEqual(calc('=-area()', ctx), num(-50, 'sf'));
  assert.deepEqual(calc('=max(area(), 70)', ctx), num(70, 'sf'));
  assert.equal(err(calc('=sum(area(), length())', ctx)), 'mixedUnits');
  assert.deepEqual(calc('=round(area() / 3, 1)', ctx), num(16.7, 'sf'));
  assert.deepEqual(calc('=sqrt(area() * 2)', ctx), num(10));
  assert.deepEqual(calc('=area() ^ 1', ctx), num(50));
});

test('named cells reference each other and update when the takeoff changes', () => {
  let area = 200;
  const ctx: EquationContext = { total: () => ({ ok: true, value: area, unit: 'sf', matched: 1 }) };
  const cells: CellDef[] = [
    { id: 'c1', source: 'total = area(subject: "5/8 GWB") * 1.5' },
    { id: 'c2', source: 'tax = TOTAL * 0.1' },
    { id: 'c3', source: '=total + tax' },
  ];
  let out = evaluateCells(cells, ctx);
  assert.deepEqual(out.get('c1'), { ok: true, value: 300, unit: 'sf', name: 'total' });
  assert.deepEqual(out.get('c2'), { ok: true, value: 30, unit: 'sf', name: 'tax' });
  assert.deepEqual(out.get('c3'), { ok: true, value: 330, unit: 'sf', name: null });
  area = 100;
  out = evaluateCells(cells, ctx);
  assert.equal((out.get('c3') as { value: number }).value, 165);
  // Order does not matter: a cell may read one written after it.
  out = evaluateCells([...cells].reverse(), ctx);
  assert.equal((out.get('c3') as { value: number }).value, 165);
});

test('cycles, unknown names and errors upstream', () => {
  const out = evaluateCells(
    [
      { id: 'a', source: 'a = b + 1' },
      { id: 'b', source: 'b = a * 2' },
      { id: 'self', source: 's = s + 1' },
      { id: 'reads', source: '=a + 1' },
      { id: 'unknown', source: '=missing * 2' },
      { id: 'zero', source: 'z = 1 / (2 - 2)' },
      { id: 'afterZero', source: '=z + 1' },
      { id: 'big', source: '=10 ^ 400' },
    ],
    none,
  );
  assert.equal(err(out.get('a')!), 'cycle');
  assert.equal(err(out.get('b')!), 'cycle');
  assert.equal(err(out.get('self')!), 'cycle');
  assert.equal(err(out.get('reads')!), 'dependsOnError');
  assert.equal(err(out.get('unknown')!), 'unknownName');
  assert.equal(err(out.get('zero')!), 'divideByZero');
  assert.equal(err(out.get('afterZero')!), 'dependsOnError');
  assert.equal(err(out.get('big')!), 'notANumber');
});

test('a name defined twice: references read the last one, and both still evaluate', () => {
  const out = evaluateCells(
    [
      { id: '1', source: 'x = 2' },
      { id: '2', source: '=x * 10' },
      { id: '3', source: 'X = 5' },
    ],
    none,
  );
  assert.deepEqual(out.get('1'), { ok: true, value: 2, unit: null, name: 'x' });
  assert.deepEqual(out.get('2'), { ok: true, value: 50, unit: null, name: null });
  assert.deepEqual(out.get('3'), { ok: true, value: 5, unit: null, name: 'X' });
});

test('formatValue groups digits, keeps at most 2 decimals and adds the unit', () => {
  assert.equal(formatValue(num(1234.5, 'sf'), 'en-US'), '1,234.5 sf');
  assert.equal(formatValue(num(2 / 3), 'en-US'), '0.67');
  assert.equal(formatValue(num(12, null), 'en-US'), '12');
  assert.equal(formatValue(num(-0), 'en-US'), '0');
  assert.equal(formatValue(num(1234.5, 'sf'), 'de-DE'), '1.234,5 sf');
  assert.equal(formatValue({ ok: false, error: 'cycle' }), '#cycle');
});

test('findEquations finds calc blocks and inline code, not other code blocks', () => {
  const text = ['Totals:', '```calc', 'total = 12.5 * 40', '', '  tax = total * 0.08  ', '```', 'Inline `=total * 2` and `net = total - tax` but not `x = 3` or `npm i`.', '```js', 'const y = `=1 + 1`;', '```', 'Last `=1+1`'].join('\n');
  const spans = findEquations(text);
  assert.deepEqual(
    spans.map((s) => [s.source, s.block]),
    [
      ['total = 12.5 * 40', true],
      ['tax = total * 0.08', true],
      ['=total * 2', false],
      ['net = total - tax', false],
      ['=1+1', false],
    ],
  );
  // Offsets point at the text: the line for a block, the backticks for inline code.
  for (const s of spans) assert.equal(text.slice(s.start, s.end), s.block ? s.source : `\`${s.source}\``);
});

test('findEquations: an unclosed calc fence runs to the end, ~~~ fences work', () => {
  assert.deepEqual(
    findEquations('```equations\na = 1\nb = a + 1').map((s) => s.source),
    ['a = 1', 'b = a + 1'],
  );
  assert.deepEqual(
    findEquations('~~~equation\n=2*3\n~~~\n`=4`').map((s) => s.source),
    ['=2*3', '=4'],
  );
  assert.deepEqual(findEquations('~~~\n`=4`\n~~~'), []);
});
