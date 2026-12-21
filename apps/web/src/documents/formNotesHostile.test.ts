import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FormRuntime, NOTES_CHARS, NOTES_MAX } from './formRuntime.ts';

/**
 * The notes a request reports (what the scripts did not do, and why) are built from text a script makes, and a
 * document's scripts run when it is opened. However much text a script makes, the notes stay small. Each case
 * runs in a process with a 256 MB heap and a time limit: on the code before the cap they ran out of memory (exit 134).
 * The peak-memory bound is loose (macOS runners start a larger process); the heap limit is what the old code broke.
 */
const CHILD = fileURLToPath(new URL('./formNotesChild.ts', import.meta.url));

interface Reported {
  count: number;
  chars: number;
  last: string;
  ms: number;
  rssMb: number;
}

function inChild(script: string, fields: number, clone: boolean, limitMs = 30_000): Promise<Reported | { failed: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--max-old-space-size=256', ...process.execArgv, CHILD], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NOTES_FIELDS: String(fields), NOTES_CLONE: clone ? '1' : '0' },
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ failed: `still running after ${limitMs} ms` });
    }, limitMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1)!) as Reported);
      } catch {
        resolve({ failed: `ended without an answer (code ${code}, signal ${signal})` });
      }
    });
    child.stdin.end(script);
  });
}

async function assertSmall(name: string, script: string, fields: number, clone: boolean) {
  const r = await inChild(script, fields, clone);
  assert.ok(!('failed' in r), `${name}: ${'failed' in r ? r.failed : ''}`);
  assert.ok(r.count <= NOTES_MAX, `${name}: ${r.count} notes`);
  assert.ok(r.chars <= NOTES_CHARS + 5000, `${name}: ${r.chars} characters of notes`);
  assert.ok(r.rssMb < 400, `${name} grew the process to ${r.rssMb} MB`);
  return r;
}

test('60 fields that throw a 10M-character string do not fill the heap with notes', async () => {
  await assertSmall('throw', 'throw big("\u4e00", 10000000);', 60, true);
});

test('60 fields that read a 10M-character property of null (the error names it) do not fill the heap', async () => {
  await assertSmall('null[key]', 'var u = null; u[big("\u4e00", 10000000)];', 60, true);
});

test('40 fields that touch 180 different 100k-character names of the host do not fill the heap', async () => {
  await assertSmall('app[key]', 'var s = big("\u4e00", 100000); for (var i = 0; i < 180; i++) app[s + i];', 40, false);
});

test('a note is cut short, and past the caps the rest is only counted', () => {
  const fields = Array.from({ length: 300 }, (_, k) => ({ name: 'F' + k, type: 'text' as const, value: '', scripts: { calculate: 'throw "x".repeat(5000) + ' + k + ';' } }));
  const rt = new FormRuntime(fields);
  const notes = rt.check();
  assert.ok(notes.length <= NOTES_MAX, `${notes.length} notes`);
  assert.ok(notes.every((n) => n.text.length < 300), 'every text is short');
  assert.ok(notes.reduce((a, n) => a + n.text.length, 0) <= NOTES_CHARS + 100);
  assert.equal(notes.at(-1)!.text, `... ${300 - (notes.length - 1)} more`);
  // The first ones are kept whole, in order.
  assert.equal(notes[0]!.field, 'F0');
});

test('a few notes are reported as they are, with no count', () => {
  const rt = new FormRuntime([{ name: 'A', type: 'text', value: '', scripts: { calculate: 'throw "no";' } }]);
  assert.deepEqual(rt.check().map((n) => n.text), ['stopped: The script stopped with an error: no']);
});
