import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMarkupClip, markupClipText, pasteSource } from './markupClipboard.ts';

test('the marker is recognised only in its exact form', () => {
  assert.equal(markupClipText(3), 'redcolumn markups (3)');
  assert.equal(isMarkupClip('redcolumn markups (1)'), true);
  assert.equal(isMarkupClip('redcolumn markups (125)'), true);
  for (const text of ['', 'redcolumn markups', 'redcolumn markups (0)', 'redcolumn markups ()', 'redcolumn markups (1) are attached', 'redcolumn markups (1)\nsecond line', 'See redcolumn markups (1)']) {
    assert.equal(isMarkupClip(text), false, JSON.stringify(text));
  }
});

test('markups are pasted while they are what was copied last', () => {
  assert.equal(pasteSource({ text: 'redcolumn markups (2)', hasImage: false }, { hasMarkups: true, copyReachedSystem: true }), 'markups');
  // The marker may be read before the write is known to have succeeded.
  assert.equal(pasteSource({ text: 'redcolumn markups (2)', hasImage: false }, { hasMarkups: true, copyReachedSystem: false }), 'markups');
  assert.equal(pasteSource({ text: '', hasImage: false }, { hasMarkups: true, copyReachedSystem: true }), 'markups');
  assert.equal(pasteSource({ text: '', hasImage: false }, { hasMarkups: true, copyReachedSystem: false }), 'markups');
});

test('text copied on its own or since the markups pastes as a text box', () => {
  assert.equal(pasteSource({ text: 'meeting notes', hasImage: false }, { hasMarkups: true, copyReachedSystem: true }), 'text');
  assert.equal(pasteSource({ text: 'redcolumn markups are attached', hasImage: false }, { hasMarkups: true, copyReachedSystem: true }), 'text');
  assert.equal(pasteSource({ text: 'hello from clipboard', hasImage: false }, { hasMarkups: false, copyReachedSystem: false }), 'text');
  // Whitespace-only text does not create an empty text box or paste stale markups.
  assert.equal(pasteSource({ text: '   \n\t ', hasImage: false }, { hasMarkups: true, copyReachedSystem: true }), 'nothing');
  assert.equal(pasteSource({ text: '   ', hasImage: false }, { hasMarkups: false, copyReachedSystem: false }), 'nothing');
});

test('when the copy never reached the system clipboard, its older text does not block the paste', () => {
  assert.equal(pasteSource({ text: 'older text', hasImage: false }, { hasMarkups: true, copyReachedSystem: false }), 'markups');
});

test('a picture is pasted as a picture, whatever else came with it', () => {
  assert.equal(pasteSource({ text: '', hasImage: true }, { hasMarkups: true, copyReachedSystem: true }), 'image');
  assert.equal(pasteSource({ text: '', hasImage: true }, { hasMarkups: false, copyReachedSystem: false }), 'image');
  assert.equal(pasteSource({ text: 'a caption', hasImage: true }, { hasMarkups: true, copyReachedSystem: true }), 'image');
  // A picture left beside our marker is not what was copied.
  assert.equal(pasteSource({ text: 'redcolumn markups (1)', hasImage: true }, { hasMarkups: true, copyReachedSystem: true }), 'markups');
});
