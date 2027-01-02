import assert from 'node:assert/strict';
import test from 'node:test';
import { createLeaveGuard, settleBeforeLeaving, type LeaveDeps } from './leaveApp.ts';

function deps(over: Partial<LeaveDeps<string>> & { log?: string[] } = {}): LeaveDeps<string> {
  const log = over.log ?? [];
  return {
    unsaved: () => ['a.pdf', 'b.pdf'],
    show: (d) => void log.push(`show ${d}`),
    settle: async (d) => (log.push(`ask ${d}`), true),
    saveSessions: async () => void log.push('sessions'),
    sessionsNotSaved: () => void log.push('error'),
    ...over,
  };
}

test('shows each document before asking about it, then saves sessions', async () => {
  const log: string[] = [];
  assert.equal(await settleBeforeLeaving(deps({ log })), true);
  assert.deepEqual(log, ['show a.pdf', 'ask a.pdf', 'show b.pdf', 'ask b.pdf', 'sessions']);
});

test('Cancel stops at that document and saves nothing more', async () => {
  const log: string[] = [];
  const d = deps({ log, settle: async (doc) => (log.push(`ask ${doc}`), doc !== 'a.pdf') });
  assert.equal(await settleBeforeLeaving(d), false);
  assert.deepEqual(log, ['show a.pdf', 'ask a.pdf']);
});

test('a Live Session that cannot be saved locally keeps the app running and says so', async () => {
  const log: string[] = [];
  const d = deps({ log, unsaved: () => [], saveSessions: async () => { throw new Error('disk full'); } });
  assert.equal(await settleBeforeLeaving(d), false);
  assert.deepEqual(log, ['error']);
});

test('the guard lets only one leave run at a time', async () => {
  let asked = 0;
  let release!: (ok: boolean) => void;
  const leave = createLeaveGuard(() => (asked++, new Promise<boolean>((r) => (release = r))), () => assert.fail('no error expected'));
  let gone = 0;
  const first = leave(() => void gone++, (e) => e);
  await leave(() => void gone++, (e) => e); // a close request while Restart Now is asking
  assert.equal(asked, 1);
  release(true);
  await first;
  assert.equal(gone, 1);
});

test('a failure is reported, and the guard is free again afterwards', async () => {
  const errors: string[] = [];
  let fail = true;
  const leave = createLeaveGuard(async () => {
    if (fail) throw new Error('boom');
    return true;
  }, (m) => errors.push(m));
  let gone = 0;
  await leave(() => void gone++, (e) => `Could not close: ${e}`);
  assert.deepEqual(errors, ['Could not close: boom']);
  assert.equal(gone, 0);
  fail = false;
  await leave(() => void gone++, (e) => e);
  assert.equal(gone, 1);
});

test('a refusal does not leave, and does not report an error', async () => {
  const leave = createLeaveGuard(async () => false, () => assert.fail('no error expected'));
  await leave(() => assert.fail('must not leave'), (e) => e);
});

test('files still being added or exported are asked about first', async () => {
  const log: string[] = [];
  const d = deps({ log, settleFiles: async () => (log.push('files'), true) });
  assert.equal(await settleBeforeLeaving(d), true);
  assert.deepEqual(log, ['files', 'show a.pdf', 'ask a.pdf', 'show b.pdf', 'ask b.pdf', 'sessions']);
});

test('saying no about files still going keeps the app running and asks nothing more', async () => {
  const log: string[] = [];
  const d = deps({ log, settleFiles: async () => (log.push('files'), false) });
  assert.equal(await settleBeforeLeaving(d), false);
  assert.deepEqual(log, ['files']);
});
