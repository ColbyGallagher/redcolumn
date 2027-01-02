import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leftText, removedText, sameComputerName } from './removeText.ts';

test('the computer’s name is matched without regard to capitals, spaces around it or how accents are written', () => {
  assert.equal(sameComputerName('  studio pc ', 'Studio PC'), true);
  assert.equal(sameComputerName('Café PC', 'Café PC'), true);
  assert.equal(sameComputerName('Studio', 'Studio PC'), false);
  assert.equal(sameComputerName('', 'Studio PC'), false);
});

test('each kind of thing left has its own words, and only deleting says that data is gone', () => {
  assert.equal(new Set((['data', 'set_aside', 'program'] as const).map(leftText)).size, 3);
  assert.doesNotMatch(removedText('keep'), /deleted/);
  assert.match(removedText('delete'), /Backups .*not been touched/);
});
