import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createBackupCalls, type BackupCallsOptions } from './backup-calls';

const SHA = 'a'.repeat(64);

/** Backups that record what they are asked, over dialogs that answer what `picks` holds. */
function calls(more: Partial<BackupCallsOptions<string>['backups']> = {}, computer: { needsTerms: boolean; blocked: 'network_drive' | null } = { needsTerms: false, blocked: null }) {
  const asked: unknown[][] = [];
  const picks: (string | null)[] = [];
  const logged: string[] = [];
  const say = (name: string, answer: unknown = { ok: true }) => async (...args: unknown[]) => (asked.push([name, ...args]), answer as never);
  const backups: BackupCallsOptions<string>['backups'] = {
    status: say('status', { folder: null }),
    chooseFolder: say('chooseFolder'),
    recoveryKey: say('recoveryKey', 'AAAA-BBBB'),
    confirmRecoveryKey: say('confirmRecoveryKey'),
    backUpNow: say('backUpNow'),
    verify: say('verify', { ok: true, result: { backups: [{ name: 'b1', problem: null }], damaged: ['x', 'y'], missing: ['z'] } }),
    cancelVerify: () => void asked.push(['cancelVerify']),
    list: say('list', { ok: true, backups: [] }),
    restorable: say('restorable', { ok: true, stores: [] }),
    restore: say('restore', { ok: false, code: 'cancelled' }),
    cancelRestore: () => void asked.push(['cancelRestore']),
    setAside: say('setAside', []),
    putBack: say('putBack'),
    deleteSetAside: say('deleteSetAside'),
    acceptLeftOut: say('acceptLeftOut'),
    saveRecoveryKey: say('saveRecoveryKey'),
    decide: say('decide'),
    remove: say('remove'),
    finishRestore: say('finishRestore', { phase: 'stopped' }),
    restoreChoices: say('restoreChoices', []),
    chooseRestore: say('chooseRestore'),
    restoreOutcome: say('restoreOutcome', null),
    clearRestoreOutcome: say('clearRestoreOutcome', undefined),
    ...more,
  };
  const made = createBackupCalls<string>({
    backups,
    pickFolder: async (purpose, from) => (asked.push(['pickFolder', purpose, from]), picks.shift() ?? null),
    pickKeyFile: async (from) => (asked.push(['pickKeyFile', from]), picks.shift() ?? null),
    keyFile: (key) => `key: ${key}`,
    restoreCheck: async () => computer,
    log: (event) => logged.push(event),
  });
  const call = (channel: keyof typeof made, input?: unknown) => made[channel](input, 'window 1');
  return { call, asked, picks, logged };
}

const PARENT = path.join(path.parse(process.cwd()).root, 'Fictional Drive', 'Backups');

test('a folder is one picked in the dialog, and the page is given its label alone', async () => {
  const c = calls();
  assert.deepEqual(await c.call('host:backup-use-folder', {}), { ok: false, code: 'choose_folder_again' });
  c.picks.push(PARENT);
  const label = (await c.call('host:backup-choose-folder', 'C:\\elsewhere')) as { name: string };
  assert.equal(label.name, 'Backups');
  assert.ok(!JSON.stringify(label).includes('Fictional Drive'));
  // A closed dialog keeps the earlier choice. A folder named by the page is not looked at.
  assert.equal(await c.call('host:backup-choose-folder'), null);
  await c.call('host:backup-use-folder', { recoveryKey: 'typed', folder: 'C:\\elsewhere' });
  assert.deepEqual(c.asked.at(-1), ['chooseFolder', PARENT, { recoveryKey: 'typed', newRecoveryKey: undefined, loseKey: undefined, replaceDamagedState: undefined }]);
  assert.deepEqual(c.asked.filter(([name]) => name === 'chooseFolder').length, 1);
});

test('the folder to restore from is its own choice', async () => {
  const c = calls();
  c.picks.push(PARENT);
  await c.call('host:backup-choose-folder');
  const input = { store: 's', name: 'n', recoveryKey: 'key', confirmOldHostOff: true };
  assert.deepEqual(await c.call('host:restore-list', 'key'), { ok: false, code: 'choose_folder_again' });
  assert.deepEqual(await c.call('host:restore', input), { ok: false, code: 'choose_folder_again' });
  const other = path.join(PARENT, 'other');
  c.picks.push(other);
  await c.call('host:restore-choose-folder');
  assert.deepEqual(c.asked.at(-1), ['pickFolder', 'restore', 'window 1']);
  await c.call('host:restore-list', 'key');
  assert.deepEqual(c.asked.at(-1), ['restorable', other, 'key']);
  await c.call('host:restore', { ...input, folder: 'C:\\elsewhere' });
  assert.deepEqual(c.asked.at(-1), ['restore', { folder: other, ...input }]);
});

test('what the page sends is checked before anything is asked', async () => {
  const c = calls();
  const long = 'x'.repeat(201);
  const restore = { store: 's', name: 'n', recoveryKey: 'key', confirmOldHostOff: true };
  for (const [channel, input] of [
    ['host:backup-use-folder', 'text'],
    ['host:backup-use-folder', { recoveryKey: 7 }],
    ['host:backup-use-folder', { newRecoveryKey: 'yes' }],
    ['host:backup-use-folder', { newRecoveryKey: true, loseKey: 'yes' }],
    ['host:backup-confirm-recovery-key', undefined],
    ['host:backup-confirm-recovery-key', long],
    ['host:restore-list', ['key']],
    ['host:restore', null],
    ['host:restore', { ...restore, confirmOldHostOff: 'yes' }],
    ['host:restore', { ...restore, store: '' }],
    ['host:restore', { ...restore, name: long }],
    ['host:set-aside-put-back', 5],
    ['host:set-aside-delete', ''],
    ['host:set-aside-delete', { id: 'two', loseKey: 'yes' }],
    ['host:backup-accept-left-out', [{ sha256: SHA }]],
  ] as const) {
    assert.deepEqual(await c.call(channel, input), { ok: false, code: 'invalid_request' }, `${channel} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(c.asked, []);
});

test('each call reaches its own, and a check answers in names and counts', async () => {
  const c = calls();
  const files = [{ sha256: SHA, reason: 'missing', uses: [{ project: 'Fictional Tower' }] }];
  await c.call('host:backup-status');
  await c.call('host:backup-now');
  await c.call('host:backup-list');
  await c.call('host:backup-cancel-check');
  await c.call('host:restore-cancel');
  await c.call('host:backup-confirm-recovery-key', 'BBBB');
  await c.call('host:set-aside-put-back', 'one');
  await c.call('host:set-aside-delete', 'two');
  await c.call('host:backup-accept-left-out', files);
  assert.deepEqual(c.asked, [['status'], ['backUpNow'], ['list'], ['cancelVerify'], ['cancelRestore'], ['confirmRecoveryKey', 'BBBB'], ['putBack', 'one'], ['deleteSetAside', 'two'], ['acceptLeftOut', files]]);
  assert.deepEqual(await c.call('host:backup-recovery-key'), { ok: true, key: 'AAAA-BBBB' });
  assert.deepEqual(await c.call('host:set-aside'), { ok: true, workspaces: [] });
  assert.deepEqual(await c.call('host:backup-check'), { ok: true, backups: [{ name: 'b1', problem: null }], damaged: 2, missing: 1 });
});

test('an error’s own words never reach the page or the log', async () => {
  const boom = async () => Promise.reject(new Error(`EPERM ${PARENT}`));
  const c = calls({ status: boom, recoveryKey: boom, setAside: boom });
  assert.deepEqual(await c.call('host:backup-recovery-key'), { ok: false, code: 'unexpected' });
  assert.deepEqual(await c.call('host:set-aside'), { ok: false, code: 'unexpected' });
  await assert.rejects(c.call('host:backup-status'), { message: 'unexpected' });
  assert.deepEqual(c.logged, ['backup_call_failed', 'backup_call_failed', 'backup_call_failed']);
});

test('the recovery key is saved where the dialog says, and names to decide or remove are checked', async () => {
  const c = calls();
  assert.deepEqual(await c.call('host:backup-save-recovery-key', 'C:\\elsewhere'), { ok: true, saved: false });
  c.picks.push(PARENT);
  assert.deepEqual(await c.call('host:backup-save-recovery-key'), { ok: true, saved: true });
  assert.equal(c.asked.at(-1)![1], PARENT);
  for (const bad of [[], 'name', [7], ['x'.repeat(201)]]) assert.deepEqual(await c.call('host:backup-decide', bad), { ok: false, code: 'invalid_request' });
  await c.call('host:backup-decide', ['a', 'b']);
  await c.call('host:backup-remove', 'a');
  assert.deepEqual(c.asked.slice(-2), [['decide', ['a', 'b']], ['remove', 'a']]);
});

test('a restore on a computer that does not host yet needs the terms agreed, and a folder that can be used', async () => {
  const input = { store: 's', name: 'n', recoveryKey: 'key', confirmOldHostOff: true };
  const ready = async (computer: Parameters<typeof calls>[1]) => {
    const c = calls({}, computer);
    c.picks.push(PARENT);
    await c.call('host:restore-choose-folder');
    return c;
  };
  const fresh = await ready({ needsTerms: true, blocked: null });
  assert.deepEqual(await fresh.call('host:restore', input), { ok: false, code: 'terms_not_accepted' });
  assert.deepEqual(await fresh.call('host:restore', { ...input, termsAccepted: 'yes' }), { ok: false, code: 'terms_not_accepted' });
  assert.ok(!fresh.asked.some(([name]) => name === 'restore'));
  await fresh.call('host:restore', { ...input, termsAccepted: true });
  assert.deepEqual(fresh.asked.at(-1), ['restore', { folder: PARENT, ...input }]);
  const blocked = await ready({ needsTerms: true, blocked: 'network_drive' });
  assert.deepEqual(await blocked.call('host:restore', { ...input, termsAccepted: true }), { ok: false, code: 'network_drive' });
  assert.ok(!blocked.asked.some(([name]) => name === 'restore'));
});

test('what a restore left unfinished is finished, or chosen between, and how one went is read once', async () => {
  const c = calls();
  assert.deepEqual(await c.call('host:restore-finish'), { ok: true });
  assert.deepEqual(await c.call('host:restore-choices'), { ok: true, workspaces: [] });
  assert.deepEqual(await c.call('host:restore-choose', 7), { ok: false, code: 'invalid_request' });
  await c.call('host:restore-choose', 'one');
  assert.deepEqual(c.asked.at(-1), ['chooseRestore', 'one']);
  assert.equal(await c.call('host:restore-outcome'), null);
  await c.call('host:restore-outcome-seen');
  assert.deepEqual(c.asked.at(-1), ['clearRestoreOutcome']);
  const still = calls({ status: async () => ({ restoreUnfinished: true }) as never });
  assert.deepEqual(await still.call('host:restore-finish'), { ok: false, code: 'restore_unfinished' });
});
