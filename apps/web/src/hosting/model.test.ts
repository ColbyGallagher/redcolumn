import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DesktopHostCheck, DesktopHostState } from '../desktop/host.ts';
import { formatBytes } from '../offline/storage.ts';
import { canBegin, canStop, CONTROL_CHARACTERS, detailErrors, downloadPercent, HIDDEN_CHARACTERS, LIMITS, createErrors, newPasswordErrors, runFinished, screenFor, shownFreeBytes, statusKind, type Flow } from './model.ts';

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
  // An update with no folder for its backup has not failed: it is a step of the start that waits.
  assert.equal(screenFor({ phase: 'failed', updateRefused: 'no_folder' }, flow), 'progress');
  assert.equal(screenFor({ phase: 'failed', updateRefused: 'folder_unreachable' }, flow), 'failed');
  // Setup ends with the network step; "Not now" finishes it.
  assert.equal(screen('running', { asked: true }), 'network');
  assert.equal(screen('running', { asked: true, networkDone: true }), 'done');
  // Already open to others: there is nothing to ask.
  assert.equal(screenFor({ phase: 'running', reachable: true }, { ...flow, asked: true }), 'done');
  // Hosting starts again once Windows has the rule, and the step stays through it.
  for (const phase of ['stopping', 'stopped'] as const) assert.equal(screen(phase, { asked: true, allowing: true }), 'network');
  assert.equal(screen('failed', { asked: true, allowing: true }), 'failed');
  assert.equal(screen('stopped', { asked: true }), 'status');
  assert.equal(screen('running'), 'status');
  assert.equal(screen('stopped'), 'status');
  assert.equal(screen('starting'), 'progress');
  assert.equal(screen('updating'), 'progress');
});

test('signing in holds the progress screen until it has worked or is put off', () => {
  for (const ownHost of ['connecting', 'needs_sign_in', 'wrong_password', 'code_needed'] as const) {
    assert.equal(screenFor({ phase: 'running', ownHost }, flow), 'progress', ownHost);
    assert.equal(screenFor({ phase: 'running', ownHost }, { ...flow, notNow: true }), 'status', ownHost);
  }
  assert.equal(screenFor({ phase: 'running', ownHost: 'connected' }, flow), 'status');
  // First setup: the steps end before backups and the network.
  assert.equal(screenFor({ phase: 'running', ownHost: 'connecting' }, { ...flow, asked: true }), 'progress');
  assert.equal(screenFor({ phase: 'running', ownHost: 'connected' }, { ...flow, asked: true }), 'network');
});

test('a new password and a new account are judged as at first setup', () => {
  assert.deepEqual(newPasswordErrors('eight888', 'eight888'), {});
  assert.deepEqual(newPasswordErrors('seven77', ''), { password: 'short' });
  assert.deepEqual(newPasswordErrors('eight888', 'eight889'), { again: 'mismatch' });
  assert.deepEqual(createErrors({ name: ' ', email: 'sam', password: 'eight888', again: 'eight888' }), { name: 'missing', email: 'email' });
  assert.deepEqual(createErrors({ name: 'Sam', email: 'sam@example.test', password: 'eight888', again: 'eight888' }), {});
});

test('a run is finished when every step is done', () => {
  assert.equal(runFinished(null), false);
  assert.equal(runFinished({ phase: 'running' }), false);
  const run = (mark: 'done' | 'current') => ({ kind: 'start' as const, steps: [{ id: 'database' as const, mark: 'done' as const }, { id: 'signin' as const, mark }] });
  assert.equal(runFinished({ phase: 'running', run: run('current') }), false);
  assert.equal(runFinished({ phase: 'running', run: run('done') }), true);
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

test('what is typed or pasted is judged as the main process judges it', () => {
  const good = { displayName: 'Studio PC', name: 'Sam', email: 'sam@example.test', password: 'eight888', again: 'eight888' };
  assert.deepEqual(detailErrors({ ...good, name: 'Sam\tExample' }), { name: 'characters' });
  assert.deepEqual(detailErrors({ ...good, email: 'sam\t@example.test' }), { email: 'characters' });
  assert.deepEqual(detailErrors({ ...good, displayName: 'Studio​PC' }), { displayName: 'characters' });
  assert.deepEqual(detailErrors({ ...good, displayName: 'x'.repeat(65) }), { displayName: 'too_long' });
  // What is at either end is trimmed off before it is sent, a pasted tab too.
  assert.deepEqual(detailErrors({ ...good, displayName: `${'x'.repeat(64)}\t`, name: ' Sam\t' }), {});
});

test('the limits are the ones the main process holds', () => {
  const desktop = readFileSync(new URL('../../../desktop/src/host/limits.ts', import.meta.url), 'utf8');
  const limits = /export const LIMITS = (\{[^}]*\})/.exec(desktop)![1]!;
  assert.deepEqual(Object.fromEntries([...limits.matchAll(/(\w+): (\d+)/g)].map((m) => [m[1]!, Number(m[2])])), LIMITS);
  for (const [name, pattern] of [['CONTROL_CHARACTERS', CONTROL_CHARACTERS], ['HIDDEN_CHARACTERS', HIDDEN_CHARACTERS]] as const) {
    assert.ok(desktop.includes(`export const ${name} = ${String(pattern)};`), name);
  }
});

test('too little space is never shown as the amount that is needed', () => {
  const need = 5 * 1024 ** 3;
  assert.equal(formatBytes(shownFreeBytes(need - 1, need)), '4.9 GB');
  assert.equal(shownFreeBytes(need, need), need);
  assert.equal(shownFreeBytes(need * 3, need), need * 3);
});

test('the page asks for agreement to what the package’s own notice says', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/g, ' ').replace(/’/g, "'");
  const notice = read('../../../desktop/scripts/package-postgres.mjs');
  const page = read('./microsoftTerms.tsx');
  for (const phrase of [
    'Microsoft Visual C++ runtime files',
    'Copyright (c) Microsoft Corporation.',
    'You may not reverse engineer or modify them, or use them in a way Microsoft\'s licence terms do not allow.',
    'They come with no warranty from Microsoft.',
  ]) {
    assert.ok(notice.includes(phrase), `notice: ${phrase}`);
    assert.ok(page.includes(phrase), `page: ${phrase}`);
  }
  assert.ok(page.includes('You may use them only with redcolumn.'));
});

test('what the status screen says hosting is doing', () => {
  assert.equal(statusKind({ phase: 'running', people: 3 }), 'hosting');
  assert.equal(statusKind({ phase: 'backing-up', people: 1 }), 'hosting');
  // Also after a restart, when people have connected before: it claims no more than what is so now.
  assert.equal(statusKind({ phase: 'running', people: 0 }), 'nobody');
  assert.equal(statusKind({ phase: 'starting', step: 'server' }), 'starting');
  assert.equal(statusKind({ phase: 'starting', step: 'recovering' }), 'recovering');
  assert.equal(statusKind({ phase: 'starting', step: 'waiting' }), 'retrying');
  assert.equal(statusKind({ phase: 'updating' }), 'updating');
  assert.equal(statusKind({ phase: 'stopping' }), 'stopping');
  assert.equal(statusKind({ phase: 'stopped' }), 'stopped');
});

test('stop is offered while there is something to stop', () => {
  assert.equal(canStop({ phase: 'running' }), true);
  assert.equal(canStop({ phase: 'starting' }), true);
  assert.equal(canStop({ phase: 'stopped' }), false);
  assert.equal(canStop({ phase: 'stopping' }), false);
});
