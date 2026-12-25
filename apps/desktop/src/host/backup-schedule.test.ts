import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from '../../test/backup-runner-helpers';
import { RunnerError } from './backup-reason';
import { statusOfState, type BackupStatus } from './backup-runner';
import { backupWarnings, BackupScheduler, isDue, lastSlot, retryDelayMs } from './backup-schedule';
import { emptyState } from './backup-state';

// Times of day are local, so these are written as local times.
const at = (day: number, hour: number, minute = 0) => new Date(2030, 0, day, hour, minute);
const status = (changes: Partial<BackupStatus> = {}): BackupStatus => ({
  ...statusOfState(emptyState()),
  folder: 'chosen',
  since: at(1, 9).toISOString(),
  ...changes,
});
const succeeded = (when: Date) => status({ lastSuccess: when.toISOString() });
const failed = (failures: number, when: Date) => status({ failures, lastAttempt: when.toISOString() });

test('the daily time is today, or yesterday until it comes', () => {
  assert.deepEqual(lastSlot('12:30', at(5, 13)), at(5, 12, 30));
  assert.deepEqual(lastSlot('12:30', at(5, 12, 29)), at(4, 12, 30));
});

test('a backup is due at its time, and at once when one was missed', () => {
  assert.equal(isDue(succeeded(at(4, 12, 30)), '12:30', at(5, 12, 29)), false);
  assert.equal(isDue(succeeded(at(4, 12, 30)), '12:30', at(5, 12, 30)), true);
  // Off for three days, started in the morning.
  assert.equal(isDue(succeeded(at(2, 12, 30)), '12:30', at(5, 8)), true);
  assert.equal(isDue(status(), '12:30', at(1, 9)), true);
  assert.equal(isDue(status({ folder: null }), '12:30', at(1, 9)), false);
  // The clock was a day ahead when the last one was made.
  assert.equal(isDue(succeeded(at(6, 13)), '12:30', at(5, 13)), true);
});

test('failures wait longer, but not for ever and not for a clock set back', () => {
  assert.deepEqual([0, 1, 2, 3, 30].map(retryDelayMs), [0, 300_000, 900_000, 3_600_000, 3_600_000]);
  assert.equal(isDue(failed(1, at(5, 13)), '12:30', at(5, 13, 4)), false);
  assert.equal(isDue(failed(1, at(5, 13)), '12:30', at(5, 13, 5)), true);
  assert.equal(isDue(failed(9, at(5, 13)), '12:30', at(5, 13, 59)), false);
  assert.equal(isDue(failed(9, at(5, 13)), '12:30', at(5, 14)), true);
  assert.equal(isDue(failed(9, at(9, 13)), '12:30', at(5, 14)), true);
});

test('warnings', () => {
  assert.deepEqual(backupWarnings(succeeded(at(5, 12)), at(7, 12)), []);
  assert.deepEqual(backupWarnings(succeeded(at(5, 12)), at(7, 13)), ['stale']);
  assert.deepEqual(backupWarnings(succeeded(at(5, 12)), at(12, 13)), ['very_stale']);
  // Never backed up: counted from when the folder was chosen.
  assert.deepEqual(backupWarnings(status(), at(4, 9)), ['stale']);
  const bad = { ...succeeded(at(5, 12)), nearLimit: true, missing: ['a'], incomplete: ['b'], unreadable: ['c'] };
  assert.deepEqual(backupWarnings(bad, at(5, 13)), ['near_limit', 'clean_up_stopped', 'incomplete', 'unreadable']);
  assert.equal(statusOfState({ ...emptyState(), limitUsed: 0.8 }).nearLimit, true);
  assert.equal(statusOfState({ ...emptyState(), limitUsed: 0.79 }).nearLimit, false);
});

test('the scheduler backs up when due, waits after a failure, and not while the host is off', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { now: at(5, 8) };
  let running = false;
  let current = succeeded(at(4, 12, 30));
  const calls: string[] = [];
  let fails = true;
  const scheduler = new BackupScheduler({
    client: {
      async backUp({ kind }) {
        calls.push(kind);
        if (fails) throw new Error('process_crashed');
        current = succeeded(clock.now);
        return { name: 'made', status: current };
      },
      release: () => {},
    },
    status: async () => current,
    request: async () => (running ? { ...request(), time: '12:30' } : null),
    onProblem: () => {},
    now: () => clock.now,
  });
  const tick = async (when: Date) => {
    clock.now = when;
    t.mock.timers.tick(60_000);
    await scheduler.check();
  };
  scheduler.start();
  await scheduler.check();
  await tick(at(5, 12, 30));
  assert.deepEqual(calls, [], 'not running');
  running = true;
  await tick(at(5, 12, 31));
  assert.deepEqual(calls, ['scheduled']);
  // Nothing was saved by a process that could not start: the scheduler still waits.
  await tick(at(5, 12, 33));
  assert.equal(calls.length, 1);
  fails = false;
  await tick(at(5, 12, 36));
  assert.equal(calls.length, 2);
  await tick(at(5, 12, 37));
  assert.equal(calls.length, 2);
  // Asleep over the next day's time: made on waking.
  clock.now = at(7, 9);
  await scheduler.check();
  assert.equal(calls.length, 3);
  scheduler.stop();
});

test('a success dated ahead of now is not one to rely on', () => {
  assert.deepEqual(backupWarnings(succeeded(at(5, 12, 5)), at(5, 12)), []);
  assert.deepEqual(backupWarnings(succeeded(at(5, 12, 6)), at(5, 12)), ['stale']);
  assert.deepEqual(backupWarnings(succeeded(at(30, 12)), at(5, 12)), ['stale']);
});

test('clean-ups or checks that keep failing are warned about', () => {
  const fine = succeeded(at(5, 12));
  assert.deepEqual(backupWarnings({ ...fine, cleanupFailures: 2, checkFailures: 2 }, at(5, 13)), []);
  assert.deepEqual(backupWarnings({ ...fine, cleanupFailures: 3 }, at(5, 13)), ['upkeep_failing']);
  assert.deepEqual(backupWarnings({ ...fine, checkFailures: 3 }, at(5, 13)), ['upkeep_failing']);
});

test('the scheduler passes on what goes wrong', async () => {
  const problems: string[] = [];
  const clock = { now: at(5, 13) };
  let status: () => Promise<BackupStatus> = () => Promise.reject(new RunnerError('state_lost', 'data'));
  let backUp = (): Promise<never> => Promise.reject(new RunnerError('process_crashed'));
  const scheduler = new BackupScheduler({
    client: { backUp: () => backUp(), release: () => {} },
    status: () => status(),
    request: async () => ({ ...request(), time: '12:30' }),
    onProblem: (reason) => problems.push(reason.code),
    now: () => clock.now,
  });
  await scheduler.check();
  status = async () => succeeded(at(4, 12, 30));
  await scheduler.check();
  assert.deepEqual(problems, ['state_lost', 'process_crashed']);
  // Another kind is being made, or the app is closing: nothing is wrong, and nothing to wait out.
  clock.now = at(5, 14);
  for (const code of ['busy', 'cancelled'] as const) {
    backUp = () => Promise.reject(new RunnerError(code));
    await scheduler.check();
  }
  let asked = 0;
  backUp = () => (asked++, Promise.reject(new RunnerError('busy')));
  await scheduler.check();
  assert.equal(asked, 1);
  assert.deepEqual(problems, ['state_lost', 'process_crashed']);
});

test('damage a check found in the backups is warned about', () => {
  assert.deepEqual(backupWarnings({ ...succeeded(at(5, 12)), damaged: 1 }, at(5, 13)), ['damaged']);
});
