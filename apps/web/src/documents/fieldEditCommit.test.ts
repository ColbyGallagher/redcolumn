import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeystrokeFilter } from './keystrokeFilter.ts';
import { closeEdit, keyAction, settleTyped } from './fieldEditCommit.ts';

const key = (over: Partial<Parameters<typeof keyAction>[0]> = {}) => ({ key: 'Enter', ctrlKey: false, isComposing: false, keyCode: 13, ...over });

test('Enter or Escape while an IME composes only confirms the composition', () => {
  // Old logic: keys() committed on Enter and cancelled on Escape whatever the IME was doing, losing the composed text.
  assert.equal(keyAction(key(), true, false), 'ignore');
  assert.equal(keyAction(key({ isComposing: true }), false, false), 'ignore');
  assert.equal(keyAction(key({ keyCode: 229 }), false, false), 'ignore');
  assert.equal(keyAction(key({ key: 'Escape', isComposing: true }), false, false), 'ignore');
  assert.equal(keyAction(key({ key: 'Tab', keyCode: 229 }), false, false), 'ignore');
});

test('keys outside a composition: Enter keeps, Escape cancels, Enter in a multi-line box is a new line unless Ctrl', () => {
  assert.equal(keyAction(key(), false, false), 'commit');
  assert.equal(keyAction(key({ key: 'Escape' }), false, false), 'cancel');
  assert.equal(keyAction(key(), false, true), 'pass');
  assert.equal(keyAction(key({ ctrlKey: true }), false, true), 'commit');
  assert.equal(keyAction(key({ key: 'a' }), false, false), 'pass');
});

/** A filter whose box refuses to take text while composing, as the editor's does. */
function composingFilter(initial: string, ask: (b: string, a: string) => Promise<boolean>) {
  const state = { current: false };
  const box = { text: initial };
  const f = new KeystrokeFilter(initial, ask, (text) => {
    if (state.current) return false;
    box.text = text;
    return true;
  });
  return { f, state, box };
}

test('blur during a composition commits the composed text', async () => {
  // Old logic: finishTyped awaited whenSettled() without typing the box's text, so it resolved to the text before the composition.
  const { f, state } = composingFilter('12', async () => true);
  state.current = true;
  assert.equal(await settleTyped(f, state, '12日本'), '12日本');
  assert.equal(state.current, false);
});

test('composed text the script refuses is not kept when the editor finishes', async () => {
  const { f, state } = composingFilter('12', async (_b, a) => /^\d*$/.test(a));
  state.current = true;
  assert.equal(await settleTyped(f, state, '12a3'), '12');
});

test('finishing outside a composition does not retype the box', async () => {
  let asked = 0;
  const { f, state } = composingFilter('12', async () => (asked++, true));
  assert.equal(await settleTyped(f, state, '12'), '12');
  assert.equal(asked, 0);
});

test('no settle is left stuck after a composition ends by commit: whenSettled resolves and the filter takes later text', async () => {
  // A refusal deferred during the composition must not leave whenSettled waiting or the filter holding a stale view.
  const { f, state, box } = composingFilter('1', async (_b, a) => /^\d*$/.test(a));
  f.type('1a');
  state.current = true;
  const done = await Promise.race([settleTyped(f, state, '1a2'), new Promise<string>((r) => setTimeout(() => r('STUCK'), 500))]);
  assert.equal(done, '12');
  // The editor is closing; the box is told the final text once the composition is over.
  assert.equal(box.text, '12');
  f.type('12');
  assert.equal(await f.whenSettled(), '12');
});

test('a late reply from the previous field does not close the field that replaced it', () => {
  const a = { pane: 'a', name: 'A', widget: 0 };
  const b = { pane: 'a', name: 'B', widget: 0 };
  // Old logic: setFormFieldEdit(null) ran whichever field was being edited by then.
  assert.deepEqual(closeEdit(b, a), b);
  assert.equal(closeEdit(a, a), null);
  assert.equal(closeEdit(null, a), null);
  assert.deepEqual(closeEdit({ ...a, widget: 1 }, a), { ...a, widget: 1 });
  assert.deepEqual(closeEdit({ ...a, pane: 'b' }, a), { ...a, pane: 'b' });
});
