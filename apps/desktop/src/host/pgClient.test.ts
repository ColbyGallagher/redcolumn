// With a fake server on a real port. postgres.integration.test.ts signs in to the real one.
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, test } from 'node:test';
import { fakeServer, PASSWORD, type Behaviour } from '../../test/fakeDatabase';
import { openSession } from './pgClient';

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

describe('the sign-in', () => {
  const attempt = async (behaviour: Behaviour, code: string, message?: string) => {
    const port = await freePort();
    const server = await fakeServer(port, behaviour);
    try {
      await assert.rejects(openSession(port, PASSWORD, 'postgres', 2000), (err: Error & { code: string }) => {
        assert.equal(err.code, code);
        if (message !== undefined) assert.equal(err.message, message);
        assert.ok(!err.message.includes(PASSWORD) && !err.message.includes('secret detail'));
        return true;
      });
      assert.ok(!Buffer.concat(server.received).includes(PASSWORD), 'the password was never sent');
    } finally {
      await server.close();
    }
  };

  for (const sign of ['cleartext', 'md5', 'trust', 'forged'] as const) {
    test(`refuses a server that asks for ${sign}`, () => attempt({ sign }, 'not_our_database'));
  }
  test('refuses a server with another password', () => attempt({ password: 'something-else-entirely-000' }, 'not_our_database'));

  // The nonce has to be ours with the server's part added: each half of that alone is refused.
  test('refuses a nonce that does not start with ours', () => attempt({ sign: 'foreign-nonce' }, 'not_our_database', 'not_our_database: bad challenge'));
  test('refuses a nonce the server added nothing to', () => attempt({ sign: 'same-nonce' }, 'not_our_database', 'not_our_database: bad challenge'));

  test('refuses fewer than 4096 iterations, and more than it will compute', async () => {
    for (const iterations of [1, 4095, 600_001, 9_999_999]) {
      await attempt({ iterations }, 'not_our_database', 'not_our_database: bad challenge');
    }
  });

  test('refuses a message longer than 1 MiB without waiting for it', () =>
    attempt({ sign: 'too-long' }, 'not_our_database', 'not_our_database: not the PostgreSQL protocol'));

  test('gives the whole sign-in one time limit, also from a server that keeps sending', async () => {
    const port = await freePort();
    const server = await fakeServer(port, { sign: 'trickle' });
    let guard: NodeJS.Timeout | undefined;
    try {
      const late = new Promise((_, reject) => (guard = setTimeout(() => reject(new Error('still waiting')), 5000)));
      await assert.rejects(Promise.race([openSession(port, PASSWORD, 'postgres', 500), late]), { code: 'database_unreachable' });
    } finally {
      clearTimeout(guard);
      await server.close();
    }
  });

  test('reports a server error by its code only', () => attempt({ sign: 'error' }, 'database_failed', 'database_failed: 57P03'));

  test('takes nothing else for an error code', async () => {
    for (const errorCode of ['Harbour Street', 'abc12', '57P03 secret detail', '']) {
      await attempt({ sign: 'error', errorCode }, 'database_failed', 'database_failed');
    }
  });

  test('reports nothing listening', async () => {
    await assert.rejects(openSession(await freePort(), PASSWORD, 'postgres'), { code: 'database_unreachable' });
  });
});
