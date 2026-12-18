/**
 * Runs one hostile script as a calculate script in a process of its own, for formSandboxHostile.test.ts:
 * a script that freezes the thread or exhausts its heap must be reported as a failure by the test that
 * started this process (which times it out), not take the test run with it. Reads the script from stdin,
 * writes one JSON line: the notes, the alerts and how long it took.
 */
import { FormRuntime } from './formRuntime.ts';
import { runFormJob, type FillResult } from './formWorker.ts';

const PRELUDE = 'function big(c, n) { return c.repeat(10000).repeat(n / c.length / 10000); }; ';

let src = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (src += d));
process.stdin.on('end', () => {
  // HOSTILE_FIELDS=N: N fields with the same calculate script, run as a whole request (a fill that recalculates), as the worker does it.
  const n = Number(process.env.HOSTILE_FIELDS ?? 0);
  if (n > 0) {
    const fields = Array.from({ length: n }, (_, k) => ({ name: 'F' + k, type: 'text' as const, value: '', scripts: { calculate: PRELUDE + src } }));
    const t0 = Date.now();
    const r = runFormJob({ op: 'fill', fields, calcOrder: [], skip: [], values: [], validate: false, recalc: true }) as FillResult;
    const chars = r.values.reduce((a, [, v]) => a + v.length, 0) + r.formats.reduce((a, [, f]) => a + f.text.length, 0);
    process.stdout.write(JSON.stringify({ notes: r.notes.map((x) => x.text), alerts: [], ms: Date.now() - t0, rssMb: Math.round(process.resourceUsage().maxRSS / 1024), chars, fieldsBack: r.values.length }) + '\n');
    return;
  }
  const rt = new FormRuntime([{ name: 'T', type: 'text', value: '5', scripts: { calculate: PRELUDE + src } }]);
  const t0 = Date.now();
  rt.recalculate();
  process.stdout.write(JSON.stringify({ notes: rt.notes.map((n) => n.text), alerts: rt.alerts.map((a) => a.length), ms: Date.now() - t0, rssMb: Math.round(process.resourceUsage().maxRSS / 1024) }) + '\n');
});
