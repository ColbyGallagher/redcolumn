import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareBaseline, helpName, isDocumented, parseCommands, refilled, tocIds } from './check-help-coverage.mjs';

test('commands are read with their labels', () => {
  const src = `cmd('file.stapler', 'File', msg('Stapler…'), a.stapler),\n cmd('edit.x', 'Edit', msg("It's"), f)`;
  assert.deepEqual(parseCommands(src), [
    { id: 'file.stapler', label: 'Stapler…' },
    { id: 'edit.x', label: "It's" },
  ]);
});

test('the help name drops the ellipsis and the Experimental tag', () => {
  assert.equal(helpName('Portals… (Experimental)'), 'Portals');
  assert.equal(helpName('Save As…'), 'Save As');
});

test('a command is documented by a bold name or the end of a menu path', () => {
  assert.equal(isDocumented('Stapler…', 'Click **Stapler…** to join files.'), true);
  assert.equal(isDocumented('Stapler…', 'Choose {{File > Stapler…}}.'), true);
  assert.equal(isDocumented('Stapler…', 'Choose {{File > Stapler}}.'), true);
  assert.equal(isDocumented('Stapler…', 'The stapler joins files.'), false);
  assert.equal(isDocumented('Close', 'Choose {{File > Close All}}.'), false);
  assert.equal(isDocumented('Same Height', '**Same Width / Same Height / Same Size** match them.'), true);
  assert.equal(isDocumented('Same Size', '**Same Width / Same Height** match them.'), false);
});

test('a new undocumented command is reported, and a documented one must leave the list', () => {
  assert.deepEqual(compareBaseline(['a', 'c'], ['a']), { added: ['c'], resolved: [] });
  assert.deepEqual(compareBaseline([], ['a']), { added: [], resolved: ['a'] });
  assert.deepEqual(compareBaseline(['a'], ['a']), { added: [], resolved: [] });
});

test('an id added to the list since the base branch is reported', () => {
  assert.deepEqual(refilled(['a', 'new'], ['a', 'b']), ['new']);
});

test('page ids are read from the table of contents', () => {
  assert.deepEqual(tocIds(`{ id: 'open', title: 'Open' }, { title: 'X', children: [{ id: 'tool-line', title: 'L' }] }`), ['open', 'tool-line']);
});
