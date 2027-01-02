import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandKeywords } from './searchKeywords.ts';

test('everyday words map to the command people mean', () => {
  assert.ok(commandKeywords('tool.calibrate').split(' ').includes('scale'));
  assert.ok(commandKeywords('file.preferences').split(' ').includes('settings'));
  assert.ok(commandKeywords('file.print').split(' ').includes('plot'));
});

test('a command with no extra words has none', () => {
  assert.equal(commandKeywords('file.save'), '');
  assert.equal(commandKeywords('no.such.command'), '');
});

test('searching "projects" still finds the Collaborate panel', () => {
  assert.ok(commandKeywords('window.projects').split(' ').includes('projects'));
});
