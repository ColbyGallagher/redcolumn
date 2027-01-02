import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopAccount, watchAccount, type AccountWatchDeps } from './accountWatch.ts';

const turn = () => new Promise((done) => setImmediate(done));

/** A window on a drawing of Ada's, and a clock the test moves. */
function watched(answers: (string | null | undefined | Error)[], window: { userId?: string | null; asking?: boolean } = {}) {
  const heard: (string | null)[] = [];
  const state = { userId: 'ada' as string | null, asking: false, ...window };
  let due: (() => void) | null = null;
  let asked = 0;
  let stopped = false;
  const deps: AccountWatchDeps = {
    account: async () => {
      const answer = answers[Math.min(asked++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    userId: () => state.userId,
    asking: () => state.asking,
    heard: (userId) => {
      heard.push(userId);
      // As the workspace does: it stops acting for anyone until the server has said who.
      state.userId = null;
    },
    timer: (ring) => ({
      after: () => (due = ring),
      stop: () => {
        stopped = true;
        due = null;
      },
    }),
  };
  const stop = watchAccount('ada', deps);
  const pass = async () => {
    const ring = due;
    due = null;
    ring?.();
    await turn();
  };
  return { heard, state, stop, pass, asked: () => asked, waiting: () => due !== null, stopped: () => stopped };
}

test('the same account is left alone', async () => {
  const w = watched(['ada']);
  await turn();
  await w.pass();
  await w.pass();
  assert.deepEqual(w.heard, []);
  assert.equal(w.asked(), 3);
});

test('another account signed in is told to the window', async () => {
  const w = watched(['ada', 'ben']);
  await turn();
  await w.pass();
  assert.deepEqual(w.heard, ['ben']);
});

test('signed out is told once, and a later sign-in by another too', async () => {
  const w = watched(['ada', null, null, 'ben']);
  await turn();
  await w.pass();
  await w.pass();
  assert.deepEqual(w.heard, [null]);
  await w.pass();
  assert.deepEqual(w.heard, [null, 'ben']);
});

test('nobody, from a source that never named anyone, is not a sign-out', async () => {
  const w = watched([null]);
  await turn();
  await w.pass();
  assert.deepEqual(w.heard, []);
});

test('no answer, as from a server that is offline, changes nothing', async () => {
  const w = watched(['ada', undefined, new Error('unreachable'), 'ada']);
  await turn();
  await w.pass();
  await w.pass();
  await w.pass();
  assert.deepEqual(w.heard, []);
  assert.equal(w.asked(), 4);
});

test('the author signing in again is not acted on: that is left to the focus check', async () => {
  const w = watched(['ada'], { userId: null });
  await turn();
  assert.deepEqual(w.heard, []);
});

test('nothing is said while the window is already asking the server', async () => {
  const w = watched(['ben'], { asking: true });
  await turn();
  await w.pass();
  assert.deepEqual(w.heard, []);
});

test('a slow answer is waited for: no second question is put meanwhile', async () => {
  let asked = 0;
  let answer: (v: string) => void = () => {};
  let rings = 0;
  const stop = watchAccount('ada', {
    account: () => {
      asked += 1;
      return new Promise((done) => (answer = done));
    },
    userId: () => 'ada',
    asking: () => false,
    heard: () => assert.fail('nothing changed'),
    timer: () => ({ after: () => void (rings += 1), stop: () => {} }),
  });
  await turn();
  assert.deepEqual([asked, rings], [1, 0]);
  answer('ada');
  await turn();
  assert.deepEqual([asked, rings], [1, 1]);
  stop();
});

test('stopped, it asks nothing more and drops an answer on its way', async () => {
  const w = watched(['ada', 'ben']);
  await turn();
  const passing = w.pass();
  w.stop();
  await passing;
  assert.deepEqual(w.heard, []);
  assert.equal(w.stopped(), true);
  assert.equal(w.waiting(), false);
});

test('the desktop app knows who is signed in to each server, with nothing sent', async () => {
  const entry = (origin: string, hostId: string | null, signedIn: boolean, id: string | null) => ({ origin, hostId, signedIn, user: id ? { id } : null });
  const bridge = {
    list: async () => ({
      servers: [entry('https://one.example', null, true, 'ada'), entry('https://10.0.0.2:8787', 'h1', true, 'ben'), entry('https://two.example', null, false, null)],
    }),
  };
  assert.equal(await desktopAccount(bridge as never, 'https://one.example'), 'ada');
  assert.equal(await desktopAccount(bridge as never, 'host:h1'), 'ben');
  assert.equal(await desktopAccount(bridge as never, 'https://two.example'), null);
  assert.equal(await desktopAccount(bridge as never, 'https://removed.example'), null);
});
