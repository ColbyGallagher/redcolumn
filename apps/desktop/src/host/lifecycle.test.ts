import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createQuitGate, createQuitHold, createSessionEnd, hostingOn, installerHooks, keepComputerAwake, questionPending, quitQuestion, stopFromTray, stopForInstaller, stopForUpdate, stopQuestion, updateQuestion, type HostPhase, type QuitGateOptions } from './lifecycle';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const english = (text: string) => text;

test('the question before an update says how many others are connected', () => {
  assert.deepEqual(updateQuestion(2, english), {
    message: 'Stop hosting and update?',
    detail: 'People connected: 2\n\nTheir changes are kept on their computers and sync when you host again.',
    buttons: ['Stop hosting and update', 'Cancel'],
  });
  assert.match(updateQuestion(0, english).detail, /^Nobody else is connected\.\n/);
});

test('hosting is on while others are served or it is coming back', () => {
  const on: HostPhase[] = ['running', 'backing-up', 'starting', 'updating'];
  const off: HostPhase[] = ['not-set-up', 'downloading', 'setting-up', 'stopping', 'stopped', 'failed'];
  for (const phase of on) assert.equal(hostingOn(phase), true, phase);
  for (const phase of off) assert.equal(hostingOn(phase), false, phase);
});

test('the quit question names how many others are connected', () => {
  assert.deepEqual(quitQuestion(3, english), {
    message: 'Stop hosting and quit?',
    detail: 'People connected: 3\n\nTheir changes are kept on their computers and sync when you host again.',
    buttons: ['Stop hosting and quit', 'Cancel'],
  });
  assert.match(quitQuestion(0, english).detail, /^Nobody else is connected\.\n/);
});

function gate(more: Partial<QuitGateOptions> = {}, phase: HostPhase = 'running') {
  const log: unknown[] = [];
  let answer: ((yes: boolean) => void) | undefined;
  const before = createQuitGate({
    view: () => ({ phase, people: 3 }),
    pending: () => false,
    ask: (people) => {
      log.push(['ask', people]);
      return new Promise((resolve) => (answer = resolve));
    },
    // As app.quit does: the quit it starts comes through the gate before it returns.
    quit: () => {
      log.push('quit');
      log.push(['held', quit()]);
    },
    cancelled: () => log.push('cancelled'),
    ...more,
  });
  const quit = (ending = false) => {
    let held = false;
    before({ preventDefault: () => (held = true) }, ending);
    return held;
  };
  return { log, quit, answer: (yes: boolean) => answer!(yes) };
}

test('with hosting off a quit is not held and nothing is asked', () => {
  for (const phase of ['not-set-up', 'stopped', 'failed'] as const) {
    const g = gate({}, phase);
    assert.equal(g.quit(), false);
    assert.deepEqual(g.log, []);
  }
});

test('a quit while hosting waits for the answer, and asks once', async () => {
  const g = gate();
  assert.equal(g.quit(), true);
  assert.equal(g.quit(), true);
  g.answer(true);
  await settle();
  // The quit that follows goes through.
  assert.deepEqual(g.log, [['ask', 3], 'quit', ['held', false]]);
});

test('agreeing covers only the quit it was asked for', async () => {
  const g = gate();
  g.quit();
  g.answer(true);
  await settle();
  // Unsaved changes made while the question was up can still call that quit off. The next one asks.
  assert.equal(g.quit(), true);
  assert.deepEqual(g.log.at(-1), ['ask', 3]);
});

test('a window has a question to ask while it has unsaved changes and can still answer', () => {
  const window = { unsaved: true, confirmed: false, hung: false };
  assert.equal(questionPending([]), false);
  assert.equal(questionPending([window]), true);
  assert.equal(questionPending([{ ...window, unsaved: false }]), false);
  assert.equal(questionPending([{ ...window, confirmed: true }]), false);
  // A page that hung cannot ask, so it must not stand in front of the question about hosting.
  assert.equal(questionPending([{ ...window, hung: true }]), false);
  assert.equal(questionPending([{ ...window, hung: true }, window]), true);
});

test('keeping on hosting calls the quit off, and the next one asks again', async () => {
  const g = gate();
  g.quit();
  g.answer(false);
  await settle();
  assert.equal(g.quit(), true);
  assert.deepEqual(g.log, [['ask', 3], 'cancelled', ['ask', 3]]);
});

test('the questions about unsaved changes come first', () => {
  let unsaved = true;
  const g = gate({ pending: () => unsaved });
  assert.equal(g.quit(), false);
  assert.deepEqual(g.log, []);
  unsaved = false;
  assert.equal(g.quit(), true);
  assert.deepEqual(g.log, [['ask', 3]]);
});

test('nothing is asked while Windows is shutting down', () => {
  const g = gate();
  assert.equal(g.quit(true), false);
  assert.deepEqual(g.log, []);
});

test('a question that cannot be shown does not hold the app open', async () => {
  const g = gate({ ask: async () => Promise.reject(new Error('no dialog')) });
  g.quit();
  await settle();
  assert.deepEqual(g.log, ['quit', ['held', false]]);
});

function session(hosting = true) {
  const log: string[] = [];
  let asks = 0;
  // As the bridge does: every start and stop counts, whoever asked for it.
  const does = (what: string) => async () => {
    asks++;
    log.push(what);
  };
  const end = createSessionEnd({
    hosting: () => hosting,
    stop: does('stop'),
    start: does('start'),
    shutdown: async () => void log.push('shutdown'),
    asks: () => asks,
    over: () => log.push('over'),
    limitMs: 1000,
  });
  return { log, end, person: does('person') };
}

test('a session that is ending stops hosting at the first word of it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session();
  s.end.query();
  s.end.query();
  assert.equal(s.end.ending(), true);
  s.end.end();
  t.mock.timers.tick(5000);
  // A resume left waiting would show itself only after this.
  await settle();
  assert.deepEqual(s.log, ['stop', 'shutdown']);
  assert.equal(s.end.ending(), true);
});

test('a shutdown that was called off starts hosting again, and says when the wait is over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session();
  s.end.query();
  assert.equal(s.end.resuming(), true);
  t.mock.timers.tick(999);
  await settle();
  assert.deepEqual(s.log, ['stop']);
  t.mock.timers.tick(1);
  assert.equal(s.end.ending(), false);
  await settle();
  assert.deepEqual(s.log, ['stop', 'start', 'over']);
  assert.equal(s.end.resuming(), false);
});

test('a called-off shutdown with hosting off starts nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session(false);
  s.end.query();
  assert.equal(s.end.resuming(), false);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(s.log, ['over']);
});

test('starting or stopping hosting during the wait is the last word', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session();
  s.end.query();
  await s.person();
  // The session is evidently carrying on: quitting asks again, and nothing is owed.
  assert.equal(s.end.ending(), false);
  assert.equal(s.end.resuming(), false);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(s.log, ['stop', 'person', 'over']);
  // A later word from Windows is taken afresh.
  s.end.query();
  assert.equal(s.end.ending(), true);
});

/** Hosting whose stop takes until `stopped()` is called: it is off from the moment it is asked. */
function slowSession() {
  const log: string[] = [];
  let hosting = true;
  let asks = 0;
  let stopped = () => {};
  const end = createSessionEnd({
    hosting: () => hosting,
    stop: () => {
      asks++;
      hosting = false;
      log.push('stop');
      return new Promise<void>((resolve) => (stopped = resolve));
    },
    start: async () => {
      asks++;
      hosting = true;
      log.push('start');
    },
    shutdown: async () => void log.push('shutdown'),
    asks: () => asks,
    limitMs: 1000,
  });
  return { log, end, stopped: () => stopped(), hosting: () => hosting };
}

test('asked again while a called-off shutdown is still to be made good: hosting is started once, after the second is called off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = slowSession();
  s.end.query();
  t.mock.timers.tick(1000);
  // Windows asks again before the first stop has ended.
  s.end.query();
  assert.equal(s.end.resuming(), true);
  s.stopped();
  await settle();
  assert.equal(s.end.ending(), true);
  assert.deepEqual(s.log, ['stop'], 'nothing starts while Windows is asking');
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(s.log, ['stop', 'start']);
  assert.equal(s.hosting(), true);
  assert.equal(s.end.resuming(), false);
});

test('asked again while a called-off shutdown is still to be made good, and it happens: hosting is never started', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = slowSession();
  s.end.query();
  t.mock.timers.tick(1000);
  s.end.query();
  s.end.end();
  s.stopped();
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(s.log, ['stop', 'shutdown']);
});

test('asked again while the start after a called-off shutdown has only begun: that start is stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  let hosting = true;
  let asks = 0;
  const end = createSessionEnd({
    hosting: () => hosting,
    stop: async () => {
      asks++;
      hosting = false;
      log.push('stop');
    },
    // Reads its settings first: it does not count as hosting until later.
    start: () => {
      asks++;
      log.push('start');
      return new Promise(() => {});
    },
    shutdown: async () => void log.push('shutdown'),
    asks: () => asks,
    limitMs: 1000,
  });
  end.query();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(log, ['stop', 'start']);
  end.query();
  assert.deepEqual(log, ['stop', 'start', 'stop']);
  assert.equal(end.ending(), true);
  // Called off again: hosting is still owed its start.
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(log, ['stop', 'start', 'stop', 'start']);
});

test('the computer is kept awake only while others are served and it is wanted', async () => {
  const log: unknown[] = [];
  let phase: HostPhase = 'stopped';
  let keepAwake = true;
  let changed = () => {};
  keepComputerAwake(
    { onChange: (listener) => (changed = listener), settings: async () => ({ keepAwake }), current: () => ({ phase }) },
    { start: () => (log.push('start'), 7), stop: (id) => void log.push(['stop', id]) },
  );
  const to = async (next: HostPhase, wanted = true) => {
    phase = next;
    keepAwake = wanted;
    changed();
    await settle();
  };
  await to('starting');
  assert.deepEqual(log, []);
  await to('running');
  await to('backing-up');
  assert.deepEqual(log, ['start']);
  await to('stopped');
  assert.deepEqual(log, ['start', ['stop', 7]]);
  await to('running');
  await to('running', false);
  assert.deepEqual(log, ['start', ['stop', 7], 'start', ['stop', 7]]);
});

function update(more: { phase?: HostPhase; people?: number; yes?: boolean; mayStillRun?: boolean; limitMs?: number; stop?: () => Promise<unknown> } = {}) {
  const log: unknown[] = [];
  const stop = () =>
    stopForUpdate({
      current: () => ({ phase: more.phase ?? 'running', people: more.people }),
      ask: async (people) => (log.push(['ask', people]), more.yes ?? true),
      stop: more.stop ?? (async () => void log.push('stop')),
      mayStillRun: async () => more.mayStillRun ?? false,
      start: async () => void log.push('start'),
      marker: { set: async () => void log.push('mark'), clear: async () => void log.push('unmark') },
      limitMs: more.limitMs,
    });
  return { log, stop };
}

test('stopping for an update asks, says how many are connected, and marks hosting to be resumed', async () => {
  const u = update({ people: 3 });
  const resume = await u.stop();
  assert.ok(typeof resume === 'function');
  assert.deepEqual(u.log, [['ask', 3], 'stop', 'mark']);
  // The install was called off after all.
  resume();
  await settle();
  assert.deepEqual(u.log, [['ask', 3], 'stop', 'mark', 'unmark', 'start']);
});

test('saying no to stopping for an update changes nothing', async () => {
  const u = update({ yes: false });
  assert.equal(await u.stop(), 'declined');
  assert.deepEqual(u.log, [['ask', 0]]);
});

test('with hosting off an update asks nothing and nothing is resumed', async () => {
  // A damaged host.json leaves stop() in `failed`, with nothing running.
  for (const phase of ['stopped', 'not-set-up', 'failed'] as const) {
    const u = update({ phase });
    const resume = await u.stop();
    assert.ok(typeof resume === 'function', phase);
    resume();
    await settle();
    assert.deepEqual(u.log, ['stop'], phase);
  }
});

test('no update where something may still be running, or the stop takes too long', async () => {
  assert.equal(await update({ mayStillRun: true }).stop(), null);
  assert.equal(await update({ stop: () => new Promise(() => {}), limitMs: 1 }).stop(), null);
});

test('the installer is kept from running through whichever updater there is', () => {
  let updater: { installsOnQuit: () => boolean; holdInstallOnQuit: () => void } | null = null;
  const hooks = installerHooks(() => updater);
  assert.equal(hooks.installsOnQuit(), false);
  hooks.callOffInstall();
  let held = false;
  updater = { installsOnQuit: () => !held, holdInstallOnQuit: () => void (held = true) };
  assert.equal(hooks.installsOnQuit(), true);
  hooks.callOffInstall();
  assert.equal(hooks.installsOnQuit(), false);
});

/**
 * Quitting as Electron does it: `will-quit`, which may be held, then `quit`, where electron-updater
 * starts the installer.
 */
function quitting(outcome: string) {
  const log: string[] = [];
  let installs = true;
  let done!: () => void;
  const hold = createQuitHold({
    shutdown: () => {
      log.push('stopping');
      return new Promise((resolve) => (done = () => (log.push('stopped'), resolve(outcome))));
    },
    quit: () => quit(),
    installsOnQuit: () => installs,
    callOffInstall: () => (installs = false),
    relaunch: () => log.push('relaunch'),
    log: () => {},
  });
  const quit = () => {
    let held = false;
    hold.willQuit({ preventDefault: () => (held = true) });
    if (!held) log.push(installs ? 'installer' : 'quit');
  };
  return { log, hold, quit, done: () => done(), noUpdate: () => (installs = false) };
}

test('an installer that starts at quit starts only after hosting has stopped', async () => {
  const q = quitting('stopped');
  q.quit();
  q.quit();
  assert.deepEqual(q.log, ['stopping']);
  q.done();
  await settle();
  assert.deepEqual(q.log, ['stopping', 'stopped', 'installer']);
});

test('where the server may still run, the installer does not', async () => {
  for (const outcome of ['may_still_run', 'timed_out']) {
    const q = quitting(outcome);
    q.quit();
    q.done();
    await settle();
    assert.deepEqual(q.log, ['stopping', 'stopped', 'quit'], outcome);
  }
});

test('a launch while stopping starts the app again, but not beside an installer', async () => {
  for (const update of [false, true]) {
    const q = quitting('stopped');
    if (!update) q.noUpdate();
    q.hold.secondInstance(['early.pdf']);
    q.quit();
    q.hold.secondInstance(['plan.pdf']);
    q.done();
    await settle();
    assert.equal(q.log.includes('relaunch'), !update);
  }
});

function installer(phase: HostPhase, mayStillRun = false) {
  const log: string[] = [];
  return {
    log,
    run: () =>
      stopForInstaller({
        state: async () => ({ phase }),
        mayStillRun: async () => mayStillRun,
        marker: { set: async () => void log.push('mark') },
        stop: async () => void log.push('stop'),
      }),
  };
}

test('for an installer, hosting is marked to be resumed and then stopped', async () => {
  for (const phase of ['running', 'backing-up', 'starting', 'updating'] as const) {
    const i = installer(phase);
    await i.run();
    // The note first: with no window, the app ends as soon as hosting has stopped.
    assert.deepEqual(i.log, ['mark', 'stop'], phase);
  }
});

test('for an installer, a database left behind is stopped and not resumed', async () => {
  for (const phase of ['stopped', 'failed'] as const) {
    const i = installer(phase, true);
    await i.run();
    assert.deepEqual(i.log, ['stop'], phase);
  }
});

test('for an installer, nothing is done where nothing is hosted', async () => {
  for (const phase of ['not-set-up', 'stopped', 'failed'] as const) {
    const i = installer(phase);
    await i.run();
    assert.deepEqual(i.log, [], phase);
  }
});

function trayStop(people: number, ask: () => Promise<boolean>) {
  const log: string[] = [];
  const done = stopFromTray({ people, ask, stop: async () => void log.push('stop'), after: () => log.push('after') });
  return { log, done };
}

test('stopping from the icon asks only where others are connected', async () => {
  const alone = trayStop(0, async () => assert.fail('nothing to ask'));
  await alone.done;
  assert.deepEqual(alone.log, ['stop', 'after']);
  for (const [answer, log] of [[true, ['stop', 'after']], [false, []]] as const) {
    const g = trayStop(2, async () => answer);
    await g.done;
    assert.deepEqual(g.log, log);
  }
});

test('stopping from the icon: a question that cannot be shown is a no', async () => {
  const g = trayStop(2, async () => Promise.reject(new Error('no dialog')));
  await g.done;
  assert.deepEqual(g.log, []);
});

describe('while a restore runs, or a workspace is changed', () => {
  const english = (s: string) => s;

  test('the questions say what stopping does to a restore', () => {
    for (const [question, message, go] of [
      [quitQuestion(0, english, true), 'Stop the restore and quit?', 'Stop the restore and quit'],
      [updateQuestion(0, english, true), 'Stop the restore and update?', 'Stop the restore and update'],
      [stopQuestion(0, english, true), 'Stop the restore?', 'Stop the restore'],
    ] as const) {
      assert.equal(question.message, message);
      assert.deepEqual(question.buttons, [go, 'Keep restoring']);
      assert.equal(question.detail, 'What is hosted on this computer stays as it was. If the restored copy is already being put in place, that is finished first.');
    }
  });

  test('quitting during a restore asks first, although hosting is off', async () => {
    const asked: unknown[] = [];
    let cancelled = 0;
    const g = gate({ view: () => ({ phase: 'stopped', busy: 'restore' }), ask: async (people, restoring) => (asked.push([people, restoring]), false), cancelled: () => cancelled++ });
    assert.equal(g.quit(), true);
    await settle();
    assert.deepEqual(asked, [[0, true]]);
    assert.equal(cancelled, 1);
  });

  test('quitting during a workspace change asks nothing: the quit waits for it', () => {
    const g = gate({ view: () => ({ phase: 'stopped', busy: 'workspace' }), ask: async () => assert.fail('nothing to ask') });
    assert.equal(g.quit(), false);
  });

  test('Windows shutting down calls a restore off, and starts nothing if that is called off', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const log: string[] = [];
    let asks = 0;
    let working = true;
    const end = createSessionEnd({
      hosting: () => false,
      working: () => working,
      stop: async () => (asks++, log.push('stop'), (working = false)),
      start: async () => void log.push('start'),
      shutdown: async () => void log.push('shutdown'),
      asks: () => asks,
      over: () => log.push('over'),
      limitMs: 1000,
    });
    end.query();
    assert.equal(end.ending(), true);
    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(log, ['stop', 'over']);
    working = true;
    end.query();
    end.end();
    assert.deepEqual(log, ['stop', 'over', 'stop', 'shutdown']);
  });

  test('an update asks before it stops a restore, and can be declined', async () => {
    for (const yes of [false, true]) {
      const log: unknown[] = [];
      const taken = await stopForUpdate({
        current: () => ({ phase: 'stopped', busy: 'restore' }),
        ask: async (_people, restoring) => (log.push(['ask', restoring]), yes),
        stop: async () => void log.push('stop'),
        mayStillRun: async () => false,
        start: async () => void log.push('start'),
        marker: { set: async () => void log.push('mark'), clear: async () => void log.push('unmark') },
      });
      if (!yes) assert.equal(taken, 'declined');
      else (taken as () => void)();
      await settle();
      // Hosting was off, so nothing is marked or started again.
      assert.deepEqual(log, yes ? [['ask', true], 'stop'] : [['ask', true]]);
    }
  });

  test('an update waits out a workspace change, and is off if it does not end', async () => {
    const never = stopForUpdate({
      current: () => ({ phase: 'stopped', busy: 'workspace' }),
      ask: async () => assert.fail('nothing to ask'),
      stop: () => new Promise(() => {}),
      mayStillRun: async () => true,
      start: async () => assert.fail('nothing to start'),
      marker: { set: async () => {}, clear: async () => {} },
      limitMs: 10,
    });
    assert.equal(await never, null);
  });

  test('an installer stops a restore without asking', async () => {
    // As HostBridge.mayStillRun answers while one runs, with hosting off.
    const i = installer('stopped', true);
    await i.run();
    assert.deepEqual(i.log, ['stop']);
  });

  test('stopping a restore from the icon is asked first', async () => {
    for (const [answer, log] of [[true, ['stop', 'after']], [false, []]] as const) {
      const done: string[] = [];
      await stopFromTray({ people: 0, restoring: true, ask: async () => answer, stop: async () => void done.push('stop'), after: () => done.push('after') });
      assert.deepEqual(done, log);
    }
  });
});
