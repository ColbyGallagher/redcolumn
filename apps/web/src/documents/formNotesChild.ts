/**
 * Runs one hostile script in N fields as a document-open check, in a process of its own, for
 * formNotesHostile.test.ts: the notes a request reports must stay small however much text a script makes.
 * Reads the script from stdin, writes one JSON line: how many notes, how many characters, and the peak memory.
 * NOTES_CLONE=1 also clones the result, as postMessage does when the worker answers.
 */
import { runFormJob } from './formWorker.ts';

const PRELUDE = 'function big(c, n) { return c.repeat(10000).repeat(n / c.length / 10000); }; ';

let src = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (src += d));
process.stdin.on('end', () => {
  const n = Number(process.env.NOTES_FIELDS ?? 1);
  const fields = Array.from({ length: n }, (_, k) => ({ name: 'F' + k, type: 'text' as const, value: '', scripts: { calculate: PRELUDE + src } }));
  const t0 = Date.now();
  let result = runFormJob({ op: 'check', fields, calcOrder: fields.map((f) => f.name), skip: [] });
  if (process.env.NOTES_CLONE === '1') result = structuredClone(result);
  const chars = result.notes.reduce((a, x) => a + x.text.length + x.field.length, 0);
  process.stdout.write(JSON.stringify({ count: result.notes.length, chars, last: result.notes.at(-1)?.text ?? '', ms: Date.now() - t0, rssMb: Math.round(process.resourceUsage().maxRSS / 1024) }) + '\n');
});
