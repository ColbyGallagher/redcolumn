#!/usr/bin/env node
// Works out the e2e shard weights in .github/workflows/ci.yml, so the shards take about as long as
// each other. Playwright gives each shard a run of consecutive tests, as many as its weight says
// (PWTEST_SHARD_WEIGHTS); this picks the cuts from how long each test took in CI.
//
//   gh run view <run id> --log > run.log        (a run where every shard passed, with the 3D specs)
//   node scripts/e2e-shard-weights.mjs run.log [more.log ...]
//
// Run it again when one shard is clearly slower than the rest.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './lib/cli.mjs';

/** A test's line in Playwright's list reporter, without its line and column, which move. */
const LINE = /\[web\] › (\S+?):\d+:\d+ › (.*?)(?: \(([\d.]+)(ms|s|m)\))?\s*$/;
const SECONDS = { ms: 0.001, s: 1, m: 60 };
/** What names a test in both: CI's log writes specs/x.spec.ts (or specs\\x.spec.ts), --list writes x.spec.ts. */
export const testKey = (parts) => `${parts[1].replaceAll('\\', '/').replace(/^specs\//, '')} › ${parts[2]}`;

/** Seconds each test took, averaged over the logs. A skipped test took none. */
export function durations(logs) {
  const seen = new Map();
  for (const line of logs.join('\n').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /\s([✓✘-])\s+\d+ /.exec(line);
    const parts = match && LINE.exec(line);
    if (!parts) continue;
    const key = testKey(parts);
    const took = match[1] === '-' ? 0 : Number(parts[3] ?? 0) * (SECONDS[parts[4]] ?? 0);
    seen.set(key, [...(seen.get(key) ?? []), took]);
  }
  return new Map([...seen].map(([key, all]) => [key, all.reduce((a, b) => a + b, 0) / all.length]));
}

/** How many tests go in each of `shards` consecutive runs, so that the slowest run is as quick as it can be. */
export function weights(times, shards) {
  const cut = (limit) => {
    const counts = [0];
    let sum = 0;
    for (const time of times) {
      if (sum + time > limit && sum > 0) {
        counts.push(0);
        sum = 0;
      }
      sum += time;
      counts[counts.length - 1]++;
    }
    return counts;
  };
  let low = 0;
  let high = times.reduce((a, b) => a + b, 0);
  while (high - low > 0.5) {
    const middle = (low + high) / 2;
    if (cut(middle).length > shards) low = middle;
    else high = middle;
  }
  const counts = cut(high);
  while (counts.length < shards) counts.push(0);
  return counts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const took = durations(process.argv.slice(2).map((file) => readFileSync(file, 'utf8')));
  if (took.size === 0) throw new Error('No test timings found: pass the log of a CI run (gh run view <id> --log).');
  const known = [...took.values()].sort((a, b) => a - b);
  const usual = known[Math.floor(known.length / 2)];
  const e2e = join(fileURLToPath(new URL('..', import.meta.url)), 'e2e');
  for (const skip3d of ['0', '1']) {
    const listed = run('pnpm', ['exec', 'playwright', 'test', '--project=web', '--list'], {
      cwd: e2e,
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, E2E_SKIP_3D: skip3d },
    });
    const tests = String(listed.stdout)
      .split(/\r?\n/)
      .map((line) => LINE.exec(line))
      .filter(Boolean)
      .map(testKey);
    const untimed = tests.filter((test) => !took.has(test)).length;
    // Weights from guesses would be no better than equal shards.
    if (tests.length === 0 || untimed > tests.length / 10) throw new Error(`${untimed} of ${tests.length} tests have no timing in these logs.`);
    const times = tests.map((test) => took.get(test) ?? usual);
    const counts = weights(times, 4);
    let from = 0;
    const minutes = counts.map((count) => (times.slice(from, (from += count)).reduce((a, b) => a + b, 0) / 60).toFixed(1));
    // Two workers share each shard's tests.
    console.log(`${skip3d === '1' ? 'without 3D' : 'with 3D   '}  ${counts.join(':')}  (test minutes per shard: ${minutes.join(', ')}; ${times.length} tests, ${untimed} with no timing)`);
  }
}
