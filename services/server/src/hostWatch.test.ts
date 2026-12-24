import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { watchDatabase } from './hostWatch.ts';

const TIMES = { everyMs: 20, beatMs: 20, lateMs: 150 };

/** Holds up the event loop. */
function busy(ms: number): void {
  for (const end = performance.now() + ms; performance.now() < end; );
}

/** Watches with checks that go as `answers` says, then succeed; true if the database was taken for lost. */
async function lost(answers: ('ok' | (() => Promise<void>))[]): Promise<boolean> {
  let at = 0;
  let found = false;
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const stop = watchDatabase(
    async () => {
      const answer = answers[at++];
      if (answer === undefined) done();
      else if (answer !== 'ok') await answer();
    },
    () => {
      found = true;
      done();
    },
    TIMES,
  );
  const limit = setTimeout(done, 20_000);
  await finished;
  clearTimeout(limit);
  stop();
  return found;
}

const refused = async () => {
  throw new Error('refused');
};

describe('the watch over the database', () => {
  it('takes it for lost after three failures in a row', async () => {
    assert.equal(await lost([refused, refused, refused]), true);
  });

  it('rides out a short outage of one or two failures', async () => {
    assert.equal(await lost([refused, 'ok', refused, refused, 'ok', refused, refused]), false);
  });

  it('counts a check that was slow to fail while the event loop ran', async () => {
    const timedOut = async () => {
      await sleep(400);
      throw new Error('timeout expired');
    };
    assert.equal(await lost([timedOut, timedOut, timedOut]), true);
  });

  it('does not count a failure while the event loop was held up, if asked again it succeeds', async () => {
    // The loop is held just before the check gives up, as when its time limit fires late.
    const late = async () => {
      await sleep(5);
      busy(400);
      throw new Error('timeout expired');
    };
    // The same, with the time limit running out during the hold.
    const overdue = () =>
      new Promise<void>((_resolve, reject) => {
        setTimeout(reject, 100, new Error('timeout expired'));
        setImmediate(busy, 400);
      });
    assert.equal(await lost([late, 'ok', late, 'ok', late, 'ok', overdue, 'ok', overdue, 'ok']), false);
  });

  it('does not take a healthy database for lost, however busy the server is at each check', async () => {
    let justFailed = false;
    // Only a check asked at once after the failed one gets through: by the next turn it is busy again.
    const answer = async () => {
      if (justFailed) return;
      await sleep(5);
      busy(400);
      justFailed = true;
      setImmediate(() => (justFailed = false));
      throw new Error('timeout expired');
    };
    assert.equal(await lost(Array<typeof answer>(16).fill(answer)), false);
  });

  it('counts a failure while the loop was held up when asked again it fails too', async () => {
    const late = async () => {
      await sleep(5);
      busy(400);
      throw new Error('timeout expired');
    };
    // Three turns of two checks each: a frozen database behind a busy server is still noticed.
    assert.equal(await lost([late, late, late, late, late, late]), true);
    assert.equal(await lost([late, late, late, late, late, 'ok', late, late, late, late]), false);
  });
});
