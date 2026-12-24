import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { makeTempDir, removeTempDir } from '../../../../scripts/lib/safe-node.mjs';

test('the full copies of a checked PDF are removed, even when the comparison fails', async () => {
  const temp = makeTempDir('rc-run-test-');
  const own = join(temp, 'tmp');
  mkdirSync(own);
  const saved = { ...process.env };
  try {
    // os.tmpdir() is read on each call, and compare.py's Python when run.ts is imported.
    Object.assign(process.env, { TEMP: own, TMP: own, TMPDIR: own, REDCOLUMN_PYTHON: join(temp, 'no-python') });
    // run.ts needs the compat loader for pdf-core's `?url` import.
    await import('./hooks.mjs');
    const { pdfRun } = await import('./run.ts');
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    await assert.rejects(async () => pdfRun('own.pdf', await doc.save()), /did not run/);
    assert.deepEqual(readdirSync(own), []);
  } finally {
    for (const key of ['TEMP', 'TMP', 'TMPDIR', 'REDCOLUMN_PYTHON'])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    removeTempDir(temp);
  }
});
