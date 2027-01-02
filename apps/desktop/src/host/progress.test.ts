import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StartRun, type Seen } from './progress';

const marks = (run: StartRun, seen: Seen) => run.observe(seen)?.steps.map((s) => `${s.id}:${s.mark}`);

test('a first setup lists the program, the database, the account, the server and signing in', () => {
  const run = new StartRun();
  run.begin('setup');
  assert.deepEqual(marks(run, { phase: 'downloading' }), ['program:current', 'database:todo', 'account:todo', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'setting-up', step: 'account' }), ['program:done', 'database:done', 'account:current', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'starting', step: 'database' }), ['program:done', 'database:done', 'account:done', 'server:current', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'running', ownHost: 'connecting' }), ['program:done', 'database:done', 'account:done', 'server:done', 'signin:current']);
  assert.deepEqual(marks(run, { phase: 'running', ownHost: 'connected' }), ['program:done', 'database:done', 'account:done', 'server:done', 'signin:done']);
});

test('a later start lists the database, the check of the data, the server and signing in', () => {
  const run = new StartRun();
  run.begin('start');
  // Not begun yet: the state still says stopped.
  assert.deepEqual(marks(run, { phase: 'stopped' }), ['database:current', 'check:todo', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'starting', step: 'installing' }), ['database:current', 'check:todo', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'starting', step: 'recovering' }), ['database:done', 'check:current', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'starting', step: 'server' }), ['database:done', 'check:done', 'server:current', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'running' }), ['database:done', 'check:done', 'server:done', 'signin:current']);
});

test('an update is a step only when there is one', () => {
  const run = new StartRun();
  run.begin('start');
  assert.deepEqual(marks(run, { phase: 'updating' }), ['database:done', 'check:done', 'update:current', 'server:todo', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'running', ownHost: 'connected' }), ['database:done', 'check:done', 'update:done', 'server:done', 'signin:done']);
});

test('an update that waits for a backup folder needs the person; any other refusal has failed', () => {
  for (const [updateRefused, mark] of [['no_folder', 'attention'], ['folder_unreachable', 'failed'], ['disk_full', 'failed'], [undefined, 'failed']] as const) {
    const run = new StartRun();
    run.begin('start');
    marks(run, { phase: 'updating' });
    assert.deepEqual(marks(run, { phase: 'failed', updateRefused }), ['database:done', 'check:done', `update:${mark}`, 'server:todo', 'signin:todo'], String(updateRefused));
  }
});

test('a start that waited for a backup folder finishes its list, and a sign-in lost later is not part of it', () => {
  const run = new StartRun();
  run.begin('start');
  marks(run, { phase: 'updating' });
  marks(run, { phase: 'failed', updateRefused: 'no_folder' });
  // Carried on, with no run begun again.
  assert.deepEqual(marks(run, { phase: 'starting', step: 'database' }), ['database:current', 'check:todo', 'update:todo', 'server:todo', 'signin:todo']);
  marks(run, { phase: 'updating' });
  assert.deepEqual(marks(run, { phase: 'running', ownHost: 'connected' }), ['database:done', 'check:done', 'update:done', 'server:done', 'signin:done']);
  assert.equal(marks(run, { phase: 'running', ownHost: 'needs_sign_in' }), undefined);
});

test('signing in that waits for the person is marked, and a failure marks the step it was at', () => {
  for (const ownHost of ['needs_sign_in', 'wrong_password', 'code_needed', 'failed']) {
    const run = new StartRun();
    run.begin('start');
    assert.equal(marks(run, { phase: 'running', ownHost })?.at(-1), 'signin:attention', ownHost);
  }
  const run = new StartRun();
  run.begin('start');
  marks(run, { phase: 'starting', step: 'server' });
  assert.deepEqual(marks(run, { phase: 'failed' }), ['database:done', 'check:done', 'server:failed', 'signin:todo']);
});

test('stopping ends the list, and a start after a crash has one of its own', () => {
  const run = new StartRun();
  run.begin('start');
  marks(run, { phase: 'starting', step: 'database' });
  assert.equal(marks(run, { phase: 'stopping' }), undefined);
  assert.equal(marks(run, { phase: 'stopped' }), undefined);
  run.begin('start');
  marks(run, { phase: 'running', ownHost: 'connected' });
  assert.deepEqual(marks(run, { phase: 'starting', step: 'waiting' }), ['database:current', 'check:todo', 'server:todo', 'signin:todo']);
  assert.equal(marks(new StartRun(), { phase: 'running' }), undefined);
});

test('without a sign-in of its own the list ends at the server', () => {
  const run = new StartRun(false);
  run.begin('start');
  assert.deepEqual(marks(run, { phase: 'running' }), ['database:done', 'check:done', 'server:done']);
});

test('a run that was finished is over: signing out later does not bring its steps back', () => {
  const run = new StartRun();
  run.begin('setup');
  marks(run, { phase: 'starting', step: 'database' });
  marks(run, { phase: 'running', ownHost: 'connected' });
  assert.equal(marks(run, { phase: 'running', ownHost: 'needs_sign_in' }), undefined);
  assert.equal(marks(run, { phase: 'running', ownHost: 'connecting' }), undefined);
  // The next start has its own.
  run.begin('start');
  assert.equal(marks(run, { phase: 'running', ownHost: 'needs_sign_in' })?.at(-1), 'signin:attention');
});

test('a failure while the database program is being installed is that step’s', () => {
  const run = new StartRun();
  run.begin('start');
  marks(run, { phase: 'starting', step: 'installing' });
  assert.deepEqual(marks(run, { phase: 'failed' }), ['program:failed', 'database:todo', 'check:todo', 'server:todo', 'signin:todo']);
  // A later failure is not.
  run.begin('start');
  marks(run, { phase: 'starting', step: 'installing' });
  marks(run, { phase: 'starting', step: 'database' });
  assert.deepEqual(marks(run, { phase: 'failed' }), ['database:failed', 'check:todo', 'server:todo', 'signin:todo']);
});

test('once an update’s data is changed, starting the server is the current step, and what fails there is its own', () => {
  const run = new StartRun();
  run.begin('start');
  marks(run, { phase: 'updating' });
  assert.deepEqual(marks(run, { phase: 'updating', step: 'server' }), ['database:done', 'check:done', 'update:done', 'server:current', 'signin:todo']);
  assert.deepEqual(marks(run, { phase: 'failed' }), ['database:done', 'check:done', 'update:done', 'server:failed', 'signin:todo']);
});
