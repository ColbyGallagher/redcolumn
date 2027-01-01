import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerSessionsResponse } from '../connect/client.ts';
import type { DesktopServerInfo } from '../desktop/host.ts';
import { cleanServerName, createTargets, serverGroups, serverNames, targetFor, type GroupsInput } from './serverGroups.ts';

const server = (origin: string, more: Partial<DesktopServerInfo> = {}): DesktopServerInfo => ({
  origin,
  hostId: null,
  name: null,
  preset: false,
  signedIn: true,
  user: { id: 'u1', email: 'alex@example.test', name: 'Alex Doe', role: 'user', isAdmin: false },
  needsReload: false,
  ...more,
});

const list = (names: string[], canCreateProjects?: boolean): ServerSessionsResponse => ({
  projects: names.map((name) => ({ id: name, name, number: null, description: null, role: 'project_admin', createdAt: '2026-01-01T00:00:00Z', admins: [] })),
  sessions: [],
  ...(canCreateProjects === undefined ? {} : { canCreateProjects }),
});

const hostedA = server('https://192.168.1.10:7443', { hostId: 'aaaa', name: 'Studio PC' });
const hostedB = server('https://192.168.1.11:7443', { hostId: 'bbbb', name: 'Site laptop' });

const input = (more: Partial<GroupsInput>): GroupsInput => ({
  servers: [hostedA, hostedB],
  selected: 'host:aaaa',
  own: null,
  hosting: false,
  reads: {},
  live: { key: 'host:aaaa', phase: 'signed-in', list: list(['Alpha']), offline: false },
  ...more,
});

test('a name from another computer is one line of plain text, cut when long', () => {
  assert.equal(cleanServerName('  Studio\n\tPC‮  '), 'Studio PC');
  assert.equal(cleanServerName('x'.repeat(100)), `${'x'.repeat(59)}…`);
});

test('a server with no name is called by its address, and two with one name show both addresses', () => {
  const names = serverNames([
    server('https://review.example.test'),
    server('https://10.0.0.1:7443', { hostId: 'cccc', name: 'Office' }),
    server('https://10.0.0.2:7443', { hostId: 'dddd', name: 'office' }),
  ]);
  assert.deepEqual(names.get('https://review.example.test'), { name: 'review.example.test', address: 'review.example.test', showAddress: false });
  assert.equal(names.get('host:cccc')!.showAddress, true);
  assert.equal(names.get('host:dddd')!.address, '10.0.0.2:7443');
});

test('every server has a group with its own projects, and this computer is marked', () => {
  const groups = serverGroups(input({ own: 'host:bbbb', hosting: true, reads: { 'host:bbbb': { status: 'ok', list: list(['Bravo']) } } }));
  assert.deepEqual(
    groups.map((g) => [g.name, g.thisComputer, g.selected, g.state, g.projects?.map((p) => p.name)]),
    [
      ['Studio PC', false, true, 'signed-in', ['Alpha']],
      ['Site laptop', true, false, 'signed-in', ['Bravo']],
    ],
  );
});

test('a group says why it has nothing to show: signed out, away, needs a reload, hosting stopped', () => {
  const state = (b: Partial<DesktopServerInfo>, more: Partial<GroupsInput> = {}) => serverGroups(input({ servers: [hostedA, { ...hostedB, ...b }], ...more }))[1]!.state;
  assert.equal(state({ signedIn: false, user: null }), 'signed-out');
  assert.equal(state({ needsReload: true }), 'needs-reload');
  assert.equal(state({}), 'loading');
  assert.equal(state({}, { reads: { 'host:bbbb': { status: 'unreachable', list: null } } }), 'unreachable');
  assert.equal(state({}, { reads: { 'host:bbbb': { status: 'signed-out', list: null } } }), 'signed-out');
  assert.equal(state({}, { own: 'host:bbbb', hosting: false, reads: { 'host:bbbb': { status: 'unreachable', list: null } } }), 'stopped');
});

test('a server that is away keeps its last list, and nothing is created on it', () => {
  const groups = serverGroups(input({ reads: { 'host:bbbb': { status: 'unreachable', list: list(['Bravo']) } } }));
  assert.deepEqual(groups[1]!.projects?.map((p) => p.name), ['Bravo']);
  assert.deepEqual(createTargets(groups).map((g) => g.key), ['host:aaaa']);
});

test('projects may be created where the signed-in person is allowed to, on a server that answers', () => {
  const groups = serverGroups(input({ reads: { 'host:bbbb': { status: 'ok', list: list([], false) } } }));
  assert.deepEqual(createTargets(groups).map((g) => g.key), ['host:aaaa']);
  const offline = serverGroups(input({ live: { key: 'host:aaaa', phase: 'signed-in', list: list([]), offline: true } }));
  assert.deepEqual(createTargets(offline), []);
});

test('the selected server’s list is not taken for another: right after a switch it is still loading', () => {
  const groups = serverGroups(input({ selected: 'host:bbbb' }));
  assert.equal(groups[1]!.state, 'loading');
  assert.equal(groups[1]!.projects, null);
});

test('a new project goes to the server shown, and to no other when that one stops taking it', () => {
  const groups = serverGroups(input({ reads: { 'host:bbbb': { status: 'ok', list: list([]) } } }));
  assert.equal(targetFor(createTargets(groups), 'host:bbbb')?.name, 'Site laptop');
  const gone = serverGroups(input({ reads: { 'host:bbbb': { status: 'unreachable', list: null } } }));
  assert.equal(targetFor(createTargets(gone), 'host:bbbb'), null);
});
