import assert from 'node:assert/strict';
import { test } from 'node:test';
import type http from 'node:http';
import { clientAddress, SessionRateLimiter } from './rateLimit.ts';

test('one address may start a burst of sessions, then one more each time the allowance comes back', () => {
  let now = 0;
  const limit = new SessionRateLimiter({ burst: 3, perHour: 6, now: () => now });
  // Three at once; the fourth waits for one start, 3600 / 6 = 600 seconds.
  assert.deepEqual([1, 2, 3, 4].map(() => limit.take('192.0.2.1')), [0, 0, 0, 600]);
  // Another address has its own bucket.
  assert.equal(limit.take('192.0.2.2'), 0);
  now = 599_000;
  assert.equal(limit.take('192.0.2.1'), 1);
  now = 600_000;
  assert.equal(limit.take('192.0.2.1'), 0);
  // Much later the bucket is full again, never fuller than the burst.
  now = 100 * 3_600_000;
  assert.deepEqual([1, 2, 3, 4].map(() => limit.take('192.0.2.1')), [0, 0, 0, 600]);
  // A burst of 0 turns the limit off.
  const off = new SessionRateLimiter({ burst: 0, perHour: 0 });
  assert.deepEqual([1, 2, 3].map(() => off.take('192.0.2.1')), [0, 0, 0]);
});

test('the limiter remembers a bounded number of addresses, forgetting the least recently used', () => {
  const limit = new SessionRateLimiter({ burst: 1, perHour: 1, maxClients: 2, now: () => 0 });
  assert.equal(limit.take('192.0.2.1'), 0);
  assert.equal(limit.take('192.0.2.2'), 0);
  assert.equal(limit.take('192.0.2.1'), 3600);
  // A third address pushes out .2 (used least recently), not .1, which stays limited.
  assert.equal(limit.take('192.0.2.3'), 0);
  assert.equal(limit.size, 2);
  assert.equal(limit.take('192.0.2.1'), 3600);
  assert.equal(limit.take('192.0.2.2'), 0);
});

test('requests count against their address: IPv4 in IPv6 as IPv4, IPv6 by its /64, a proxy’s address only when trusted', () => {
  const req = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} }) as unknown as http.IncomingMessage;
  assert.equal(clientAddress(req('::ffff:192.0.2.7')), '192.0.2.7');
  assert.equal(clientAddress(req('2001:db8:1:2:aaaa::1')), '2001:db8:1:2::/64');
  assert.equal(clientAddress(req('2001:db8:1:2:bbbb:cccc:dddd:eeee')), '2001:db8:1:2::/64');
  assert.equal(clientAddress(req('2001:0db8::1')), '2001:db8:0:0::/64');
  // Without trustProxy a client cannot pick its own address by sending the header.
  assert.equal(clientAddress(req('192.0.2.9', '198.51.100.1')), '192.0.2.9');
  // Behind a trusted proxy, the last address it added; whatever the client sent before is ignored.
  assert.equal(clientAddress(req('10.0.0.2', '198.51.100.1, 203.0.113.5'), true), '203.0.113.5');
  assert.equal(clientAddress(req('10.0.0.2', 'not an address'), true), '10.0.0.2');
});
