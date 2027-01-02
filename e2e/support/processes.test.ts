import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stillThere, tree, type Proc } from './processes.ts';

const proc = (pid: number, parent: number, started: string, path = 'app.exe'): Proc => ({ pid, parent, started: `2026-01-01T${started}Z`, path });
const numbers = (procs: Proc[]) => procs.map((p) => p.pid);

test('an app is its process, what that started, and theirs', () => {
  const rows = [proc(10, 1, '10:00:00'), proc(11, 10, '10:00:01'), proc(12, 11, '10:00:02'), proc(20, 1, '10:00:00')];
  assert.deepEqual(numbers(tree(rows, 10)), [10, 11, 12]);
});

test('a process older than the one holding its parent number is somebody else’s', () => {
  // 30 was started at 09:00 by an earlier holder of the number 11, which has ended. So was what 30 started.
  const rows = [proc(10, 1, '10:00:00'), proc(11, 10, '10:00:01'), proc(30, 11, '09:00:00'), proc(31, 30, '09:00:01')];
  assert.deepEqual(numbers(tree(rows, 10)), [10, 11]);
});

test('a number given out again is not the process that was counted', () => {
  const counted = [proc(10, 1, '10:00:00'), proc(11, 10, '10:00:01'), proc(12, 10, '10:00:01')];
  const rows = [
    proc(10, 1, '10:00:00'), // still there
    proc(11, 5, '10:05:00'), // the number again, later
    proc(12, 10, '10:00:01', 'other.exe'), // the number again, another program
  ];
  assert.deepEqual(numbers(stillThere(counted, rows)), [10]);
});
