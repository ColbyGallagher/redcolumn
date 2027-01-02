import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerSessionsResponse } from '../connect/client.ts';
import { unreachableText } from './whoCanHelp.ts';

const HOSTED = `host:${'A'.repeat(43)}`;
const ORDINARY = 'https://review.example.com';
const alex = { name: 'Alex Example', email: 'alex@example.test' };
const kim = { name: 'Kim Sample', email: 'kim@example.test' };
const project = (id: string, admins: { name: string; email: string }[]) => ({ id, name: id, number: null, description: null, role: 'viewer' as const, createdAt: '', admins });

const list = (extra: Partial<ServerSessionsResponse> = {}): ServerSessionsResponse => ({ sessions: [], projects: [project('p1', [alex]), project('p2', [kim, alex])], ...extra });
const about = (storageKey: string, more: Partial<Parameters<typeof unreachableText>[0]> = {}) =>
  unreachableText({ storageKey, computer: 'Studio PC', list: list({ hostedBy: alex }), projectId: null, self: 'sam@example.test', ...more });

test('a hosted server is named with the person hosting it, or without when that is not known', () => {
  assert.equal(
    about(HOSTED),
    'Studio PC cannot be reached. It is hosted by Alex Example (alex@example.test). It may be that the computer is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask them to check.',
  );
  const without = 'Studio PC cannot be reached. It may be that the computer is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask the person hosting it to check.';
  assert.equal(about(HOSTED, { list: list() }), without);
  // Signed out, or joined before this: nothing is kept about anyone.
  assert.equal(about(HOSTED, { list: null }), without);
  assert.match(about(HOSTED, { list: null, computer: null }), /^The computer hosting this workspace cannot be reached\./);
});

test('the person hosting is not told to ask themselves', () => {
  assert.equal(about(HOSTED, { self: 'alex@example.test' }), 'Studio PC cannot be reached. This computer hosts it: check in the hosting window that hosting is running.');
});

test('an ordinary server names the admins of the project in front, or else of the person’s projects, once each and never themselves', () => {
  assert.equal(about(ORDINARY, { projectId: 'p1' }), 'The server cannot be reached. Ask an administrator of the project for help: Alex Example (alex@example.test).');
  assert.equal(about(ORDINARY), 'The server cannot be reached. Ask an administrator of the project for help: Alex Example (alex@example.test) or Kim Sample (kim@example.test).');
  assert.equal(about(ORDINARY, { self: 'alex@example.test' }), 'The server cannot be reached. Ask an administrator of the project for help: Kim Sample (kim@example.test).');
});

test('an ordinary server with no names to give says so without them', () => {
  const without = 'The server cannot be reached. Check your connection, or ask an administrator of the project.';
  assert.equal(about(ORDINARY, { list: null }), without);
  assert.equal(about(ORDINARY, { list: { sessions: [], projects: [{ ...project('p1', []), admins: undefined }] } }), without);
});

test('at most three admins are named', () => {
  const many = [1, 2, 3, 4].map((n) => ({ name: `P${n}`, email: `p${n}@example.test` }));
  assert.match(about(ORDINARY, { list: { sessions: [], projects: [project('p1', many)] } }), /P3 \(p3@example\.test\)\.$/);
});
