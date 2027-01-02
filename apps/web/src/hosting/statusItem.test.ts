import assert from 'node:assert/strict';
import test from 'node:test';
import { statusItem } from './statusItem.ts';

test('while hosting it says so, with how many others are connected', () => {
  assert.deepEqual(statusItem({ phase: 'running', people: 0 }), { text: 'Hosting', problem: false });
  assert.deepEqual(statusItem({ phase: 'running', people: 2 }), { text: 'Hosting · 2 connected', problem: false });
  assert.deepEqual(statusItem({ phase: 'backing-up', people: 1 }), { text: 'Hosting · 1 connected', problem: false });
});

test('starting, stopped by a crash and failed each say so in words', () => {
  assert.equal(statusItem({ phase: 'starting', step: 'server' })!.text, 'Hosting is starting…');
  assert.equal(statusItem({ phase: 'updating' })!.text, 'Hosting is starting…');
  for (const step of ['waiting', 'recovering'] as const) {
    assert.deepEqual(statusItem({ phase: 'starting', step }), { text: 'Hosting stopped unexpectedly', problem: true });
  }
  assert.deepEqual(statusItem({ phase: 'failed', failure: { code: 'crashed', canRetry: true } }), { text: 'Hosting failed', problem: true });
});

test('there is nothing to show where this app is not hosting', () => {
  for (const phase of ['not-set-up', 'downloading', 'setting-up', 'stopped', 'stopping'] as const) assert.equal(statusItem({ phase }), null);
});

test('an update waiting for a backup folder asks for attention, not that hosting failed', () => {
  assert.deepEqual(statusItem({ phase: 'failed', updateRefused: 'no_folder' }), { text: 'Hosting needs your attention', problem: true });
  assert.deepEqual(statusItem({ phase: 'failed', updateRefused: 'disk_full' }), { text: 'Hosting failed', problem: true });
});
