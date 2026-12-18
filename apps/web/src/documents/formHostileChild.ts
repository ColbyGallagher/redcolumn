/**
 * Runs one hostile script as a calculate script in a process of its own, for formSandboxHostile.test.ts:
 * a script that freezes the thread or exhausts its heap must be reported as a failure by the test that
 * started this process (which times it out), not take the test run with it. Reads the script from stdin,
 * writes one JSON line: the notes, the alerts and how long it took.
 */
import { FormRuntime } from './formRuntime.ts';

const PRELUDE = 'function big(c, n) { return c.repeat(10000).repeat(n / c.length / 10000); }; ';

let src = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (src += d));
process.stdin.on('end', () => {
  const rt = new FormRuntime([{ name: 'T', type: 'text', value: '5', scripts: { calculate: PRELUDE + src } }]);
  const t0 = Date.now();
  rt.recalculate();
  process.stdout.write(JSON.stringify({ notes: rt.notes.map((n) => n.text), alerts: rt.alerts.map((a) => a.length), ms: Date.now() - t0, rssMb: Math.round(process.resourceUsage().maxRSS / 1024) }) + '\n');
});
