#!/usr/bin/env node
// The whole compatibility check: the fixtures and matrix (packages/markup/test/compat/run.ts), and,
// for a PDF of your own, every page as Chrome and redcolumn show it (e2e/visual/compat.report.ts),
// in one HTML report.
//
//   pnpm compat [file.pdf] [--out <folder>]
//
//   REDCOLUMN_COMPAT_PDF     the PDF, if not given as an argument. It stays on your machine.
//   REDCOLUMN_COMPAT_REPORT  the report folder, if not --out. Default: a new folder in the system
//                            temp folder. It must be outside the repository.
//
// REDCOLUMN_COMPAT_DIR, REVU_SETTINGS_DIR and REDCOLUMN_PYTHON are as run.ts describes them. With a
// PDF it needs Google Chrome and Playwright's Chromium.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { flag, root, show } from './lib/cli.mjs';
import { makeTempDir, removeTempDir } from './lib/safe-node.mjs';

const args = process.argv.slice(2).filter((a) => a !== '--');
const outFlag = flag(args, '--out', true);
// pnpm runs the script at the repository root; paths are meant from where the command was typed.
const from = process.env.INIT_CWD ?? process.cwd();
if (args.length > 1) {
  console.error(`Give one PDF at a time, not ${args.length} arguments: ${args.join(' ')}`);
  process.exit(1);
}
const given = args[0] ?? process.env.REDCOLUMN_COMPAT_PDF;
const pdf = given ? resolve(from, given) : null;
const asked = outFlag ?? process.env.REDCOLUMN_COMPAT_REPORT;
const out = asked ? resolve(from, asked) : makeTempDir('redcolumn-compat-report-');

const inRepo = relative(root, out);
if (inRepo !== '..' && !inRepo.startsWith(`..${sep}`) && !isAbsolute(inRepo)) {
  console.error(`The report folder must be outside the repository: it holds pictures of your PDF.\n  ${out}`);
  process.exit(1);
}
if (pdf && !existsSync(pdf)) {
  console.error(`Test PDF not found: ${pdf}`);
  process.exit(1);
}
mkdirSync(out, { recursive: true });
// Results of an earlier run must not pass for this one's.
for (const f of ['report.html', 'matrix.html', 'compat-results.json', 'compatibility.md']) rmSync(join(out, f), { force: true });

const env = { ...process.env, REDCOLUMN_COMPAT_OUT: out };
if (pdf) env.REDCOLUMN_COMPAT_PDF = pdf;
else delete env.REDCOLUMN_COMPAT_PDF;

// Both steps write copies of the PDF. They go in this folder, which is removed here: a step that
// times out, crashes or is stopped with Ctrl+C cannot clean up after itself.
const work = makeTempDir('rc-compat-');
// With a handler, Ctrl+C stops the step that is running and leaves this script to remove the folder.
let stopped = false;
process.on('SIGINT', () => {
  stopped = true;
});
const matrixFile = join(out, 'matrix.html');
let failed;
try {
  failed = show('pnpm', ['--filter', '@nb/markup', 'compat'], { env: { ...env, TEMP: work, TMP: work, TMPDIR: work } }) !== 0;
  // A step holds the event loop, so a Ctrl+C sent during it is only delivered once the loop turns.
  await new Promise((done) => setTimeout(done, 100));
  if (pdf && !stopped) failed = show('pnpm', ['--filter', '@nb/e2e', 'exec', 'playwright', 'test', '--config', 'visual/compat.config.ts'], { env: { ...env, REDCOLUMN_COMPAT_WORK: work } }) !== 0 || failed;
} finally {
  removeTempDir(work);
}
if (stopped) {
  console.log('Stopped.');
  process.exit(130);
}
if (!pdf) {
  const { reportHtml } = await import('../e2e/visual/compatPages.ts');
  writeFileSync(join(out, 'report.html'), reportHtml({ pages: [], markups: [], chromeVersion: null, matrix: existsSync(matrixFile) ? readFileSync(matrixFile, 'utf8') : null }));
  console.log('NOT RUN: the visual comparison (no test PDF: give one as an argument or in REDCOLUMN_COMPAT_PDF)');
}

// A fixture that threw is a failure of the check; how alike the pictures look is for a person to judge.
const resultsFile = join(out, 'compat-results.json');
const errors = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')).fixtures.filter((f) => f.status === 'error') : [];
for (const e of errors) console.log(`ERROR: fixture ${e.id}: ${e.reason}`);
if (existsSync(join(out, 'report.html'))) console.log(`report: ${join(out, 'report.html')}`);
process.exit(failed || errors.length ? 1 : 0);
