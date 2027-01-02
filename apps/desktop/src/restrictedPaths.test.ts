import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setStrings } from './i18n';
import { installRestrictedPaths, type RestrictedDeps } from './restrictedPaths';

interface Box {
  message: string;
  detail?: string;
  buttons?: string[];
  cancelId?: number;
  defaultId?: number;
}

/** The session, one window and a message box that the test answers. */
function world(over: Partial<RestrictedDeps<string, string>> = {}) {
  const session = new EventEmitter();
  const boxes: { win: string; options: Box; answer: (response: number) => void; fail: (err: Error) => void }[] = [];
  const gone = new Set<string>();
  installRestrictedPaths(session as never, {
    fromApp: (origin) => origin === 'app://redcolumn/',
    windowOf: (contents) => `window of ${contents}`,
    gone: (win) => gone.has(win),
    ask: (win, options) => new Promise((resolve, reject) => boxes.push({ win, options: options as Box, answer: (response) => resolve({ response }), fail: reject })),
    ...over,
  });
  const answers: string[] = [];
  const emit = async (details: object = {}) => {
    session.emit('file-system-access-restricted', {}, { origin: 'app://redcolumn/', isDirectory: true, path: 'X', webContents: 'page', ...details }, (action: string) => answers.push(action));
    await settle();
  };
  return { emit, boxes, answers, gone };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a protected folder is said on the page’s own window, and another may be chosen', async () => {
  const w = world();
  await w.emit();
  assert.equal(w.boxes.length, 1);
  assert.equal(w.boxes[0]!.win, 'window of page');
  const { message, detail, buttons, cancelId, defaultId } = w.boxes[0]!.options;
  assert.match(message, /folder/);
  assert.match(detail!, /folder/);
  assert.deepEqual(buttons, ['Choose another folder', 'Cancel']);
  assert.equal(defaultId, 0);
  // Escape and closing the box answer with this one.
  assert.equal(cancelId, 1);
  assert.deepEqual(w.answers, [], 'nothing is answered before the person is');
  w.boxes[0]!.answer(0);
  await settle();
  assert.deepEqual(w.answers, ['tryAgain']);
});

test('Cancel, and any answer but the first button, refuses', async () => {
  for (const response of [1, -1]) {
    const w = world();
    await w.emit();
    w.boxes[0]!.answer(response);
    await settle();
    assert.deepEqual(w.answers, ['deny']);
  }
});

test('a file is called a file', async () => {
  const w = world();
  await w.emit({ isDirectory: false });
  const { message, detail, buttons } = w.boxes[0]!.options;
  assert.match(message, /file/);
  assert.doesNotMatch(`${message} ${detail}`, /that folder/);
  assert.deepEqual(buttons, ['Choose another file', 'Cancel']);
});

test('the words are the page’s translation', async () => {
  setStrings({ Cancel: 'Abbrechen' });
  try {
    const w = world();
    await w.emit();
    assert.deepEqual(w.boxes[0]!.options.buttons, ['Choose another folder', 'Abbrechen']);
  } finally {
    setStrings({});
  }
});

test('anything but the app’s own page is refused with nothing shown', async () => {
  const w = world();
  await w.emit({ origin: 'https://example.com/' });
  assert.equal(w.boxes.length, 0);
  assert.deepEqual(w.answers, ['deny']);
});

test('it is refused, once, where there is no window to ask on', async () => {
  for (const over of [{ windowOf: () => null }, { gone: () => true }]) {
    const w = world(over);
    await w.emit();
    assert.equal(w.boxes.length, 0);
    assert.deepEqual(w.answers, ['deny']);
  }
  const w = world();
  await w.emit({ webContents: null });
  assert.deepEqual(w.answers, ['deny']);
});

test('a window that goes while the box is open is not offered another picker', async () => {
  const w = world();
  await w.emit();
  w.gone.add('window of page');
  w.boxes[0]!.answer(0);
  await settle();
  assert.deepEqual(w.answers, ['deny']);
});

test('a box that fails, however it fails, refuses once', async () => {
  const w = world();
  await w.emit();
  w.boxes[0]!.fail(new Error('no box'));
  await settle();
  assert.deepEqual(w.answers, ['deny']);

  for (const over of [
    { ask: () => { throw new Error('no box'); } },
    { windowOf: () => { throw new Error('destroyed'); } },
    { fromApp: () => { throw new Error('bad origin'); } },
  ]) {
    const broken = world(over);
    await broken.emit();
    assert.deepEqual(broken.answers, ['deny']);
  }
});
