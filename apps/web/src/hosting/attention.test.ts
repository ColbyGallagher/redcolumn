import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopBackupStatus, DesktopHostState } from '../desktop/host.ts';
import { attentionList, entryLabel, networkTrouble, stepUndone } from './attention.ts';

const running = (more: Partial<DesktopHostState> = {}): DesktopHostState => ({ phase: 'running', ...more });
const backup = (more: Partial<DesktopBackupStatus> = {}) => ({ warnings: [], lastError: null, updateRefused: null, problem: null, ...more }) as unknown as DesktopBackupStatus;
const ids = (state: DesktopHostState, status: DesktopBackupStatus | null, onlyHere = false) => attentionList(state, status, onlyHere).map((a) => `${a.id}:${a.certain ? 'certain' : 'maybe'}`);

test('others certainly cannot, may not be able to, or can connect', () => {
  assert.equal(networkTrouble(running({ reachable: false })), 'certain');
  assert.equal(networkTrouble(running({ others: 'local' })), 'certain');
  assert.equal(networkTrouble(running({ reachable: true, others: 'shut' })), 'maybe');
  assert.equal(networkTrouble(running({ reachable: true, others: 'unsure' })), 'maybe');
  assert.equal(networkTrouble(running({ reachable: true, others: 'waiting' })), null);
  assert.equal(networkTrouble(running({ reachable: true, others: 'nobody' })), null);
  // Not known yet is not said.
  assert.equal(networkTrouble(running()), null);
  // Nothing is served, so there is nothing to connect to.
  assert.equal(networkTrouble({ phase: 'stopped', reachable: false }), null);
});

test('the last step of a start waits where others are kept out, not where it cannot be told or was put off', () => {
  assert.equal(stepUndone(running({ reachable: false }), false), true);
  assert.equal(stepUndone(running({ reachable: true, others: 'shut' }), false), true);
  assert.equal(stepUndone(running({ reachable: true, others: 'unsure' }), false), false);
  assert.equal(stepUndone(running({ reachable: false }), true), false);
  assert.equal(stepUndone(running({ reachable: true, others: 'waiting' }), false), false);
});

test('everything that wants the host, what is certain first', () => {
  const all = backup({ warnings: ['no_folder', 'recovery_key_unconfirmed'], lastError: 'database_unavailable' });
  assert.deepEqual(ids(running({ reachable: false }), all), ['backup_failed:certain', 'network:certain', 'backup_folder:certain', 'recovery_key:certain']);
  assert.deepEqual(ids(running({ others: 'shut' }), all), ['backup_failed:certain', 'backup_folder:certain', 'recovery_key:certain', 'network:maybe']);
});

test('a full disk is said as that, not as a failed backup, and an update waiting comes first', () => {
  assert.deepEqual(ids(running(), backup({ lastError: 'disk_full' })), ['disk:certain']);
  assert.deepEqual(ids({ phase: 'failed', updateRefused: 'no_folder' }, backup({ warnings: ['no_folder'] })), ['update:certain']);
  assert.deepEqual(ids({ phase: 'stopped' }, backup({ updateRefused: 'folder_unreachable' })), ['update:certain']);
});

test('nothing set up wants nothing, and choosing this computer only leaves the network out', () => {
  assert.deepEqual(ids({ phase: 'not-set-up' }, backup({ warnings: ['no_folder'] })), []);
  assert.deepEqual(ids(running({ reachable: false }), backup(), true), []);
  assert.deepEqual(ids(running({ reachable: false }), null), ['network:certain']);
});

test('the button that leads to hosting says what pressing it is for', () => {
  assert.equal(entryLabel(null), 'Start hosting on this computer');
  assert.equal(entryLabel({ phase: 'not-set-up' }), 'Start hosting on this computer');
  assert.equal(entryLabel({ phase: 'stopped' }), 'Start hosting on this computer');
  for (const phase of ['downloading', 'setting-up', 'starting', 'updating'] as const) assert.equal(entryLabel({ phase }), 'Starting hosting on this computer…');
  assert.equal(entryLabel(running()), 'Hosting on this computer');
  assert.equal(entryLabel({ phase: 'backing-up' }), 'Hosting on this computer');
  assert.equal(entryLabel({ phase: 'stopping' }), 'Stopping hosting on this computer…');
  assert.equal(entryLabel({ phase: 'failed' }), 'Hosting on this computer failed');
});
