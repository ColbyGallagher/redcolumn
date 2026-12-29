import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { PointerPlace, PresenceUser } from '@nb/sync';
import { CURSOR_FADE_MS, CURSOR_IDLE_MS, CURSOR_SEND_INTERVAL_MS, cursorColour, PointerSender, RemoteCursors } from './cursors.ts';

const at = (x: number, pageIndex = 0): PointerPlace => ({ pageIndex, x, y: 10, revisionId: 'rev-1' });
const person = (connectionId: string, userId: string, name: string): PresenceUser => ({ connectionId, userId, name, pageIndex: 0 });

function sender(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000_000 });
  let steady = 1000;
  t.mock.method(performance, 'now', () => steady);
  const sent: (PointerPlace | null)[] = [];
  const link = { open: true };
  const pointer = new PointerSender((p) => {
    if (link.open) sent.push(p);
    return link.open;
  });
  const tick = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      steady += 1;
      t.mock.timers.tick(1);
    }
  };
  return { sent, pointer, link, tick, stepWallClockBack: () => t.mock.timers.setTime(Date.now() - 3_600_000) };
}

test('goes on sending after the wall clock is put back', (t) => {
  const { sent, pointer, tick, stepWallClockBack } = sender(t);
  pointer.move(at(1));
  stepWallClockBack();
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.move(at(2));
  assert.deepEqual(sent, [at(1), at(2)]);
});

test('sends a place that could not go once it can, and never says it went before', (t) => {
  const { sent, pointer, link, tick } = sender(t);
  link.open = false;
  pointer.move(at(1));
  tick(CURSOR_SEND_INTERVAL_MS * 3);
  assert.deepEqual(sent, []);
  link.open = true;
  tick(CURSOR_SEND_INTERVAL_MS);
  assert.deepEqual(sent, [at(1)]);
  link.open = false;
  pointer.move(at(2));
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.leave();
  link.open = true;
  tick(CURSOR_SEND_INTERVAL_MS * 2);
  assert.deepEqual(sent, [at(1)]);
});

test('says a resting place again when asked, once', (t) => {
  const { sent, pointer, tick } = sender(t);
  pointer.move(at(1));
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.repeat();
  pointer.move(at(1));
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.move(at(1));
  assert.deepEqual(sent, [at(1), at(1)]);
});

test('sends at most 20 moves a second, ending on the last place', (t) => {
  const { sent, pointer, tick } = sender(t);
  // A mouse reporting every 5 ms for one second.
  for (let i = 1; i <= 200; i++) {
    pointer.move(at(i));
    tick(5);
  }
  tick(CURSOR_SEND_INTERVAL_MS);
  assert.ok(sent.length >= 20 && sent.length <= 21, `${sent.length} moves`);
  assert.equal(sent[0]!.x, 1);
  assert.equal(sent.at(-1)!.x, 200);
});

test('says the pointer went at once, only if it was shown, and drops a move still waiting', (t) => {
  const { sent, pointer, tick } = sender(t);
  pointer.leave();
  assert.deepEqual(sent, []);
  pointer.move(at(1));
  pointer.move(at(2));
  pointer.leave();
  tick(CURSOR_SEND_INTERVAL_MS * 2);
  assert.deepEqual(sent, [at(1), null]);
});

test('does not repeat a place, but does after the connection was lost', (t) => {
  const { sent, pointer, tick } = sender(t);
  pointer.move(at(1));
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.move(at(1));
  assert.equal(sent.length, 1);
  pointer.reset();
  tick(CURSOR_SEND_INTERVAL_MS);
  pointer.move(at(1));
  assert.equal(sent.length, 2);
});

function remote() {
  const cursors = new RemoteCursors();
  cursors.setPeople([person('c-ben', 'ben', 'Ben Example'), person('c-own', 'ada', 'Ada Example')], 'ada');
  return cursors;
}

test('shows others on this revision, never this user’s other window', () => {
  const cursors = remote();
  cursors.apply([{ connectionId: 'c-ben', at: at(5) }, { connectionId: 'c-own', at: at(6) }, { connectionId: 'c-unknown', at: at(7) }], 'rev-1', 0);
  assert.deepEqual(cursors.frame(0, false).cursors, [
    { connectionId: 'c-ben', name: 'Ben Example', colour: cursorColour('ben'), pageIndex: 0, x: 5, y: 10, opacity: 1 },
  ]);
  cursors.apply([{ connectionId: 'c-ben', at: { ...at(5), revisionId: 'rev-2' } }], 'rev-1', 1);
  assert.deepEqual(cursors.frame(1, false).cursors, []);
});

test('removes a cursor on leaving, when its owner is gone, and on clearing', () => {
  const cursors = remote();
  const show = () => cursors.apply([{ connectionId: 'c-ben', at: at(5) }], 'rev-1', 0);
  show();
  cursors.apply([{ connectionId: 'c-ben', at: null }], 'rev-1', 0);
  assert.equal(cursors.frame(0, false).cursors.length, 0);
  show();
  cursors.setPeople([], 'ada');
  assert.equal(cursors.frame(0, false).cursors.length, 0);
  cursors.setPeople([person('c-ben', 'ben', 'Ben Example')], 'ada');
  show();
  cursors.clear();
  assert.equal(cursors.frame(0, false).cursors.length, 0);
});

test('glides to a new place, jumps to another page, and does not glide with reduced motion', () => {
  const cursors = remote();
  const move = (p: PointerPlace, now: number) => cursors.apply([{ connectionId: 'c-ben', at: p }], 'rev-1', now);
  move(at(0), 0);
  cursors.frame(0, false);
  move(at(100), 0);
  const part = cursors.frame(16, false);
  assert.ok(part.cursors[0]!.x > 0 && part.cursors[0]!.x < 100, String(part.cursors[0]!.x));
  assert.equal(part.next, 'frame');
  const there = cursors.frame(1000, false);
  assert.equal(there.cursors[0]!.x, 100);
  assert.deepEqual(there.next, { wait: CURSOR_IDLE_MS - 1000 });
  move(at(300, 1), 1000);
  assert.equal(cursors.frame(1001, false).cursors[0]!.x, 300);
  move(at(400, 1), 1001);
  assert.equal(cursors.frame(1002, true).cursors[0]!.x, 400);
});

test('fades a pointer that stays still, then drops it', () => {
  const cursors = remote();
  cursors.apply([{ connectionId: 'c-ben', at: at(1) }], 'rev-1', 0);
  assert.equal(cursors.frame(CURSOR_IDLE_MS, false).cursors[0]!.opacity, 1);
  assert.equal(cursors.frame(CURSOR_IDLE_MS + CURSOR_FADE_MS / 4, false).cursors[0]!.opacity, 0.75);
  const gone = cursors.frame(CURSOR_IDLE_MS + CURSOR_FADE_MS, false);
  assert.deepEqual([gone.cursors, gone.next], [[], null]);
});

test('asks for no further frame for a cursor on a page that is not shown', () => {
  const cursors = remote();
  cursors.apply([{ connectionId: 'c-ben', at: at(0, 1) }], 'rev-1', 0);
  cursors.apply([{ connectionId: 'c-ben', at: at(100, 1) }], 'rev-1', 0);
  const hidden = cursors.frame(16, false, (page) => page === 0);
  assert.deepEqual([hidden.cursors, hidden.next], [[], null]);
  assert.equal(cursors.frame(32, false, () => true).cursors[0]!.x, 100);
});

/** WCAG contrast of white text on a `#rrggbb` colour. */
const contrastWithWhite = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05);
};

test('gives a person one colour, on which a white name can be read', () => {
  assert.equal(cursorColour('ben'), cursorColour('ben'));
  const colours = new Set(Array.from({ length: 200 }, (_, i) => cursorColour(`user-${i}`)));
  assert.equal(colours.size, 10);
  for (const colour of colours) assert.ok(contrastWithWhite(colour) >= 4.5, `${colour}: ${contrastWithWhite(colour)}`);
});
