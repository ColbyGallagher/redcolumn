import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteSignOut, onSignOut, signOutCount } from './signOutMarks.ts';

function memory(): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map<string, string>();
  return { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => void values.set(k, v) };
}

test('each sign-out of a server is counted, apart from those of other servers', () => {
  const storage = memory();
  assert.equal(signOutCount('https://one.example', storage), 0);
  noteSignOut('https://one.example', storage);
  noteSignOut('https://one.example', storage);
  assert.equal(signOutCount('https://one.example', storage), 2);
  assert.equal(signOutCount('host:h1', storage), 0);
});

test('this window is told of its own sign-outs, until it stops listening', () => {
  let told = 0;
  const off = onSignOut(() => (told += 1));
  noteSignOut('host:h1', memory());
  off();
  noteSignOut('host:h1', memory());
  assert.equal(told, 1);
});

test('without storage the window is still told, and nothing is thrown', () => {
  const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  let told = 0;
  const off = onSignOut(() => (told += 1));
  noteSignOut('host:h1', blocked);
  off();
  assert.equal(told, 1);
  assert.equal(signOutCount('host:h1', blocked) > 0, true);
});
