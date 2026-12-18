import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostFunction, Sandbox, ScriptError, scriptRegExp } from './formSandbox.ts';
import { FormRuntime } from './formRuntime.ts';

/**
 * Hostile scripts: a PDF's scripts are untrusted and run when the file is opened, so each of these must
 * be stopped (with a note, never a frozen page or an exhausted heap) in well under the time it would take.
 */

/** A string of `n` characters of `c` (`repeat` makes at most 10,000 copies at once). */
const PRELUDE = 'function big(c, n) { return c.repeat(10000).repeat(n / c.length / 10000); }; ';

function run(src: string, maxSteps?: number) {
  const out: unknown[] = [];
  const globals = new Map<string, unknown>([['out', new HostFunction('out', (args) => void out.push(...args))]]);
  const sb = new Sandbox(globals, { maxSteps });
  sb.run(PRELUDE + src);
  return out;
}

/** Runs `script` as a calculate script of one field; returns what stopped it, if anything, and how long it took. */
function inForm(script: string) {
  const rt = new FormRuntime([{ name: 'T', type: 'text', value: '5', scripts: { calculate: PRELUDE + script } }]);
  const t0 = Date.now();
  rt.recalculate();
  return { notes: rt.notes.map((n) => n.text), ms: Date.now() - t0 };
}

const STOPPED = /stopped: .*(too long|too much|ran too long|could take too long|too deeply)/;

// A list holding the last one twice, 22 levels deep: 4 million items when read as text.
const DAG = 'var a = [1]; for (var i = 0; i < 22; i++) a = [a, a];';

test('a list nested in itself many times over is stopped wherever it is turned into text, not just in join', () => {
  const uses = [
    'var o = {}; o[a] = 1;',
    'var o = {}; delete o[a];',
    'getField(a);',
    'AFMakeNumber(a);',
    'util.printf("%s", a);',
    'util.printf("%d", a);',
    'event.value = a; AFNumber_Format(2, 0, 0, 0, "", true);',
    'event.value = a; AFPercent_Format(2, 0, true);',
    'event.value = a; AFDate_FormatEx("yyyy");',
    'event.value = a; AFSpecial_Format(0);',
    'AFRange_Validate(true, 0, true, 10); event.value = a; AFRange_Validate(true, 0, true, 10);',
    'Math.max(a, 1);',
    'util.printd(a, new Date());',
    'util.printx(a, "x");',
    'app.alert(a);',
    'String(a);',
    'parseInt(a);',
    'var s = "" + a;',
    'var b = a < 1;',
    'var b = a == "x";',
    'a.join("-");',
    'a.sort();',
  ];
  for (const use of uses) {
    const { notes, ms } = inForm(`${DAG} ${use}`);
    assert.ok(notes.some((n) => STOPPED.test(n)), `${use} was not stopped (notes: ${JSON.stringify(notes)})`);
    assert.ok(ms < 3000, `${use} took ${ms} ms`);
  }
});

test('a list that holds itself still reads as empty there, and an ordinary list as text', () => {
  const { notes } = inForm('var a = [1, 2]; a.push(a); var o = {}; o[a] = 1; AFMakeNumber([3]); util.printf("%s", [1, [2, 3]]);');
  assert.deepEqual(notes, []);
});

/** Pieces put together so this file holds no repeat-of-a-repeat pattern itself (they are in the scripts under test). */
const grp = (inner: string, outer: string) => `(${inner})${outer}`;

test('regular expressions that can take exponential time are refused up front', () => {
  const bad = [
    `${grp('a+', '+')}$`,
    `${grp('a|a', '*')}$`,
    `${grp('.*a', '{20}')}`,
    `${grp('a+', '{20}')}$`,
    `${grp('a{1,2}', '{20}')}$`,
    `${grp('a|aa', '+')}$`,
    `${grp('a?', '{20}')}a{20}`,
    `${grp('a|ab|abc', '*')}$`,
    `${grp('[ab]|a', '+')}$`,
    `${grp('\\w|\\d', '+')}$`,
    `${grp('(a|b)|b', '*')}x`,
    `${grp('a*b|b', '+')}$`,
    `${grp('a{1,100}', '{1,100}')}$`,
    'a{1,1000}',
    'a{2000}',
    'a'.repeat(600),
  ];
  const input = 'a'.repeat(30) + '!';
  for (const source of bad) {
    const t0 = Date.now();
    assert.throws(() => run(`/${source}/.test("${input}")`), ScriptError, source);
    assert.throws(() => run(`new RegExp("${source.replace(/\\/g, '\\\\')}").test("${input}")`), ScriptError, source);
    assert.throws(() => run(`"${input}".match("${source.replace(/\\/g, '\\\\')}")`), ScriptError, source);
    assert.ok(Date.now() - t0 < 2000, source);
  }
  // Two repeats of a repeat that JavaScript itself refuses to read.
  assert.throws(() => run('/a{1,1000}{1,1000}/'), ScriptError);
  assert.throws(() => scriptRegExp('a{1,1000}{1,1000}', ''), ScriptError);
});

test('ordinary patterns forms use still run', () => {
  const src = [
    '/^\\d{1,3}(,\\d{3})*$/.test("1,234,567")',
    '/^(\\d+)?\\.\\d+$/.test("3.25")',
    '/^\\(?\\d{3}\\)?[- ]?\\d{3}[- ]?\\d{4}$/.test("(555) 123-4567")',
    '/^(\\d{3}-?){2}\\d{4}$/.test("555-123-4567")',
    '/^(Jan|Feb|Mar)[a-z]*$/.test("March")',
    '/^(?:Jan|Feb|Mar)+$/.test("JanFeb")',
    '/^[A-Z]{2}\\d{1,10}$/.test("AB12345")',
    '/^\\s*(\\d+)\\s*,\\s*(\\d+)\\s*$/.test("1, 2")',
    '"a1b2".replace(/\\d/g, "#")',
    '"x-y".split(/-/).length',
    '/^[\\w.+-]+@[\\w-]+\\.[\\w.]+$/.test("a.b@c.org")',
    '/x/.test(big("y", 5000000))',
  ];
  assert.deepEqual(
    src.map((s) => run(`out(${s})`)[0]),
    [true, true, true, true, true, true, true, true, 'a#b#', 2, true, false],
  );
});

test('a pattern with several repeats is only run on text short enough for it to finish', () => {
  // Quadratic on 'aaa...' (every start scans to the end): refused on a million characters, run on a short one.
  assert.throws(() => run('/a*b/.test(big("a", 1000000))'), /too long|too much/);
  assert.throws(() => run('big("a", 1000000).replace(/a*b/g, "")'), /too long|too much/);
  assert.throws(() => run('/a*a*a*b/.exec("a".repeat(5000))'), /too long|too much/);
  assert.throws(() => run('big("a", 1000000).split(/a*b/)'), /too long|too much/);
  assert.deepEqual(run('out(/a*b/.test("a".repeat(500) + "b"), /a*a*a*b/.test("aaab"))'), [true, true]);
  // A pattern with no repeat at all takes the whole string cap.
  assert.deepEqual(run('out(big("ab", 500000).replace(/b/g, "").length)'), [250000]);
});

test('running a pattern over text is charged as work', () => {
  // 100 tests of a 1,000,000-character string: 1,000 steps of work each, past 20,000 steps.
  assert.throws(() => run('var s = big("x", 1000000); var r = /y/; for (var i = 0; i < 100; i++) r.test(s)', 20_000), /ran too long/);
  assert.throws(() => run('var s = big("x", 1000000); var r = /y/; for (var i = 0; i < 100; i++) r.exec(s)', 20_000), /ran too long/);
  assert.throws(() => run('var s = big("x", 1000000); for (var i = 0; i < 100; i++) s.replace(/y/, "")', 20_000), /ran too long/);
});

test('lists and strings are charged before they are made, so retaining them runs out of room', () => {
  for (const make of ['Array(100000)', 'new Array(100000)']) {
    const { notes, ms } = inForm(`var keep = []; for (var i = 0; i < 500; i++) keep.push(${make});`);
    assert.ok(notes.some((n) => STOPPED.test(n)), `${make} was not stopped (notes: ${JSON.stringify(notes)})`);
    assert.ok(ms < 3000, `${make} took ${ms} ms`);
  }
  // A for..of over a long string is charged as work and does not copy the string first.
  assert.throws(() => run('var s = big("x", 5000000); for (var c of s) break;', 1_000), /ran too long/);
  assert.deepEqual(run('var n = 0; for (var c of "héllo") n++; out(n)'), [5]);
  // The work counts even though the loop stops at once.
  assert.deepEqual(run('var s = big("x", 5000000); for (var c of s) break; out(1)'), [1]);
  assert.deepEqual(inForm('var a = Array(3); var b = Array(2, 3); if (a.length != 3 || b.length != 2 || a[0] !== undefined) throw "wrong";').notes, []);
});

test('util.printf, printd and printx are charged before they build their text', () => {
  const many = (call: string) => `for (var i = 0; i < 30; i++) ${call};`;
  for (const call of ['util.printf("%10000000s", "a")', 'util.printd(big("mmmm", 2000000), new Date())', 'util.printx(big("9", 9000000), "1")', 'util.printf("%9999999d", 1)']) {
    const { notes, ms } = inForm(many(call));
    assert.ok(notes.some((n) => STOPPED.test(n)), `${call} was not stopped (notes: ${JSON.stringify(notes)})`);
    assert.ok(ms < 3000, `${call} took ${ms} ms`);
  }
  assert.deepEqual(inForm('util.printf("%5s|%05d|%.2f", "a", 42, 3.14159); util.printd("yyyy", new Date()); util.printx("999", "123");').notes, []);
});

test('replace, split, concat and list concat are refused on their sizes before the result is made', () => {
  // 100,000 characters each replaced by 1,000: 100 million characters.
  assert.throws(() => run('big("a", 100000).replace(/a/g, "b".repeat(1000))'), /too long/);
  assert.throws(() => run('big("a", 100000).replace(/a/g, "$&$&$&$&$&$&$&$&$&$&$&$&")'), /too long/);
  assert.throws(() => run('big("a", 5000000).split("")'), /too long/);
  assert.throws(() => run('var s = big("x", 6000000); s.concat(s, s)'), /too long/);
  assert.throws(() => run('var a = []; for (var i = 0; i < 60000; i++) a.push(i); a.concat(a, a)'), /too long/);
  assert.deepEqual(run('out("a-b".replace(/-/g, "$&$&"), "a,b".split(",").length, "x".concat("y", 1), [1].concat([2], 3).length)'), ['a--b', 2, 'xy1', 3]);
});

test('script text nested thousands deep is refused, not a stack overflow', () => {
  const sb = new Sandbox(new Map());
  assert.throws(() => sb.run('('.repeat(15000) + '1' + ')'.repeat(15000)), ScriptError);
  assert.throws(() => sb.run('['.repeat(15000) + ']'.repeat(15000)), ScriptError);
  assert.throws(() => sb.run('-'.repeat(15000) + '1'), ScriptError);
  assert.throws(() => sb.run('{'.repeat(15000) + '}'.repeat(15000)), ScriptError);
  assert.throws(() => sb.run('if (1) '.repeat(15000) + '1;'), ScriptError);
  assert.throws(() => sb.run('f(' .repeat(15000) + ')'.repeat(15000)), ScriptError);
  assert.doesNotThrow(() => sb.run('(((((1)))))'));
});

test('a list has only the methods the sandbox gives it, not Object.prototype ones', () => {
  assert.deepEqual(run('out(typeof [].valueOf, typeof [].hasOwnProperty, typeof [].isPrototypeOf, typeof [].push)'), ['undefined', 'undefined', 'undefined', 'function']);
});
