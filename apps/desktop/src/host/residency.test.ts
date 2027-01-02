import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostView } from './bridge';
import { createResidency, quittingModel, trayModel, type TrayModel } from './residency';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const english = (text: string) => text;
const ids = (view: HostView) => trayModel(view, english).actions.map((a) => a.id);

test('the menu says what hosting is doing and offers what can be done', () => {
  assert.equal(trayModel({ phase: 'running', people: 3 }, english).status, 'Hosting. People connected: 3');
  assert.equal(trayModel({ phase: 'running', people: 0 }, english).status, 'Hosting. Nobody else is connected yet.');
  // Where nobody is connected, the words are those of the hosting window.
  for (const [more, expected] of [
    [{ reachable: false }, 'Hosting. Only this computer can use it.'],
    [{ others: 'local' }, 'Hosting. Only this computer can use it.'],
    [{ others: 'shut' }, 'Hosting. Windows may be keeping others out.'],
    [{ others: 'waiting' }, 'Hosting. Waiting for the first person to connect.'],
    [{ others: 'nobody' }, 'Hosting. Nobody else is connected yet.'],
  ] as const) {
    assert.equal(trayModel({ phase: 'running', people: 0, ...more }, english).status, expected);
  }
  assert.equal(trayModel({ phase: 'starting', step: 'waiting' }, english).status, 'Hosting stopped unexpectedly. Trying again…');
  assert.deepEqual(ids({ phase: 'running', reachable: true }), ['open', 'invite', 'stop', 'quit']);
  assert.deepEqual(ids({ phase: 'running', reachable: false }), ['open', 'stop', 'quit']);
  // Nor while Windows may be keeping others out.
  assert.deepEqual(ids({ phase: 'running', reachable: true, others: 'shut' }), ['open', 'stop', 'quit']);
  assert.deepEqual(ids({ phase: 'running', reachable: true, others: 'waiting' }), ['open', 'invite', 'stop', 'quit']);
  assert.deepEqual(ids({ phase: 'failed' }), ['open', 'retry', 'quit']);
  assert.deepEqual(ids({ phase: 'stopping' }), ['open', 'quit']);
});

function residency(first: HostView = { phase: 'not-set-up' }) {
  const state = { view: first, windows: 1, ending: false, resuming: false, said: false };
  const log: string[] = [];
  let tray: TrayModel | null = null;
  const made = createResidency({
    view: () => state.view,
    windows: () => state.windows,
    tray: (model) => (tray = model),
    notify: (text) => log.push(text),
    firstStillHosting: async () => !state.said && (state.said = true),
    quit: () => log.push('quit'),
    ending: () => state.ending,
    resuming: () => state.resuming,
    background: (on) => log.push(on ? 'background' : 'foreground'),
    t: english,
  });
  const to = (view: HostView) => {
    state.view = view;
    made.update();
  };
  const close = () => {
    state.windows = 0;
    return made.lastWindowClosed();
  };
  return { made, state, log, to, close, tray: () => tray };
}

const STILL = 'redcolumn is still hosting. It is in the notification area.';
const BROKEN = 'Hosting stopped because of a problem.';

test('with hosting off closing the last window is left to quit, and there is no icon', () => {
  for (const phase of ['not-set-up', 'stopped', 'setting-up', 'downloading', 'failed'] as const) {
    const r = residency();
    r.to({ phase });
    assert.equal(r.close(), false, phase);
    assert.equal(r.tray(), null);
    assert.deepEqual(r.log, []);
  }
});

test('while hosting the app stays, and says so the first time only', async () => {
  const r = residency();
  r.to({ phase: 'running', people: 0 });
  assert.ok(r.tray());
  assert.equal(r.close(), true);
  await settle();
  r.made.windowOpened();
  assert.equal(r.close(), true);
  await settle();
  assert.deepEqual(r.log, ['background', STILL, 'foreground', 'background']);
});

test('stopping from the icon with no window ends the app, once stopped', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  r.log.length = 0;
  r.to({ phase: 'stopping' });
  assert.ok(r.tray());
  assert.deepEqual(r.log, []);
  r.to({ phase: 'stopped' });
  assert.equal(r.tray(), null);
  assert.deepEqual(r.log, ['quit']);
});

test('stopping with a window open only removes the icon', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.to({ phase: 'stopped' });
  assert.equal(r.tray(), null);
  assert.deepEqual(r.log, []);
});

test('a crash with no window open is shown and can be tried again', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  r.log.length = 0;
  r.to({ phase: 'starting', step: 'waiting' });
  r.to({ phase: 'failed' });
  r.to({ phase: 'failed' });
  assert.deepEqual(r.log, [BROKEN]);
  assert.equal(r.tray()!.status, BROKEN);
  assert.ok(r.tray()!.actions.some((a) => a.id === 'retry'));
});

test('a start at sign-in that fails leaves the icon with Try again, not a hidden process', () => {
  const r = residency({ phase: 'stopped' });
  r.state.windows = 0;
  r.made.startInBackground();
  r.to({ phase: 'failed' });
  assert.ok(r.tray()!.actions.some((a) => a.id === 'retry'));
  assert.deepEqual(r.log, ['background', BROKEN]);
  // Looking again finds nothing set up.
  r.to({ phase: 'not-set-up' });
  assert.equal(r.tray(), null);
  assert.deepEqual(r.log, ['background', BROKEN, 'quit']);
});

test('hosting stopping for a Windows shutdown neither ends the app nor removes the icon', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  r.log.length = 0;
  r.state.ending = true;
  r.to({ phase: 'stopped' });
  assert.ok(r.tray());
  assert.deepEqual(r.log, []);
});

test('a start that never got to serve leaves closing the window to quit', () => {
  const r = residency({ phase: 'stopped' });
  r.to({ phase: 'starting' });
  r.to({ phase: 'failed' });
  assert.equal(r.tray(), null);
  assert.equal(r.close(), false);
});

test('a window opened before the start at sign-in got going is not taken for none', () => {
  const r = residency({ phase: 'stopped' });
  r.made.startInBackground();
  assert.equal(r.made.background(), false);
  r.to({ phase: 'running' });
  assert.equal(r.close(), true);
});

test('once the app is leaving, hosting stopping neither draws the icon again nor quits again', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  r.log.length = 0;
  r.state.ending = true;
  r.to({ phase: 'stopping' });
  r.to({ phase: 'stopped' });
  assert.deepEqual(r.log, []);
});

test('a window that is open keeps the app from being ended under it', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  // A window has appeared that nobody has told of yet.
  r.state.windows = 1;
  r.log.length = 0;
  r.to({ phase: 'stopped' });
  assert.deepEqual(r.log, []);
});

test('hosting that is off only while a called-off shutdown is waited out is still wanted', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.state.resuming = true;
  r.state.ending = true;
  r.to({ phase: 'stopped' });
  assert.equal(r.close(), true);
  assert.ok(r.tray());
  // The wait is over and hosting is being started again; a slow stop is still reported meanwhile.
  r.state.ending = false;
  r.log.length = 0;
  r.made.update();
  assert.deepEqual(r.log, []);
  r.state.resuming = false;
  r.to({ phase: 'running' });
  assert.ok(r.tray());
});

test('a stop that was under way when Windows spoke is taken up once the wait is over', () => {
  const r = residency();
  r.to({ phase: 'running' });
  r.close();
  r.to({ phase: 'stopping' });
  r.state.ending = true;
  r.to({ phase: 'stopped' });
  r.log.length = 0;
  r.state.ending = false;
  r.made.update();
  assert.equal(r.tray(), null);
  assert.deepEqual(r.log, ['quit']);
});

test('the icon can be drawn again, for another language', () => {
  const words: Record<string, string> = {};
  let tray: TrayModel | null = null;
  const made = createResidency({
    view: () => ({ phase: 'running', people: 0 }),
    windows: () => 1,
    tray: (model) => (tray = model),
    notify: () => {},
    firstStillHosting: async () => false,
    quit: () => {},
    ending: () => false,
    resuming: () => false,
    background: () => {},
    t: (english) => words[english] ?? english,
  });
  made.update();
  words.Quit = 'Beenden';
  made.redraw();
  assert.equal(tray!.actions.at(-1)!.label, 'Beenden');
});

test('while the app is quitting the icon says so and offers nothing', () => {
  assert.deepEqual(quittingModel(english), { status: 'Stopping…', actions: [] });
});

test('while a backup is restored the app stays in the notification area, says so, and goes when it is over', async () => {
  const r = residency();
  r.to({ phase: 'stopped', busy: 'restore' });
  assert.equal(r.close(), true);
  assert.equal(r.tray()!.status, 'Restoring a backup…');
  assert.deepEqual(r.tray()!.actions.map((a) => [a.id, a.label]), [['open', 'Open redcolumn'], ['stop', 'Stop the restore'], ['quit', 'Quit']]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(r.log, ['background', 'redcolumn is still restoring a backup. It is in the notification area.']);
  r.to({ phase: 'stopped' });
  assert.deepEqual(r.log.slice(2), ['quit']);
  assert.equal(r.tray(), null);
});

test('a workspace change keeps the app too, with nothing to stop', () => {
  const r = residency();
  r.to({ phase: 'stopping', busy: 'workspace' });
  r.to({ phase: 'stopped', busy: 'workspace' });
  assert.equal(r.close(), true);
  assert.equal(r.tray()!.status, 'Moving hosted data…');
  assert.deepEqual(r.tray()!.actions.map((a) => a.id), ['open', 'quit']);
});
