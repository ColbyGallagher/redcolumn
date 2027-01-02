import assert from 'node:assert/strict';
import test from 'node:test';
import { markupNote, notePosition } from './markupNote.ts';

const theirs = { ownerUserId: 'rey', userId: 'ada', author: 'Rey Reviewer' };

test('names the author of someone else’s markup, and says when it may not be edited', () => {
  assert.deepEqual(markupNote({ ...theirs, mayEdit: true }), { author: 'Rey Reviewer', denied: false });
  assert.deepEqual(markupNote({ ...theirs, mayEdit: false }), { author: 'Rey Reviewer', denied: true });
});

test('says nothing of one’s own markup, or of one with no record', () => {
  assert.equal(markupNote({ ...theirs, userId: 'rey', mayEdit: true }), null);
  assert.equal(markupNote({ ...theirs, userId: 'rey', mayEdit: false }), null);
  assert.equal(markupNote({ ...theirs, ownerUserId: undefined, mayEdit: true }), null);
});

test('the note never lies under the pointer, and stays in the window', () => {
  const size = { width: 200, height: 50 };
  const win = { width: 1000, height: 800 };
  for (const pointer of [{ x: 10, y: 10 }, { x: 990, y: 10 }, { x: 10, y: 790 }, { x: 990, y: 790 }, { x: 500, y: 400 }]) {
    const { left, top } = notePosition(pointer, size, win);
    const under = pointer.x >= left && pointer.x <= left + size.width && pointer.y >= top && pointer.y <= top + size.height;
    assert.equal(under, false, JSON.stringify(pointer));
    assert.ok(left >= 0 && left + size.width <= win.width && top >= 0 && top + size.height <= win.height, JSON.stringify({ pointer, left, top }));
  }
});
