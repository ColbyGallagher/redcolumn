import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workKey } from './documentJobs.ts';

test('work is kept apart by server as well as by person and project', () => {
  const on = (storageKey: string, userId: string) => workKey({ storageKey, userId }, 'upload', 'p1');
  assert.equal(on('https://office.example', 'ada'), on('https://office.example', 'ada'));
  // A restored copy has the same people and projects.
  assert.notEqual(on('https://office.example', 'ada'), on('https://copy.example', 'ada'));
  assert.notEqual(on('https://office.example', 'ada'), on('https://office.example', 'ben'));
});
