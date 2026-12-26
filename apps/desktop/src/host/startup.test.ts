import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksToStop, createLoginItem, isStopRequest, startPlan, type LoginApi } from './startup';

test('a start without --hosting opens a window, offered or not', () => {
  assert.equal(startPlan(['redcolumn.exe'], false), 'window');
  assert.equal(startPlan(['redcolumn.exe', 'plan.pdf'], true), 'window');
});

test('a start at sign-in has no window, and ends at once where hosting is not offered', () => {
  assert.equal(startPlan(['redcolumn.exe', '--hosting'], true), 'background');
  assert.equal(startPlan(['redcolumn.exe', '--hosting'], false), 'nothing');
});

test('the installer’s request is the flag alone, so no link or file name can make it', () => {
  assert.equal(isStopRequest(['C:/app/redcolumn.exe', '--stop-hosting'], true), true);
  for (const argv of [
    ['redcolumn.exe'],
    // What a link with a quote in it could turn into: the link is still there beside the flag.
    ['redcolumn.exe', 'redcolumn:x', '--stop-hosting'],
    ['redcolumn.exe', '--stop-hosting', 'plan.pdf'],
    ['redcolumn.exe', '--combine', '--stop-hosting'],
    ['redcolumn.exe', 'C:/drawings/--stop-hosting'],
    ['redcolumn.exe', '--stop-hosting=1'],
    ['redcolumn.exe', '--user-data-dir=x', '--stop-hosting'],
  ]) assert.equal(isStopRequest(argv, true), false, argv.join(' '));
  // A run from source names the app’s folder first, and a test names its profile.
  assert.equal(isStopRequest(['electron.exe', '.', '--user-data-dir=x', '--stop-hosting'], false), true);
  assert.equal(isStopRequest(['electron.exe', '.', 'redcolumn:x', '--stop-hosting'], false), false);
});

test('a second copy asks to stop hosting only by saying exactly that', () => {
  assert.equal(asksToStop({ stopHosting: true }), true);
  for (const data of [undefined, null, 'stopHosting', 1, {}, { stopHosting: false }, { stopHosting: 1 }, { stopHosting: 'true' }]) {
    assert.equal(asksToStop(data), false, JSON.stringify(data));
  }
});

/** Windows' own list: an entry per program, which Task Manager can switch off. */
function windows() {
  const entry = { present: false, enabled: true };
  const calls: unknown[] = [];
  const api: LoginApi = {
    getLoginItemSettings: (options) => {
      calls.push(['get', options.args]);
      return { openAtLogin: entry.present, executableWillLaunchAtLogin: entry.present && entry.enabled };
    },
    setLoginItemSettings: (settings) => {
      calls.push(['set', settings]);
      entry.present = settings.openAtLogin;
      if (settings.enabled) entry.enabled = true;
    },
  };
  return { api, entry, calls };
}

test('the login item is read from Windows, also after Task Manager switched it off', () => {
  const w = windows();
  const item = createLoginItem(w.api, true);
  assert.equal(item.read(), false);
  assert.equal(item.write(true), true);
  assert.deepEqual(w.calls[1], ['set', { openAtLogin: true, args: ['--hosting'], enabled: true }]);
  w.entry.enabled = false;
  assert.equal(item.read(), false);
  // Turned on here again, it is switched on in Task Manager's list too.
  assert.equal(item.write(true), true);
  assert.equal(item.write(false), false);
});

test('a run from source has no login item and leaves Windows alone', () => {
  const w = windows();
  const item = createLoginItem(w.api, false);
  assert.equal(item.read(), null);
  assert.equal(item.write(true), null);
  assert.deepEqual(w.calls, []);
});
