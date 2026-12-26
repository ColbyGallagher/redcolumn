import assert from 'node:assert/strict';
import test from 'node:test';
// The server's rules, which the app's must agree with. Neither side may import the other.
import { hostAddress, hostName } from '../../../services/server/src/hostIdentity';
import { parseHostBlock, shownHostName, shownText } from './hostBlock';
import { parseHostAddress } from './pins';

const A = 'A'.repeat(43);

test('a block counts only when it is about the key already held', () => {
  const block = { id: A, name: 'Studio PC', addresses: ['studio-pc:47321'] };
  assert.deepEqual(parseHostBlock(block, A), { name: 'Studio PC', addresses: ['studio-pc:47321'] });
  assert.equal(parseHostBlock(block, 'B'.repeat(43)), null);
  assert.equal(parseHostBlock({ ...block, id: undefined }, A), null);
  for (const value of [null, undefined, 'x', 7, []]) assert.equal(parseHostBlock(value, A), null);
});

test('a hostile block gives no name and no address that a link could not hold', () => {
  const found = parseHostBlock(
    {
      id: A,
      name: 'Studio‮PC',
      addresses: ['example.com:443', '127.0.0.1:47321', 'localhost:47321', 'studio-pc:80', 7, null, 'Studio-PC:47321', 'studio-pc:47321'],
    },
    A,
  );
  assert.deepEqual(found, { name: null, addresses: ['studio-pc:47321'] });
  const many = Array.from({ length: 200 }, (_, i) => `10.0.${i}.1:47321`);
  assert.equal(parseHostBlock({ id: A, name: 'x', addresses: many }, A)?.addresses.length, 8);
});

test('shown text has no unseen characters and is no longer than its limit', () => {
  for (const bad of ['a\nb', 'a\tb', 'a\u0000b', 'a‏b', 'a ', '\udc00', '', '  ', 'x'.repeat(65), 'x'.repeat(100_000)]) {
    assert.equal(shownHostName(bad), null);
  }
  assert.equal(shownText('  Kestrel Road ', 200), 'Kestrel Road');
});

test('the server and the app agree on names and addresses', () => {
  for (const name of ['Studio PC', ' x ', 'x'.repeat(64), 'x'.repeat(65), 'a​b', '', 'Büro']) {
    assert.equal(shownHostName(name), hostName(name), name);
  }
  for (const text of ['studio-pc:47321', 'PC.local:5000', '10.1.2.3:1024', '10.1.2.3:80', 'a.example:47321', '192.168.1.1:65536', 'localhost:5000']) {
    const app = parseHostAddress(text);
    assert.equal(hostAddress(text), app && `${app.host}:${app.port}`, text);
  }
});
