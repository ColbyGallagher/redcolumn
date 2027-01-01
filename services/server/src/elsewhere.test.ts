import assert from 'node:assert/strict';
import { test } from 'node:test';
import { networkInterfaces } from 'node:os';
import { fromElsewhere } from './elsewhere.ts';

test('only an address that is not this computer’s is another device', () => {
  for (const [remote, local] of [
    ['127.0.0.1', '127.0.0.1'],
    ['::1', '::1'],
    ['::ffff:127.0.0.1', '::ffff:127.0.0.1'],
    // This computer's own app, by its address on the network.
    ['192.168.1.20', '192.168.1.20'],
    ['::ffff:192.168.1.20', '192.168.1.20'],
    [undefined, '192.168.1.20'],
  ]) assert.equal(fromElsewhere(remote, local), false, `${remote}`);
  assert.equal(fromElsewhere('192.168.1.31', '192.168.1.20'), true);
  assert.equal(fromElsewhere('::ffff:10.0.0.7', '::ffff:10.0.0.2'), true);
});

test('another of this computer’s addresses is not another device', () => {
  const own = () => ['192.168.1.20', '10.8.0.2', 'fd00::20', 'FE80::1%12'];
  // Over a second network, a VPN, or a temporary IPv6 address: not the address the connection came in on.
  for (const remote of ['10.8.0.2', '::ffff:10.8.0.2', 'FD00::20', 'fe80::1%7']) assert.equal(fromElsewhere(remote, '192.168.1.20', own), false, remote);
  assert.equal(fromElsewhere('192.168.1.31', '192.168.1.20', own), true);
});

test('this computer’s addresses are looked up only when they are needed, and by default are its real ones', () => {
  let looked = 0;
  const own = () => (looked++, []);
  fromElsewhere('127.0.0.1', '127.0.0.1', own);
  fromElsewhere('192.168.1.20', '192.168.1.20', own);
  assert.equal(looked, 0);
  fromElsewhere('192.168.1.31', '192.168.1.20', own);
  assert.equal(looked, 1);
  const real = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  for (const { address } of real) assert.equal(fromElsewhere(address, '203.0.113.1'), false, address);
});
