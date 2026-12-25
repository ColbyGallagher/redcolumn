import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pipeLog } from './pipeLog.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

describe('the log pipe', () => {
  it('writes in order, drops what would wait beyond its limit, and takes a closed end quietly', async () => {
    const dir = makeTempDir('rc-pipelog-');
    try {
      const fd = openSync(join(dir, 'log'), 'w');
      const log = pipeLog(fd, 10);
      log.write('one\n');
      // Waits behind the first, and fills the limit but for two characters.
      log.write('1234567\n');
      log.write('dropped\n');
      log.write('2\n');
      assert.equal(await log.flush(5000), true);
      assert.equal(readFileSync(join(dir, 'log'), 'utf8'), 'one\n1234567\n2\n');
      closeSync(fd);
      log.write('lost\n');
      assert.equal(await log.flush(5000), true);
      log.write('lost\n');
    } finally {
      removeTempDir(dir);
    }
  });
});
