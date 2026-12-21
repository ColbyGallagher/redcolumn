import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileFormCalc, fcRound, fcString, parseFormCalc, runFormCalc, FcError, type FcHost, type FcStatic, type FcValue, type RefPart } from './formCalc.ts';
import { FormRuntime } from './formRuntime.ts';

/** A tiny form: named values, some repeated (Row[0..2].Amount), for references to read and write. */
function host(values: Record<string, FcValue | FcValue[]>) {
  const store = new Map(Object.entries(values));
  const objs = (name: string, index: number | '*' | null) => {
    const v = store.get(name);
    if (v === undefined) return [];
    const n = Array.isArray(v) ? v.length : 1;
    const all = Array.from({ length: n }, (_, i) => ({ name, i }));
    return index === '*' ? all : all.slice(index ?? 0, (index ?? 0) + 1);
  };
  const h: FcHost & { store: typeof store } = {
    store,
    lookup: (name, index) => objs(name, index),
    child: (obj, name, index) => {
      const o = obj as { name: string };
      return store.has(`${o.name}.${name}`) ? objs(`${o.name}.${name}`, index) : null;
    },
    get: (obj, prop) => (prop === 'rawValue' ? h.value(obj) : null),
    set: (obj, _prop, value) => {
      const o = obj as { name: string; i: number };
      const v = store.get(o.name);
      if (Array.isArray(v)) v[o.i] = value;
      else store.set(o.name, value);
    },
    value: (obj) => {
      const o = obj as { name: string; i: number };
      const v = store.get(o.name);
      return Array.isArray(v) ? (v[o.i] ?? null) : (v ?? null);
    },
    call: () => null,
  };
  return h;
}

const run = (src: string, values: Record<string, FcValue | FcValue[]> = {}) => runFormCalc(src, host(values));

test('arithmetic follows the usual precedence; null counts as 0 unless both sides are null', () => {
  assert.equal(run('1 + 2 * 3'), 7);
  assert.equal(run('(1 + 2) * 3'), 9);
  assert.equal(run('10 - 4 - 3'), 3); // left to right: (10 - 4) - 3
  assert.equal(run('7 / 2'), 3.5);
  assert.equal(run('-2 * -3'), 6);
  assert.equal(run('5 + null + 3'), 8);
  assert.equal(run('null + null'), null);
  assert.equal(run('"12.5" + 1'), 13.5); // text that reads as a number is that number
  assert.equal(run('"abc" + 1'), 1); // otherwise 0
  assert.equal(run('1 / 0'), 0); // dividing by zero gives 0 (the FormCalc User Reference's value), not an error
});

test('comparisons and logic give 1 or 0; nulls equal only each other', () => {
  assert.equal(run('3 > 2'), 1);
  assert.equal(run('3 lt 2'), 0);
  assert.equal(run('2 <= 2 and 1 <> 2'), 1);
  assert.equal(run('"abc" == "abc"'), 1);
  assert.equal(run('"10" == 10'), 1);
  assert.equal(run('null == null'), 1);
  assert.equal(run('0 == null'), 0);
  assert.equal(run('0 | 1'), 1);
  assert.equal(run('1 & 0'), 0);
  assert.equal(run('not 0'), 1);
  assert.equal(run('not null'), 1);
});

test('the value of a script is its last expression; var and assignment', () => {
  assert.equal(run('var a = 2\nvar b = a * 5\nb + 1'), 11);
  assert.equal(run('var x = 1 x = x + 4 x'), 5);
  // ; and // start comments.
  assert.equal(run('var t = 3 ; this is a comment\n// so is this\nt * t'), 9);
});

test('if, elseif and else pick a branch; the value is the branch\'s last expression', () => {
  const grade = (n: number) => run(`var s = ${n}\nif (s >= 90) then "A" elseif (s >= 80) then "B" else "C" endif`);
  assert.equal(grade(95), 'A');
  assert.equal(grade(85), 'B');
  assert.equal(grade(10), 'C');
  assert.equal(run('if (0) then 5 endif'), null);
  assert.equal(run('1 + if (1) then 2 else 3 endif'), 3);
});

test('loops: while, for upto/downto with a step, foreach, break and continue', () => {
  // 1 + 2 + ... + 10 = 55
  assert.equal(run('var s = 0 for i = 1 upto 10 do s = s + i endfor s'), 55);
  // 10, 7, 4, 1: 22
  assert.equal(run('var s = 0 for i = 10 downto 1 step 3 do s = s + i endfor s'), 22);
  assert.equal(run('var n = 1 while (n < 100) do n = n * 2 endwhile n'), 128);
  // 1 + 2 + 4 (3 skipped, stops at 5)
  assert.equal(run('var s = 0 foreach v in (1, 2, 3, 4, 5) do if (v == 3) then continue endif if (v == 5) then break endif s = s + v endfor s'), 7);
  assert.equal(run('func Twice(x) do x * 2 endfunc Twice(21)'), 42);
});

test('aggregates skip nulls; a[*] spreads into them', () => {
  const rows = { Amount: [10, null, 2.5, 7.5] };
  assert.equal(run('Sum(Amount[*])', rows), 20);
  assert.equal(run('Count(Amount[*])', rows), 3);
  // (10 + 2.5 + 7.5) / 3
  assert.equal(run('Avg(Amount[*])', rows), 20 / 3);
  assert.equal(run('Max(Amount[*], 11)', rows), 11);
  assert.equal(run('Min(Amount[*])', rows), 2.5);
  assert.equal(run('Sum(null, null)'), null);
  assert.equal(run('Count(null)'), 0);
  // Amount alone is the first instance.
  assert.equal(run('Amount + Amount[2]', rows), 12.5);
});

test('number functions: Abs, Round (half away from zero), Floor, Ceil, Mod', () => {
  assert.equal(run('Abs(-4.5)'), 4.5);
  assert.equal(run('Round(12.345, 2)'), 12.35);
  assert.equal(run('Round(-2.5)'), -3);
  assert.equal(run('Round(1.005, 2)'), 1.01);
  assert.equal(run('Floor(2.7) + Ceil(2.1)'), 5);
  assert.equal(run('Mod(17, 5)'), 2);
  assert.equal(run('Abs(null)'), null);
  assert.equal(fcRound(0.125, 2), 0.13);
});

test('text functions: Concat, Left, Right, Len, Upper, Substr, Replace, At, Str', () => {
  assert.equal(run('Concat("Lot ", 12, "-", "B")'), 'Lot 12-B');
  assert.equal(run('Concat(null, null)'), null);
  assert.equal(run('Left("Permit", 3)'), 'Per');
  assert.equal(run('Right("Permit", 3)'), 'mit');
  assert.equal(run('Len("Permit")'), 6);
  assert.equal(run('Len(null)'), 0);
  assert.equal(run('Upper("ab") + 0'), 0);
  assert.equal(run('Upper("ab")'), 'AB');
  assert.equal(run('Substr("ABCDEFG", 3, 2)'), 'CD');
  assert.equal(run('Replace("a-b-c", "-", "/")'), 'a/b/c');
  assert.equal(run('At("permit", "mit")'), 4);
  assert.equal(run('Str(3.14159, 6, 2)'), '  3.14');
  assert.equal(run('HasValue("  ") + HasValue("x")'), 1);
  assert.equal(run('Oneof(3, 1, 2, 3)'), 1);
  assert.equal(run('Within(5, 1, 10)'), 1);
  assert.equal(run('Choose(2, "a", "b", "c")'), 'b');
});

test('references: a.b children, assignment to a field, properties', () => {
  const h = host({ Qty: 3, Price: 4.5, Line: null, 'Line.Note': 'x' });
  assert.equal(runFormCalc('Line = Qty * Price', h), 13.5);
  assert.equal(h.store.get('Line'), 13.5);
  assert.equal(runFormCalc('Qty.rawValue + 1', h), 4);
  assert.equal(runFormCalc('Line.Note', h), 'x');
});

test('numbers as text: no float noise, up to 11 decimals', () => {
  assert.equal(fcString(0.1 + 0.2), '0.3');
  assert.equal(fcString(12), '12');
  assert.equal(fcString(null), '');
});

test('syntax errors are reported with where they are', () => {
  assert.throws(() => parseFormCalc('if (1) then 2'), /Unexpected end of script/);
  assert.throws(() => parseFormCalc('1 +'), /Expected a value/);
  assert.throws(() => parseFormCalc('"abc'), /not closed/);
});

/** Compiles against fields named after the reference, as a converted form's would be. */
function compile(src: string, fields: Record<string, number>) {
  return compileFormCalc(src, (parts: RefPart[]): FcStatic | null => {
    const p = parts.filter((x) => x.name !== 'rawValue');
    const name = p.map((x) => x.name).join('.');
    const n = fields[name];
    if (n === undefined) return null;
    const idx = p.at(-1)!.index;
    const all = Array.from({ length: n }, (_, i) => (i ? `${name}[${i}]` : name));
    const at = idx && idx !== '*' && idx.k === 'num' ? idx.v : 0;
    const pick = idx === '*' ? all : [all[at]!];
    return { read: pick.map((f) => `__fv(${JSON.stringify(f)})`), write: `getField(${JSON.stringify(pick[0])}).value=__v===null?"":__v;` };
  });
}

/** Runs compiled JavaScript as a calculate script, with the field values given. */
function runCompiled(js: string, values: Record<string, string>) {
  const reader = 'function __fv(n){var f=getField(n);if(!f)return null;var v=f.value;return v===""?null:v;}\n';
  const fields = [...Object.entries(values).map(([name, value]) => ({ name, type: 'text', value, scripts: {} })), { name: 'Total', type: 'text', value: '', scripts: { calculate: reader + js } }];
  const rt = new FormRuntime(fields);
  rt.recalculate();
  assert.deepEqual(rt.notes, []);
  return rt.values;
}

test('the FormCalc User Reference examples: Max/Min skip text, Choose, Substr past the end', () => {
  // FormCalc User Reference (Max, Min): text that is not a number is left out; a set of only text is 0.
  assert.equal(run('Max("abc", 15, "Tony Blue")'), 15);
  assert.equal(run('Min("abc", 15, "Tony Blue")'), 15);
  assert.equal(run('Max("abc")'), 0);
  assert.equal(run('Min("abc")'), 0);
  assert.equal(run('Min(null)'), null);
  // Choose: n rounds down; out of range gives ""; a null n gives null.
  assert.equal(run('Choose(20/3, "A", "B", "C", "D", "E", "F", "G", "H")'), 'F');
  assert.equal(run('Choose(9, "A", "B")'), '');
  assert.equal(run('Choose(null, "A", "B")'), null);
  // Substr: a start past the end is the last character; a start under 1 is the first.
  assert.equal(run('Substr("21 Waterloo St.", 4, 5)'), 'Water');
  assert.equal(run('Substr("ABC", 9, 2)'), 'C');
  assert.equal(run('Substr("ABC", 0, 2)'), 'AB');
  // Mod keeps the dividend's sign; Round(8.9897, "abc") is 9; Str's width and asterisks.
  assert.equal(run('Mod(64, -3)'), 1);
  assert.equal(run('Mod(-13, 3)'), -1);
  assert.equal(run('Round(8.9897, "abc")'), 9);
  assert.equal(run('Str(31.2345, 4, 2)'), '****');
  assert.equal(run('Str(234.458, 4)'), ' 234');
  // Unary minus of null is null; not null is true.
  assert.equal(run('-(null)'), null);
  assert.equal(run('not null'), 1);
  // Compiled: Max over rows that hold text skips the text, the same way.
  const js = compile('Min(Amount[*])', { Amount: 3 })!;
  assert.equal(runCompiled(js, { Amount: 'abc', 'Amount[1]': '7', 'Amount[2]': '4' }).get('Total'), '4');
});

test('compiled to Acrobat JavaScript, a total recalculates the same way', () => {
  const js = compile('Sum(Amount[*]) * (1 + Rate)', { Amount: 3, Rate: 1 })!;
  assert.ok(js);
  // (10 + 0 + 2.5) * 1.08 = 13.5; the empty row is skipped.
  assert.equal(runCompiled(js, { Amount: '10', 'Amount[1]': '', 'Amount[2]': '2.5', Rate: '0.08' }).get('Total'), '13.5');
  const branch = compile('if (Count(Amount[*]) > 1) then Concat("rows: ", Count(Amount[*])) else "one" endif', { Amount: 2 })!;
  assert.equal(runCompiled(branch, { Amount: '1', 'Amount[1]': '2' }).get('Total'), 'rows: 2');
  assert.equal(runCompiled(branch, { Amount: '1', 'Amount[1]': '' }).get('Total'), 'one');
  const loop = compile('var s = 0 for i = 1 upto 4 do s = s + i * Rate endfor Round(s, 1)', { Rate: 1 })!;
  // (1 + 2 + 3 + 4) * 0.25 = 2.5
  assert.equal(runCompiled(loop, { Rate: '0.25' }).get('Total'), '2.5');
  // Something the compiler does not cover (a method call, an unknown name) gives no script.
  assert.equal(compile('xfa.host.messageBox("hi")', {}), null);
  assert.equal(compile('Unknown + 1', {}), null);
});

test('only the built-in functions are functions: names an object has of its own are not', () => {
  for (const src of ['Constructor()', '__proto__()']) assert.throws(() => run(src), (e: unknown) => e instanceof FcError && /not supported/.test(e.message), src);
});

test('a string longer than ten million characters is refused, however it is made', () => {
  assert.throws(() => run('Space(20000000)'), (e: unknown) => e instanceof FcError && /too long/.test(e.message));
  // 1,000 doubled 15 times is 32,768,000 characters.
  assert.throws(() => run('var s = Space(1000) var i = 0 while (i < 15) do s = Concat(s, s) i = i + 1 endwhile Len(s)'), (e: unknown) => e instanceof FcError && /too long/.test(e.message));
  assert.equal(run('Len(Concat(Space(3), "ab"))'), 5);
});

test('dividing by zero gives 0, the value the FormCalc User Reference names, both run and compiled', () => {
  // 10 / 0 is 0 (not an error that leaves the field's old value); 0 / 0 too; null / null stays null.
  assert.equal(run('10 / 0'), 0);
  assert.equal(run('0 / 0'), 0);
  assert.equal(run('Amount / 0'.replace('Amount', '7')), 0);
  assert.equal(run('null / null'), null);
  assert.equal(run('5 + 10 / 0'), 5);
  // Compiled: a total over a zero quantity reads 0.
  const js = compile('Cost / Qty', { Cost: 1, Qty: 1 })!;
  assert.equal(runCompiled(js, { Cost: '12', Qty: '0' }).get('Total'), '0');
  assert.equal(runCompiled(js, { Cost: '12', Qty: '4' }).get('Total'), '3');
});

// --- Hostile scripts: scripts come from PDFs that may be built to hang or crash the reader -------

const fcError = (src: string, values: Record<string, FcValue | FcValue[]> = {}) => assert.throws(() => run(src, values), FcError);
/** How long `f` takes, in milliseconds. */
const timed = (f: () => void) => {
  const t = Date.now();
  f();
  return Date.now() - t;
};

test('a script over the length cap, or with too many tokens, is refused', () => {
  assert.throws(() => parseFormCalc('1 + '.repeat(60_000)), FcError);
  assert.throws(() => parseFormCalc('1'.repeat(200_001)), FcError);
  assert.throws(() => parseFormCalc(Array(50_001).fill('1').join(' ')), FcError);
});

test('deeply nested scripts are an FcError, not a stack overflow', () => {
  fcError('('.repeat(5000) + '1' + ')'.repeat(5000));
  fcError('-'.repeat(5000) + '1');
  fcError('not '.repeat(5000) + '1');
  fcError('if (1) then '.repeat(2000) + '1' + ' endif'.repeat(2000));
  fcError('Abs('.repeat(3000) + '1' + ')'.repeat(3000));
  // Nesting inside the cap still works.
  assert.equal(run('('.repeat(30) + '7' + ')'.repeat(30)), 7);
});

test('truncated scripts and strings are syntax errors', () => {
  for (const src of ['"abc', 'if (1) then 2', 'while (1) do', 'func f(x) do x', 'Sum(1,', 'a[', '"' + String.fromCharCode(92) + 'u12','for i = 1 upto', '..']) fcError(src);
});

test('loops that do nothing still run out of steps', () => {
  fcError('for i = 1 upto 1000000000 do endfor');
  fcError('while (1) do endwhile');
  fcError('for i = 0 upto 1e308 step 0.0000001 do endfor');
});

test('functions that call each other without end stop', () => {
  fcError('func f(x) do f(x) endfunc f(1)');
  fcError('func f(x) do Abs(Abs(Abs(f(x)))) endfunc f(1)');
});

test('long text that is almost a number, or ends in a space run, is handled in linear time', () => {
  const digits = '1'.repeat(300_000);
  assert.ok(timed(() => assert.equal(run(`Val + 1`, { Val: `${digits}x` }), 1)) < 2000);
  const spaces = ' '.repeat(300_000);
  assert.ok(timed(() => assert.equal(run('Len(Rtrim(Val))', { Val: `${spaces}x${spaces}` }), 300_001)) < 2000);
  assert.ok(timed(() => assert.equal(run('Len(Ltrim(Val))', { Val: `${spaces}x${spaces}` }), 300_001)) < 2000);
});

test('functions refuse to make a string past the cap before making it', () => {
  fcError('Replace(Space(5000000), " ", Space(5000000))');
  fcError('Concat(Space(6000000), Space(6000000))');
  fcError('Stuff(Space(9000000), 1, 0, Space(9000000))');
  fcError('Space(100000000)');
  fcError('Str(1, 100000000)');
  assert.equal(run('Replace("a-b-c", "-", "+")'), 'a+b+c');
  assert.equal(run('Replace("abc", "", "+")'), 'abc'); // nothing to find: the text as it was
});

test('Max and Min take any number of values', () => {
  const rows = Array.from({ length: 200_000 }, (_, i) => i);
  assert.equal(run('Max(A[*])', { A: rows }), 199_999);
  assert.equal(run('Min(A[*])', { A: rows }), 0);
});

test('a name that is not a JavaScript name is not compiled', () => {
  assert.equal(compileFormCalc('var !x = 1\n!x', () => null), null);
  assert.ok(compileFormCalc('var x = 1\nx + 2', () => null));
});

test('compiled helpers trim without a quadratic regular expression', () => {
  const code = compileFormCalc('Sum(A[*])', (parts) => ({ read: [`this.getField("${parts[0]!.name}").value`], write: null }))!;
  assert.ok(!code.includes('\s+$'));
});
