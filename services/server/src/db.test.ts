import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type pg from 'pg';
import { createDb, createPool } from './db.ts';

describe('createPool / createDb error listeners', () => {
  it('absorbs idle pool errors without throwing an unhandled error event', async () => {
    const pool = createPool('postgres://user:pass@127.0.0.1:1/test');
    try {
      assert.ok(pool.listenerCount('error') > 0);
      assert.doesNotThrow(() => {
        pool.emit('error', new Error('terminating connection due to administrator command'));
      });
    } finally {
      await pool.end();
    }
  });

  it('guards removed closing clients against late socket errors', async () => {
    const handle = createDb('postgres://user:pass@127.0.0.1:1/test');
    try {
      const closingClient = new EventEmitter() as unknown as pg.PoolClient;
      // Every client a pool removes is one it connected.
      handle.pool.emit('connect', closingClient);
      handle.pool.emit('remove', closingClient);
      assert.ok(closingClient.listenerCount('error') > 0);
      assert.doesNotThrow(() => {
        closingClient.emit('error', new Error('terminating connection due to administrator command'));
      });
    } finally {
      await handle.close();
    }
  });
});
