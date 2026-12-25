import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { testCipher } from '../../test/test-cipher';
import { makeTempDir, removeTempDir } from '../safe';
import { createHostParts } from './parts';

test('only a postmaster.pid that is not there means that no process is named', async () => {
  const root = makeTempDir('redcolumn-parts-');
  try {
    const parts = createHostParts({ localAppData: root, nodePath: process.execPath, hostDir: root, cipher: testCipher, fetch: async () => new Response() });
    const file = path.join(parts.paths.pgdata, 'postmaster.pid');
    assert.equal(await parts.postmasterPid(), null);
    await fs.mkdir(parts.paths.pgdata, { recursive: true });
    assert.equal(await parts.postmasterPid(), null);
    // This process, which was started long after the time the file gives.
    await fs.writeFile(file, `${process.pid}\n${parts.paths.pgdata}\n1000\n`);
    assert.equal(await parts.postmasterPid(), process.pid);
    assert.equal(await parts.checkPostmaster(process.pid), 'no');
    // There, and not to be read.
    await fs.rm(file);
    await fs.mkdir(file);
    await assert.rejects(parts.postmasterPid(), { code: 'files_failed' });
  } finally {
    removeTempDir(root);
  }
});
