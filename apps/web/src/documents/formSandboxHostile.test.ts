import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { escapeRegExp } from '@nb/i18n';
import { HostFunction, Sandbox, ScriptError, foldChar, parseScript, scriptRegExp } from './formSandbox.ts';
import { FormRuntime } from './formRuntime.ts';

/**
 * Hostile scripts: a PDF's scripts are untrusted and run when the file is opened, so each of these must
 * be stopped (with a note, never a frozen page or an exhausted heap) in well under the time it would take.
 */

const CHILD = fileURLToPath(new URL('./formHostileChild.ts', import.meta.url));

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

// --- Round 2 bypasses ---------------------------------------------------------------------------
// Each script below ran as a calculate script and hung or exhausted the heap before the fix. They run in a
// process of their own with a time limit, so a script that freezes is reported by the test and does not freeze it.

interface ChildResult {
  notes: string[];
  alerts: number[];
  ms: number;
  rssMb: number;
}

/** Runs a script in a child process: what it reports, or why it had to be given up on. */
function inChild(script: string, limitMs = 15_000, fields = 0, heapMb = 512): Promise<(ChildResult & { chars?: number; fieldsBack?: number }) | { failed: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, ...process.execArgv, CHILD], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOSTILE_FIELDS: String(fields) } });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ failed: `still running after ${limitMs} ms (frozen)` });
    }, limitMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1)!) as ChildResult);
      } catch {
        resolve({ failed: `ended without an answer (code ${code}, signal ${signal})` });
      }
    });
    child.stdin.end(script);
  });
}

const REFUSED = /stopped: .*(too long|too much|ran too long|could take too long|too deeply|not run|took too long)/;

/** Every script is stopped with a note, in good time, and without the process growing large. */
async function assertAllStopped(scripts: Record<string, string>) {
  const names = Object.keys(scripts);
  const results = await Promise.all(names.map((n) => inChild(scripts[n]!)));
  names.forEach((name, i) => {
    const r = results[i]!;
    assert.ok(!('failed' in r), `${name}: ${'failed' in r ? r.failed : ''}`);
    const ok = r as ChildResult;
    assert.ok(ok.notes.some((n) => REFUSED.test(n)), `${name} was not stopped (notes: ${JSON.stringify(ok.notes)})`);
    assert.ok(ok.ms < 3000, `${name} took ${ok.ms} ms`);
    assert.ok(ok.rssMb < 450, `${name} grew the process to ${ok.rssMb} MB`);
  });
}

const AS = '"a".repeat(99)';

test('patterns with many unanchored repeats, which the old input floor of 100 let run for ever, are stopped', async () => {
  const patterns = ['a+a+a+a+a+a+b', '^a+a+a+a+a+a+b', '.*a.*a.*a.*a.*a.*ab', 'a*a*a*a*a*a*b'];
  const scripts: Record<string, string> = {};
  for (const p of patterns) {
    scripts[`test /${p}/`] = `/${p}/.test(${AS});`;
    scripts[`split /${p}/`] = `${AS}.split(/${p}/);`;
    scripts[`replace /${p}/`] = `${AS}.replace(/${p}/, "");`;
    scripts[`match "${p}"`] = `${AS}.match("${p}");`;
    scripts[`search "${p}"`] = `${AS}.search("${p}");`;
  }
  await assertAllStopped(scripts);
});

test('a bounded repeat nested around optional parts, and chained choices that overlap, are stopped', async () => {
  await assertAllStopped({
    'nested {4} around ?': 'new RegExp("(((a?){4}){4}){4}a{20}$").test("a".repeat(25) + "!");',
    'two nested {4} groups': 'new RegExp("((a?){4}){4}((a?){4}){4}a{16}b").test("a".repeat(32));',
    'optional parts in a row': 'new RegExp("a?".repeat(30) + "a{30}").test("a".repeat(30));',
    'twenty-eight (a|aa) in a row': 'new RegExp("(?:a|aa)".repeat(28) + "b").test("a".repeat(42));',
  });
});

test('choices that are the same text once case is folded (the long s, /iu) and modifier groups are stopped', async () => {
  await assertAllStopped({
    'long s and s under /iu': 'new RegExp("(\\u017f|s)+$", "iu").test("s".repeat(28) + "!");',
    'long s and s under /i': 'new RegExp("(\\u017f|s)+$", "i").test("s".repeat(28) + "!");',
    'A and a under /i': 'new RegExp("(a|A)+$", "i").test("a".repeat(28) + "!");',
    '(?i:a|A)': 'new RegExp("(?i:a|A)+$").test("a".repeat(28) + "!");',
    '(?-i:...)': 'new RegExp("(?-i:a|A)+$", "i").test("a".repeat(28) + "!");',
    'flags that are not supported (v)': 'new RegExp("(a|b)+", "v");',
  });
});

test('a pattern that is slow on a short text is charged for it, so looping it is stopped', async () => {
  await assertAllStopped({
    'a+a+b on 583 characters, 100 times': 'var r = /a+a+b/; var s = "a".repeat(583); for (var i = 0; i < 100; i++) r.test(s);',
    'a+a+a+a+b on 99 characters, 10 times': 'var r = /a+a+a+a+b/; var s = "a".repeat(99); for (var i = 0; i < 10; i++) r.test(s);',
    'a?a?...a{30} in a loop': 'var r = new RegExp("a?".repeat(12) + "a{12}"); for (var i = 0; i < 100000; i++) r.test("a".repeat(12));',
  });
});

test('choices that overlap k ways are charged for all k, and ß and ẞ are the same letter under /iu', async () => {
  await assertAllStopped({
    '(a|aa|aaa|aaaa){16}b': 'new RegExp("^(?:a|aa|aaa|aaaa){16}b").test("a".repeat(40));',
    'eight-way (a|aa|...){16}b': 'new RegExp("^(?:a|aa|aaa|aaaa|aaaaa|aaaaaa|aaaaaaa|aaaaaaaa){16}b").test("a".repeat(60));',
    'ß and ẞ under /iu': 'new RegExp("(\u1e9e|\u00df)+$", "iu").test("\u00df".repeat(28) + "!");',
    'ẞ and ß under /i': 'new RegExp("(\u00df|\u1e9e)+$", "i").test("\u1e9e".repeat(28) + "!");',
  });
});

test('foldChar gives one representative to every character /iu treats as the same (all of the BMP)', () => {
  const bad: string[] = [];
  for (let code = 0; code < 0x10000; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const c = String.fromCharCode(code);
    const partners = new Set([c.toLowerCase(), c.toUpperCase(), c.toUpperCase().toLowerCase(), c.toLowerCase().toUpperCase()]);
    for (const p of partners) {
      if ([...p].length !== 1 || p === c) continue;
      const re = new RegExp(`^(?:${escapeRegExp(c)})$`, 'iu');
      if (re.test(p) && foldChar(c) !== foldChar(p)) bad.push(code.toString(16) + '/' + p.codePointAt(0)!.toString(16));
    }
  }
  assert.deepEqual(bad, []);
  assert.equal(foldChar('ẞ'), foldChar('ß'));
});

test('many fields that each make a huge value cannot add up to the memory of the worker: 60 x 10M characters', async () => {
  const r = await inChild('event.value = big("a", 10000000);', 20_000, 60, 256);
  assert.ok(!('failed' in r), 'failed' in r ? r.failed : '');
  const ok = r as ChildResult & { chars: number; fieldsBack: number };
  assert.ok(ok.notes.some((n) => /too much|more field data/.test(n)), JSON.stringify(ok.notes));
  assert.ok(ok.chars <= 16_000_000, `sent back ${ok.chars} characters`);
  assert.ok(ok.rssMb < 230, `grew to ${ok.rssMb} MB`);
});

test('values that are each allowed but together pass the total are cut off at the total', async () => {
  // 40 fields x 800,000 characters is 32 million: 20 fit in the 16 million stored, and a value and its display together count against 16 million sent back, so 10 come back.
  const r = await inChild('event.value = big("b", 800000);', 20_000, 40, 256);
  assert.ok(!('failed' in r), 'failed' in r ? r.failed : '');
  const ok = r as ChildResult & { chars: number; fieldsBack: number };
  assert.equal(ok.fieldsBack, 10);
  assert.ok(ok.chars <= 16_000_000);
  assert.ok(ok.notes.some((n) => /more field data/.test(n)));
});

test('a pattern longer than the cap is refused before it is compiled', () => {
  // 100,000 nested groups: compiling them is what costs, so the length has to be looked at first.
  const t0 = Date.now();
  assert.throws(() => scriptRegExp('('.repeat(100_000) + ')'.repeat(100_000), ''), /longer than 500/);
  assert.throws(() => scriptRegExp('a'.repeat(5_000_000), ''), /longer than 500/);
  assert.ok(Date.now() - t0 < 500);
});

test('everyday patterns that the first reader refused are run', () => {
  const ok: [string, boolean][] = [
    ['/^(\\d{1,3},)*\\d{3}$/.test("1,234,567")', true],
    ['/^(\\d{1,3},)+\\d{3}$/.test("12,345")', true],
    ['/^(?:\\d{1,2}\\/){2}\\d{2,4}$/.test("12/31/2026")', true],
    ['/^(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$/.test("192.168.1.250")', true],
    ['/^(?:foo|bar|baz)+$/.test("foobazbar")', true],
    ['/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)+$/.test("JanJun")', true],
    ['/^(\\d{1,3},)*\\d{3}$/.test("1,234,56")', false],
  ];
  for (const [src, want] of ok) assert.deepEqual(run(`out(${src})`), [want], src);
  // And their worst case is bounded: the same patterns on text made to fail late.
  const t0 = Date.now();
  assert.deepEqual(run('out(/^(\\d{1,3},)*\\d{3}$/.test("123," .repeat(2000) + "x"))'), [false]);
  assert.ok(Date.now() - t0 < 2000);
});

test('what is still refused is refused for a reason that is said', () => {
  for (const [source, flags, why] of [
    [grp('a+', '+') + '$', '', /repeats a repeat/],
    ['(?i:a)', '', /group form/],
    [grp('a|aa', '+') + '$', '', /repeats a repeat|more than one way/],
    ['a', 'v', /flags/],
  ] as const)
    assert.throws(() => scriptRegExp(source, flags), why, source);
});

test('lists and strings that grow in place or by apply are charged as they grow', async () => {
  await assertAllStopped({
    'push.apply': 'var b = Array(100000); var keep = []; for (var i = 0; i < 500; i++) { var a = []; a.push.apply(a, b); keep.push(a); }',
    'unshift.apply': 'var b = Array(100000); var keep = []; for (var i = 0; i < 500; i++) { var a = []; a.unshift.apply(a, b); keep.push(a); }',
    'splice.apply': 'var b = Array(100000); var keep = []; for (var i = 0; i < 500; i++) { var a = [0, 0]; b.unshift(2); b.unshift(0); a.splice.apply(a, b); keep.push(a); }',
    'length = 100000': 'var keep = []; for (var i = 0; i < 10000; i++) { var a = []; a.length = 100000; keep.push(a); }',
    'a[99999] = 1': 'var keep = []; for (var i = 0; i < 10000; i++) { var a = []; a[99999] = 1; keep.push(a); }',
    'Array.apply(null, list)': 'var b = Array(100000); var keep = []; for (var i = 0; i < 500; i++) keep.push(Array.apply(null, b));',
    'a long string joined with + and flattened by <': 'var s = big("a", 5000000); var keep = []; for (var i = 0; i < 100; i++) { var t = s + "x"; if (t < s) break; keep.push(t); }',
    'replace with $1 repeated': '"a".repeat(10000).replace(/(.+)/, "$1".repeat(5000).repeat(100));',
    'replace with $1 repeated, a group of 100': '"a".repeat(10000).replace(/(a{100})/, "$1".repeat(10000).repeat(100));',
    'replace with $<name> repeated': '"a".repeat(10000).replace(/(?<n>.+)/, "$<n>".repeat(5000).repeat(100));',
  });
});

test('a list or string made by the host or a script past the cap is refused before it is made', () => {
  assert.throws(() => run('var a = []; a.length = 1000000;'), /too long/);
  assert.throws(() => run('var a = []; a[1000000] = 1;'), /too long/);
  assert.throws(() => run('var a = []; a.length = 100000; a.push(1)'), /too long/);
  assert.deepEqual(run('var a = []; a.length = 50; a[60] = 1; a.push(2); out(a.length)'), [62]);
});

test('app.alert keeps a few messages of limited length, however many and however long a script sends', async () => {
  const r = await inChild('var s = big("a", 5000000); for (var i = 0; i < 100; i++) app.alert(s);');
  assert.ok(!('failed' in r), 'failed' in r ? r.failed : '');
  const ok = r as ChildResult;
  assert.ok(ok.alerts.length <= 20, `${ok.alerts.length} alerts kept`);
  assert.ok(ok.alerts.reduce((a, b) => a + b, 0) <= 10_000, `${ok.alerts.reduce((a, b) => a + b, 0)} characters kept`);
  assert.ok(ok.rssMb < 450, `the process grew to ${ok.rssMb} MB`);
});

test('the left-deep trees 1+1+…, a.b.c…, a[0][0]… and new new … are refused by the reader, not by a stack overflow', async () => {
  for (const [name, src] of [
    ['1+1+…', '1+'.repeat(5000) + '1'],
    ['a.b.c…', 'a' + '.b'.repeat(15000)],
    ['a[0][0]…', 'a' + '[0]'.repeat(15000)],
    ['new new …', 'new '.repeat(15000) + 'f'],
    ['a(1)(1)…', 'a' + '(1)'.repeat(15000)],
    ['a&&a&&…', 'a' + '&&a'.repeat(15000)],
  ] as const) {
    assert.throws(() => parseScript(src), (e: unknown) => e instanceof ScriptError && /too deeply/.test(e.message), name);
    const { notes } = inForm(src);
    assert.ok(notes.some((n) => /too deeply|too long/.test(n)), `${name}: ${JSON.stringify(notes)}`);
  }
  // A long but ordinary run of terms is still read.
  assert.doesNotThrow(() => parseScript('var s = ' + Array.from({ length: 200 }, (_, i) => `"p${i}"`).join(' + ') + ';'));
});

test('string.repeat is counted once, so as many as the allowance holds can be made', () => {
  // 1,500 x 10,000 = 15 million characters, under the 20 million a run may make; counted twice it was 30 million.
  assert.deepEqual(inForm('for (var i = 0; i < 1500; i++) "x".repeat(10000);').notes, []);
});
