import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { check } from './check-unsafe.mjs';
import * as nodeSafe from './lib/safe-node.mjs';
import * as desktopSafe from '../apps/desktop/src/safe.ts';
import { escapeRegExp as i18nEscape } from '../packages/i18n/src/escapeRegExp.ts';
import { escapeRegExp as sheetsEscape } from '../packages/sheets/src/escapeRegExp.ts';

/** The rules (and lines) of the unmarked findings in `src`, scanned as file `file`. */
async function rules(src, file = 'x.ts') {
  const { findings } = await check(file, src);
  return findings.map((f) => `${f.rule}:${f.line}`);
}

/** Each rule: code that must be found, and code that looks alike but must not be. */
const CASES = {
  tmp: {
    found: [
      "import os from 'node:os';\nconst d = os.tmpdir();",
      "import { tmpdir } from 'node:os';\nconst d = tmpdir();",
      "const f = '/tmp/out.pdf';",
      'const f = `/tmp/${name}.pdf`;',
    ],
    clean: ['// os.tmpdir() is banned', "const s = 'call os.tmpdir() for a folder';", "const f = '/files/tmp/out.pdf';", "const f = 'C:/tmpdir';"],
  },
  regexp: {
    found: [
      'const re = new RegExp(name);',
      'const re = new RegExp(`^${name}$`);',
      "const re = RegExp('^' + name);",
      'const re = new RegExp(`^${name.replace(/x/g, "")}$`);',
      'function escapeRegExp(s) { return s; }',
      "const re = new RegExp(whole ? `^${escapeRegExp(q)}$` : q);",
      'const re = new RegExp(`^${a ?? escapeRegExp(b)}`);',
    ],
    clean: [
      "const re = new RegExp('^a+$', 'g');",
      'const re = new RegExp(`^${escapeRegExp(name)}$`, "i");',
      "const re = new RegExp('^' + escapeRegExp(name) + '$');",
      'const re = new RegExp(/a+/.source + "b");',
      "const PART = '[a-z]+';\nconst re = new RegExp(`^${PART}(?:\\\\.${PART})*$`);",
      'const re = new RegExp(`^\\\\s{0,${indent.length + 4}}`);',
      "const re = new RegExp(`\\\\b(${words.map(escapeRegExp).join('|')})\\\\b`);",
      "const re = new RegExp(whole ? `^${escapeRegExp(q)}$` : escapeRegExp(q), 'i');",
      "const re = new RegExp(`^${escapeRegExp(a) ?? '.*'}`);",
      '// new RegExp(name) in a comment',
      "const s = 'new RegExp(name)';",
    ],
  },
  html: {
    found: ['el.innerHTML = text;', 'el.outerHTML += text;', "el.insertAdjacentHTML('beforeend', text);", 'document.write(text);', 'const x = <div dangerouslySetInnerHTML={{ __html: t }} />;', 'frame.srcdoc = page;'],
    clean: ['const h = el.innerHTML;', 'if (el.innerHTML === "") go();', 'el.textContent = text;', "stream.write('x');", '// el.innerHTML = text'],
  },
  exec: {
    found: [
      "import { exec } from 'node:child_process';\nexec(cmd);",
      "import cp from 'child_process';\ncp.execSync(cmd);",
      "const { execSync: run } = require('node:child_process');\nrun(cmd);",
      "import { spawn } from 'node:child_process';\nspawn('ls', [], { shell: true });",
      "import { spawn } from 'node:child_process';\nconst shell = true;\nspawn('ls', [], { shell });",
    ],
    clean: [
      "const m = /a(b)/.exec('ab');",
      "import { execFile } from 'node:child_process';\nexecFile('ls', ['-l']);",
      "import { spawn } from 'node:child_process';\nspawn('ls', [], { shell: false });",
      "const theme = { shell: 'dark' };",
      "function exec(s) { return s; }\nexec('x');",
    ],
  },
  eval: {
    found: ['eval(code);', "const f = new Function('a', body);", "const f = Function('return 1');"],
    clean: ["page.$eval('a', (e) => e);", 'page.evaluate(() => 1);', "const s = 'eval(code)';", 'const f = new MyFunction();'],
  },
  decompress: {
    found: [
      "import { inflateSync } from 'node:zlib';\ninflateSync(buf);",
      "import zlib from 'zlib';\nzlib.gunzip(buf, done);",
      "const s = new DecompressionStream('deflate');",
      "import { decodePDFRawStream } from 'pdf-lib';\ndecodePDFRawStream(s).decode();",
      "import { inflate } from 'pako';",
    ],
    clean: [
      "import { inflateSync } from 'node:zlib';\ninflateSync(buf, { maxOutputLength: 1 << 20 });",
      'function inflate(rect) { return rect; }\ninflate(r);',
      "import { deflateSync } from 'node:zlib';\ndeflateSync(buf);",
      "const s = 'new DecompressionStream()';",
    ],
  },
};

for (const [rule, { found, clean }] of Object.entries(CASES)) {
  test(`${rule}: each unsafe use is found`, async () => {
    for (const src of found) {
      const got = await rules(src, 'x.tsx');
      assert.ok(got.some((r) => r.startsWith(`${rule}:`)), `${JSON.stringify(src)} gave ${JSON.stringify(got)}`);
    }
  });
  test(`${rule}: lookalikes (comments, strings, safe forms) are not`, async () => {
    for (const src of clean) assert.deepEqual(await rules(src, 'x.tsx'), [], src);
  });
}

test('a call split across lines is found at its first line', async () => {
  assert.deepEqual(await rules('const a = 1;\nconst re = new RegExp(\n  name,\n  "g",\n);'), ['regexp:2']);
  assert.deepEqual(await rules("import os from 'node:os';\nconst d = os\n  .tmpdir();"), ['tmp:2']);
});

test('the safe helper files themselves may do the raw thing', async () => {
  assert.deepEqual(await rules("import { tmpdir } from 'node:os';\ntmpdir();", 'scripts/lib/safe-node.mjs'), []);
  assert.deepEqual(await rules("import { tmpdir } from 'node:os';\ntmpdir();", 'scripts/other.mjs'), ['tmp:2']);
});

test('a marker with a reason, on the line or the line above, makes an exception', async () => {
  const same = await check('x.ts', 'el.innerHTML = fixed; // unsafe-ok: a fixed string with no data in it');
  assert.deepEqual([same.findings.length, same.exceptions.map((e) => e.reason)], [0, ['a fixed string with no data in it']]);
  const above = await check('x.ts', '// unsafe-ok: a fixed string\nel.innerHTML = fixed;');
  assert.deepEqual([above.findings.length, above.exceptions.length, above.problems.length], [0, 1, 0]);
  const twoAbove = await check('x.ts', '// unsafe-ok: too far away\n\nel.innerHTML = fixed;');
  assert.deepEqual([twoAbove.findings.length, twoAbove.problems.length], [1, 1]);
});

test('a marker without a reason does not excuse anything, and is reported', async () => {
  const r = await check('x.ts', 'el.innerHTML = fixed; // unsafe-ok:');
  assert.equal(r.findings.length, 1);
  assert.deepEqual(r.problems.map((p) => p.message), ['unsafe-ok marker without a reason']);
});

test('a marker that covers no finding is reported, and so is one inside a string', async () => {
  const r = await check('x.ts', '// unsafe-ok: nothing here\nconst a = 1;');
  assert.deepEqual(r.problems.map((p) => p.message), ['unsafe-ok marker that covers no finding: remove it']);
  const s = await check('x.ts', "el.innerHTML = t; const note = '// unsafe-ok: in a string';");
  assert.deepEqual([s.findings.length, s.exceptions.length], [1, 0]);
});

const SPECIAL = '.*+?^${}()|[]\\';
const copies = { node: nodeSafe.escapeRegExp, desktop: desktopSafe.escapeRegExp, i18n: i18nEscape, sheets: sheetsEscape };

for (const [where, escapeRegExp] of Object.entries(copies)) {
  test(`escapeRegExp (${where}) makes every special character match only itself`, () => {
    for (const ch of SPECIAL) {
      const re = new RegExp(`^${escapeRegExp(ch)}$`);
      assert.ok(re.test(ch), `${ch} matches itself`);
      assert.ok(!re.test(`x${ch}`) && !re.test(''), `${ch} matches nothing else`);
    }
    const all = `a${SPECIAL}b ${SPECIAL}`;
    assert.ok(new RegExp(`^${escapeRegExp(all)}$`).test(all));
    assert.ok(new RegExp(`^${escapeRegExp(all)}$`, 'u').test(all), 'also valid with the u flag');
    assert.equal(escapeRegExp('plain words 123'), 'plain words 123');
  });
}

test('every copy of escapeRegExp gives the same result', () => {
  const text = `${SPECIAL} -/ é`;
  const results = new Set(Object.values(copies).map((f) => f(text)));
  assert.equal(results.size, 1);
});

for (const [where, safe] of Object.entries({ node: nodeSafe, desktop: desktopSafe })) {
  test(`makeTempDir (${where}) makes a new private folder each time, and removeTempDir deletes it`, () => {
    const a = safe.makeTempDir('nb-test-');
    const b = safe.makeTempDir('nb-test-');
    try {
      assert.notEqual(a, b);
      assert.ok(statSync(a).isDirectory());
      if (process.platform !== 'win32') assert.equal(statSync(a).mode & 0o777, 0o700);
    } finally {
      safe.removeTempDir(a);
      safe.removeTempDir(b);
    }
    assert.throws(() => statSync(a));
    safe.removeTempDir(a); // already gone: no error
    assert.throws(() => safe.makeTempDir('../escape-'), /prefix is a name/);
  });
}
