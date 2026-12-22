import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostFunction, HostObject, MISSING, Sandbox, ScriptError, parseScript } from './formSandbox.ts';

/** Runs a script with an `out(x)` that collects values, and returns them with what was ignored. */
function run(src: string, extra: Record<string, unknown> = {}, maxSteps?: number) {
  const out: unknown[] = [];
  const globals = new Map<string, unknown>([['out', new HostFunction('out', (args) => void out.push(...args))], ...Object.entries(extra)]);
  const sb = new Sandbox(globals, { maxSteps });
  sb.run(src);
  return { out, ignored: [...sb.ignored] };
}

test('expressions: arithmetic, precedence, strings and comparisons as in JavaScript', () => {
  assert.deepEqual(run('out(1 + 2 * 3, (1 + 2) * 3, 7 % 4, 2 ** 3 ** 2, -4 / 2)').out, [7, 9, 3, 512, -2]);
  assert.deepEqual(run('out("2" + 3, "6" * "7", "10" > "9", 10 > "9", "a" < "b")').out, ['23', 42, false, true, true]);
  assert.deepEqual(run('out(1 == "1", 1 === "1", null == undefined, null === undefined, NaN == NaN)', { NaN }).out, [true, false, true, false, false]);
  assert.deepEqual(run('out(0 || "x", 1 && "y", !"", typeof "s", typeof 1, typeof undefined, typeof nope)').out, ['x', 'y', true, 'string', 'number', 'undefined', 'undefined']);
  assert.deepEqual(run('var a = 5; a += 2; a *= 3; var b = a++; out(a, b, --a, a > 20 ? "big" : "small")').out, [22, 21, 21, 'big']);
  assert.deepEqual(run('out(5 & 3, 5 | 3, 5 ^ 3, ~5, 1 << 4, -16 >> 2, -16 >>> 28)').out, [1, 7, 6, -6, 16, -4, 15]);
});

test('statements: if, loops, switch, functions, closures, try and throw', () => {
  assert.deepEqual(run('var s = 0; for (var i = 1; i <= 4; i++) { if (i == 3) continue; s += i; } out(s)').out, [7]);
  assert.deepEqual(run('var n = 0; while (true) { if (++n >= 5) break; } out(n)').out, [5]);
  assert.deepEqual(run('var n = 0; do { n++; } while (n < 3); out(n)').out, [3]);
  assert.deepEqual(run('function f(x) { switch (x) { case 1: return "one"; case 2: case 3: return "few"; default: return "many"; } } out(f(1), f(3), f(9))').out, ['one', 'few', 'many']);
  // Fall-through until break.
  assert.deepEqual(run('var r = ""; switch (2) { case 1: r += "a"; case 2: r += "b"; case 3: r += "c"; break; case 4: r += "d"; } out(r)').out, ['bc']);
  assert.deepEqual(run('function counter() { var c = 0; return function () { return ++c; }; } var k = counter(); k(); out(k())').out, [2]);
  // Declarations are known before they are reached.
  assert.deepEqual(run('out(sq(4)); function sq(x) { return x * x }').out, [16]);
  assert.deepEqual(run('try { throw "bad"; out("no") } catch (e) { out("caught " + e) } finally { out("done") }').out, ['caught bad', 'done']);
  assert.deepEqual(run('try { var o = null; o.x; } catch (e) { out(e.message.indexOf("Cannot read") === 0) }').out, [true]);
  assert.deepEqual(run('var o = { a: 1, "b c": 2 }; var keys = []; for (var k in o) keys.push(k); out(keys.join("|"), o["b c"], "a" in o)').out, ['a|b c', 2, true]);
});

test('semicolons may be left out at the ends of lines', () => {
  assert.deepEqual(run('var a = 1\nvar b = 2\nout(a + b)\n').out, [3]);
  // "return" followed by a new line returns nothing, as in JavaScript.
  assert.deepEqual(run('function f() { return\n 5 } out(f())').out, [undefined]);
});

test('strings, numbers, arrays, dates and regular expressions have their usual methods', () => {
  assert.deepEqual(run('var s = " Permit-42 "; out(s.trim().toUpperCase(), s.indexOf("42"), s.length, s.substring(1, 7), s.split("-")[1], s.charAt(1))').out, ['PERMIT-42', 8, 11, 'Permit', '42 ', 'P']);
  assert.deepEqual(run('out((1.005).toFixed(1), (255).toString(16), Number("3.5") + 1, parseInt("12px"), parseFloat("2.5e1"), isNaN("x"))', {
    Number: new HostFunction('Number', (a) => Number(a[0])),
    parseInt: new HostFunction('parseInt', (a) => parseInt(String(a[0]))),
    parseFloat: new HostFunction('parseFloat', (a) => parseFloat(String(a[0]))),
    isNaN: new HostFunction('isNaN', (a) => Number.isNaN(Number(a[0]))),
  }).out, ['1.0', 'ff', 4.5, 12, 25, true]);
  assert.deepEqual(run('var a = [3, 1, 2]; a.push(4); a.sort(); out(a.join(","), a.length, a.indexOf(2), a.slice(1, 3).join(""), a.map(function (x) { return x * 2 }).join(" "))').out, ['1,2,3,4', 4, 1, '23', '2 4 6 8']);
  assert.deepEqual(run('out(/^\\d{5}$/.test("12345"), /^\\d{5}$/.test("1234"), "a1b2".replace(/\\d/g, "#"), "x-y".split(/-/).length)').out, [true, false, 'a#b#', 2]);
  // A division is not mistaken for a regular expression.
  assert.deepEqual(run('var a = 8, b = 2, c = 2; out(a / b / c)').out, [2]);
});

test('nothing of the real JavaScript world is reachable', () => {
  // Names the host does not give are not there: reported, never run.
  const r = run('out(typeof window, typeof globalThis, typeof eval, typeof Function, typeof fetch); fetch("https://example.com"); eval("1")');
  assert.deepEqual(r.out, ['undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
  assert.deepEqual(r.ignored.sort(), ['eval()', 'fetch()']);
  // Prototype chains and constructors are refused outright.
  for (const src of ['"".constructor', '[].constructor.constructor("return 1")()', '({}).__proto__', 'out.prototype', 'var o = {}; o["__proto__"] = 1', '(function(){}).constructor']) {
    assert.throws(() => run(src), ScriptError, src);
  }
  // Methods outside the allowed lists read as missing.
  assert.deepEqual(run('out(typeof "".big, typeof [].copyWithin)').out, ['undefined', 'undefined']);
});

test('a script that never ends is stopped', () => {
  assert.throws(() => run('while (true) {}', {}, 10_000), /ran too long/);
  assert.throws(() => run('function f() { return f() } f()', {}, 10_000), /too deeply and was stopped/);
});

test('host objects: properties read and written through the host; unknown ones reported', () => {
  let stored = '';
  const field = new HostObject(
    'Field',
    (k) => (k === 'value' ? 7 : k === 'name' ? 'Qty' : MISSING),
    (k, v) => {
      if (k !== 'value') return false;
      stored = String(v);
      return true;
    },
  );
  const r = run('out(f.value * 2, f.name); f.value = "x"; f.display = 1; f.setFocus(); out(f.nope)', { f: field });
  assert.deepEqual(r.out, [14, 'Qty', undefined]);
  assert.equal(stored, 'x');
  assert.deepEqual(r.ignored.sort(), ['Field.display =', 'f.nope', 'f.setFocus()']);
});

test('syntax errors and unsupported syntax are reported, not run', () => {
  assert.throws(() => parseScript('var = 3'), /Expected a name/);
  assert.throws(() => parseScript('if (x { }'), /Expected "\)"/);
  assert.throws(() => parseScript('var f = (x) => x'), /Arrow functions/);
  assert.throws(() => parseScript('var s = `t`'), /Template strings/);
  assert.throws(() => parseScript('class A {}'), /not supported/);
  assert.throws(() => parseScript('"open'), /not closed/);
});

test("a run started by a host function shares the outer run's steps, so a loop around it still stops", () => {
  const globals = new Map<string, unknown>();
  let calls = 0;
  const sb = new Sandbox(globals, { maxSteps: 10_000 });
  globals.set(
    'again',
    new HostFunction('again', () => {
      // Ends the test rather than hanging it when the steps are not shared: 10,000 steps cannot make this many calls.
      if (++calls > 50_000) throw new Error('runaway');
      return sb.run('1 + 1');
    }),
  );
  assert.throws(() => sb.run('while (true) again()'), /ran too long/);
  assert.ok(calls < 10_000);
  // Each run still has its own result: the inner one's (2), then the outer one's.
  assert.equal(sb.run('var inner = again(); inner * 10'), 20);
});

test('a run started by a host function counts as a call, so scripts that start each other stop', () => {
  const globals = new Map<string, unknown>();
  let calls = 0;
  const sb = new Sandbox(globals, { maxSteps: 1_000_000 });
  globals.set(
    'recurse',
    new HostFunction('recurse', () => {
      if (++calls > 5_000) throw new Error('runaway');
      return sb.run('recurse()');
    }),
  );
  assert.throws(() => sb.run('recurse()'), /too deeply/);
});

test('strings and lists cannot grow past their caps, however they are built', () => {
  // 10,000 x 10,000 characters, and 10,000 doubled 12 times: both past 10 million.
  assert.throws(() => run('var s = "x".repeat(10000).repeat(10000)'), /string too long/);
  assert.throws(() => run('var s = "x".repeat(10000); for (var i = 0; i < 12; i++) s = s + s'), /string too long/);
  // 2^20 items by doubling: past the 100,000 a list may hold.
  assert.throws(() => run('var a = [1]; for (var i = 0; i < 20; i++) a = a.concat(a)'), /list too long/);
  assert.throws(() => run('var a = [1]; for (var i = 0; i < 20; i++) a.push.apply(a, a)'), /list too long/);
  // A list holding the last one twice, 18 levels deep, has 2^18 items to read as text.
  const String = new HostFunction('String', (a, _self, sb) => sb.toStr(a[0]));
  assert.throws(() => run('var a = [1]; for (var i = 0; i < 18; i++) a = [a, a]; out(String(a).length)', { String }), /list too long/);
  // A list that holds itself reads as empty there, as in JavaScript.
  assert.deepEqual(run('var a = [1, 2]; a.push(a); out(a.join("-"))').out, ['1-2-']);
});

test('work on long strings counts as steps', () => {
  // 200 searches of a 100,000-character string: 100 steps of work each (20,000), past 10,000.
  assert.throws(() => run('var s = "x".repeat(10000).repeat(10); for (var i = 0; i < 200; i++) s.indexOf("y")', {}, 10_000), /ran too long/);
  // The same loop over a short string fits (a dozen steps a turn).
  assert.doesNotThrow(() => run('var s = "x"; for (var i = 0; i < 200; i++) s.indexOf("y")', {}, 10_000));
});

test('regular expressions that repeat a repeat are refused before they can freeze the page', () => {
  // Each script is put together from pieces, so this file holds no repeat-of-a-repeat pattern itself:
  // only the scripts under test do (as /(a+)+$/, /(x*)*y/, "(a|b+)*x", ...).
  const nest = (inner: string, outer: string) => `(${inner})${outer}`;
  const scripts = [
    `/${nest('a+', '+')}$/.test("aaaa!")`,
    `var r = /${nest('x*', '*')}y/`,
    `var r = /^${nest('\\w+\\s?', '*')}$/`,
    `var r = /${nest('(ab)*c', '+')}/`,
    `var r = /${nest('\\d+', '{2,}')}/`,
    `"aaa".match("${nest('a+', '+')}b")`,
    `"aaa".search("${nest('a|b+', '*')}x")`,
  ];
  for (const src of scripts) {
    assert.throws(() => run(src), /repeats a repeat/, src);
  }
  // Ordinary patterns, including a fixed-size group repeated and an optional group, still run.
  assert.deepEqual(run('out(/^\\d{1,3}(,\\d{3})*$/.test("1,234,567"), /^(\\d+)?\\.\\d+$/.test("3.25"), /^[+*]+$/.test("*+"), /(a)\\1+/.test("aaa"))').out, [true, true, true, true]);
});
