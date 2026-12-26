import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostIdentity, hostAddress, hostName, parseHostIdentity } from './hostIdentity.ts';

const ID = 'A'.repeat(43);
const good = { id: ID, name: 'Studio PC', addresses: ['studio-pc:47321', '192.168.1.20:47321'] };

test('an identity is taken whole, with addresses in lower case and without repeats', () => {
  assert.deepEqual(parseHostIdentity({ ...good, addresses: ['Studio-PC:47321', 'studio-pc:47321', 'studio-pc.local:47321'] }), {
    id: ID,
    name: 'Studio PC',
    addresses: ['studio-pc:47321', 'studio-pc.local:47321'],
  });
});

test('a name with characters that are not seen, or too long, is refused', () => {
  for (const name of ['', '   ', 'a\nb', 'a\u0000', 'Studio‮PC', 'a​b', 'a b', '\ud800', 'x'.repeat(65), 7, null]) {
    assert.equal(hostName(name), null, JSON.stringify(name));
  }
  assert.equal(hostName('  Studio PC  '), 'Studio PC');
  assert.equal(hostName('x'.repeat(64)), 'x'.repeat(64));
  // 64 characters that each take two code units.
  assert.equal(hostName('\u{1F3D7}'.repeat(64)), '\u{1F3D7}'.repeat(64));
  assert.equal(hostName('Büro 2'), 'Büro 2');
});

test('only local names and private addresses with a high port are addresses', () => {
  for (const bad of [
    'example.com:47321',
    'localhost:47321',
    '127.0.0.1:47321',
    '8.8.8.8:47321',
    '100.64.0.1:47321',
    '169.254.1.1:47321',
    '172.32.0.1:47321',
    '192.168.01.1:47321',
    '0x7f.1:47321',
    'studio-pc:80',
    'studio-pc:70000',
    'studio-pc',
    'studio-pc:47321/x',
    'user@studio-pc:47321',
    '[fe80::1]:47321',
    '',
  ]) {
    assert.equal(hostAddress(bad), null, bad);
  }
  for (const fine of ['studio-pc:47321', 'studio-pc.local:1024', '10.0.0.1:65535', '172.31.0.1:5000', '192.168.1.20:47321']) {
    assert.equal(hostAddress(fine), fine);
  }
});

test('bad addresses are left out, and at most eight are kept', () => {
  const many = Array.from({ length: 12 }, (_, i) => `10.0.0.${i + 1}:47321`);
  assert.deepEqual(parseHostIdentity({ ...good, addresses: ['example.com:47321', ...many] })?.addresses, many.slice(0, 8));
  assert.equal(parseHostIdentity({ ...good, addresses: ['example.com:47321'] }), null);
  assert.equal(parseHostIdentity({ ...good, addresses: 'studio-pc:47321' }), null);
  assert.equal(parseHostIdentity({ ...good, id: 'short' }), null);
  assert.equal(parseHostIdentity(null), null);
});

test('a message that is not an identity keeps the one in force', () => {
  const identity = createHostIdentity();
  assert.equal(identity.get(), null);
  assert.equal(identity.set(good), true);
  assert.equal(identity.set({ ...good, name: 'a\u0000' }), false);
  assert.equal(identity.get()?.name, 'Studio PC');
  assert.equal(identity.set({ ...good, addresses: ['10.0.0.2:47321'] }), true);
  assert.deepEqual(identity.get()?.addresses, ['10.0.0.2:47321']);
});

test('the same computer with no address left to give says nothing more about itself', () => {
  for (const addresses of [[], ['example.com:47321']]) {
    const identity = createHostIdentity();
    identity.set(good);
    assert.equal(identity.set({ ...good, addresses }), false);
    assert.equal(identity.get(), null);
  }
});
