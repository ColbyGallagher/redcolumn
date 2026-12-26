import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverChoices } from './serverChoices.ts';

const reachable = { phase: 'signed-in', offline: null, needsServer: false };
const HOSTED = 'h'.repeat(43);
const list = {
  selectedOrigin: 'https://old.example.test',
  servers: [
    { origin: 'https://old.example.test', hostId: null, name: null, needsReload: false },
    { origin: 'https://studio-pc:47321', hostId: HOSTED, name: 'Studio PC', needsReload: false },
    { origin: 'https://new.example.test', hostId: null, name: null, needsReload: true },
  ],
};

test('a server that answers offers no way round it', () => {
  assert.equal(serverChoices(reachable, list), null);
  assert.equal(serverChoices({ ...reachable, phase: 'signed-out' }, list), null);
});

test('one that cannot be reached offers the others, by the names the app is told them by', () => {
  const expected = [
    { name: `host:${HOSTED}`, label: 'Studio PC', waiting: false },
    { name: 'https://new.example.test', label: 'https://new.example.test', waiting: true },
  ];
  assert.deepEqual(serverChoices({ ...reachable, phase: 'unreachable' }, list), expected);
  // Offline on the copy kept here, and offline with a copy too old to show.
  assert.deepEqual(serverChoices({ ...reachable, offline: { since: 1 } }, list), expected);
  assert.deepEqual(serverChoices({ ...reachable, phase: 'signed-out', needsServer: true }, list), expected);
  // With the list not read yet there is still Disconnect.
  assert.deepEqual(serverChoices({ ...reachable, phase: 'unreachable' }, null), []);
});
