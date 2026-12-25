import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopHostCheck, DesktopHostState } from '../desktop/host.ts';
import { canBegin, detailErrors, downloadPercent, progressStep, screenFor, type Flow } from './model.ts';

const flow: Flow = { stage: 'intro', submitted: false, asked: false };

test('the screen follows the state, and setup stays one piece of work until it is answered', () => {
  const screen = (phase: DesktopHostState['phase'], more: Partial<Flow> = {}) => screenFor({ phase }, { ...flow, ...more });
  assert.equal(screenFor(null, flow), 'loading');
  assert.equal(screen('not-set-up'), 'intro');
  assert.equal(screen('not-set-up', { stage: 'details' }), 'details');
  assert.equal(screen('downloading'), 'progress');
  assert.equal(screen('setting-up'), 'progress');
  assert.equal(screen('stopped', { submitted: true, asked: true }), 'progress');
  assert.equal(screen('failed', { submitted: true }), 'progress');
  assert.equal(screen('failed'), 'failed');
  assert.equal(screen('running', { asked: true }), 'done');
  assert.equal(screen('running'), 'status');
  assert.equal(screen('stopped'), 'status');
  assert.equal(screen('starting'), 'status');
});

test('the step under way', () => {
  assert.equal(progressStep({ phase: 'setting-up', step: 'installing' }), 0);
  assert.equal(progressStep({ phase: 'downloading' }), 0);
  assert.equal(progressStep({ phase: 'setting-up', step: 'database' }), 1);
  assert.equal(progressStep({ phase: 'setting-up', step: 'account' }), 2);
  assert.equal(progressStep({ phase: 'stopped' }), 3);
  assert.equal(progressStep({ phase: 'starting', step: 'server' }), 3);
});

test('the share of the download, in whole per cent', () => {
  const at = (received: number, total: number) => downloadPercent({ phase: 'downloading', progress: { phase: 'download', received, total } });
  assert.equal(at(1, 3), 33);
  assert.equal(at(3, 3), 100);
  assert.equal(at(0, 0), null);
  assert.equal(downloadPercent({ phase: 'setting-up' }), null);
});

test('setup can begin with the terms agreed, an unblocked folder and enough space', () => {
  const check: DesktopHostCheck = { freeBytes: 100, requiredBytes: 100, downloadBytes: 1, blocked: null, computerName: 'PC' };
  assert.equal(canBegin(check, true), true);
  assert.equal(canBegin(check, false), false);
  assert.equal(canBegin(null, true), false);
  assert.equal(canBegin({ ...check, freeBytes: 99 }, true), false);
  assert.equal(canBegin({ ...check, freeBytes: null }, true), true);
  assert.equal(canBegin({ ...check, blocked: 'synced_folder' }, true), false);
});

test('each field says what is wrong with it', () => {
  const good = { displayName: 'Studio PC', name: 'Sam', email: 'sam@example.test', password: 'eight888', again: 'eight888' };
  assert.deepEqual(detailErrors(good), {});
  assert.deepEqual(detailErrors({ displayName: ' ', name: '', email: 'sam', password: 'seven77', again: '' }), {
    displayName: 'missing',
    name: 'missing',
    email: 'email',
    password: 'short',
  });
  assert.deepEqual(detailErrors({ ...good, again: 'eight889' }), { again: 'mismatch' });
  assert.deepEqual(detailErrors({ ...good, displayName: 'x'.repeat(101) }), { displayName: 'too_long' });
});
