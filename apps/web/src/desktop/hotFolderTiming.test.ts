import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../settings/settings';
import { installHotFolderTiming } from './hotFolderTiming';

test('the hot folder timing goes to the desktop app at start and when Preferences change it, not on other changes', () => {
  let current: Settings = { ...DEFAULT_SETTINGS };
  const listeners: (() => void)[] = [];
  const source = { get: () => current, subscribe: (l: () => void) => (listeners.push(l), () => true) };
  const sent: { settleSeconds: number; pollSeconds: number }[] = [];
  installHotFolderTiming({ setHotFolderTiming: (t) => sent.push(t) }, source);
  assert.deepEqual(sent, [{ settleSeconds: 2, pollSeconds: 0 }]);
  current = { ...current, theme: 'light' as Settings['theme'] };
  listeners.forEach((l) => l());
  assert.equal(sent.length, 1, 'another preference: nothing sent');
  current = { ...current, hotFolderSettleSeconds: 5, hotFolderPollSeconds: 30 };
  listeners.forEach((l) => l());
  assert.deepEqual(sent.at(-1), { settleSeconds: 5, pollSeconds: 30 });
  // In the browser there is no desktop app: nothing to send, nothing listened to.
  installHotFolderTiming(null, source);
  assert.equal(listeners.length, 1);
});
