// Compares two builds with the UI benchmark, taking turns (A, B, A, B, ...) so both see the same
// load on the machine, and prints a Markdown table: each build's median, its spread (lowest to
// highest run), and the change.
//
//   node e2e/bench/ab.mjs <dir A> <dir B> [--reps 4] [--out table.md] [--only zoom,list]
//
// The directories are builds made with `VITE_E2E=1 vite build --outDir <dir>` (relative to
// apps/web), for example the build of the commit before a change and the one after it.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args.splice(at, 2)[1] : fallback;
};
const reps = Number(opt('reps', 4));
const out = opt('out', null);
const only = opt('only', null);
const [a, b] = args;
if (!a || !b) {
  console.error('Usage: node e2e/bench/ab.mjs <dir A> <dir B> [--reps 4] [--out table.md] [--only zoom,list]');
  process.exit(1);
}

const runs = { [a]: [], [b]: [] };
const loads = [];
for (let r = 0; r < reps; r++) {
  for (const dist of r % 2 ? [b, a] : [a, b]) {
    const file = join(here, 'out', `ab-${r}-${dist.replace(/\W+/g, '_')}.json`);
    loads.push(loadavg()[0]);
    console.log(`rep ${r + 1}/${reps}: ${dist} (load ${loadavg()[0].toFixed(1)})`);
    const res = spawnSync(process.execPath, [join(here, 'ui-bench.mjs'), '--no-build', '--dist', dist, '--runs', '1', '--out', file, ...(only ? ['--only', only] : [])], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (res.status !== 0) {
      console.error(`  failed (${res.status})`);
      continue;
    }
    runs[dist].push(JSON.parse(readFileSync(file, 'utf8')).summary);
  }
}

const median = (xs) => {
  const s = [...xs].sort((p, q) => p - q);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(1));
const keys = [...new Set(Object.values(runs).flatMap((rs) => rs.flatMap((r) => Object.keys(r))))];
const lines = [
  `A: ${a}, B: ${b}. ${reps} runs each, taking turns. Load average during the runs: ${f(Math.min(...loads))} to ${f(Math.max(...loads))}.`,
  '',
  '| Measure | A median (spread) | B median (spread) | Change |',
  '|---|---|---|---|',
];
for (const k of keys) {
  const va = runs[a].map((r) => r[k]).filter((x) => x !== undefined);
  const vb = runs[b].map((r) => r[k]).filter((x) => x !== undefined);
  if (!va.length || !vb.length) continue;
  const ma = median(va);
  const mb = median(vb);
  const change = ma ? `${mb < ma ? '' : '+'}${(((mb - ma) / ma) * 100).toFixed(0)}%` : '';
  lines.push(`| ${k} | ${f(ma)} (${f(Math.min(...va))}–${f(Math.max(...va))}) | ${f(mb)} (${f(Math.min(...vb))}–${f(Math.max(...vb))}) | ${change} |`);
}
console.log(lines.join('\n'));
if (out) mkdirSync(dirname(out), { recursive: true });
if (out) writeFileSync(out, `${lines.join('\n')}\n`);
