import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumeLaunchFiles } from './launch.ts';

type Consumer = (p: { files: unknown[] }) => Promise<void>;

/** Launches the app with these handles; returns what was opened and what was said about the rest. */
async function launch(files: unknown[]) {
  let consumer: Consumer | undefined;
  (globalThis as { window?: unknown }).window = { launchQueue: { setConsumer: (fn: Consumer) => (consumer = fn) } };
  const opened: string[][] = [];
  const said: string[][] = [];
  consumeLaunchFiles(
    (f) => opened.push(f.map((x) => x.name)),
    (sentences) => said.push(sentences),
  );
  await consumer!({ files });
  delete (globalThis as { window?: unknown }).window;
  return { opened, said };
}

const readable = (name: string) => ({ name, getFile: async () => new File(['x'], name, { type: 'application/pdf' }) });
const failing = (name: string, err: Error) => ({ name, getFile: async () => Promise.reject(err) });
const named = (name: string) => Object.assign(new Error('raw'), { name });

test('a readable file opens and nothing is said', async () => {
  assert.deepEqual(await launch([readable('A-101.pdf')]), { opened: [['A-101.pdf']], said: [] });
});

test('an empty launch says nothing', async () => {
  assert.deepEqual(await launch([]), { opened: [], said: [] });
});

test('unreadable files are named, with the reason, and the rest open', async () => {
  const got = await launch([
    failing('gone.pdf', new Error('gone.pdf is no longer in its folder. It may have been moved, renamed or deleted.')),
    readable('A-101.pdf'),
    failing('busy.pdf', new Error('busy.pdf could not be read. Another program may have it locked.')),
    failing('web-gone.pdf', named('NotFoundError')),
    failing('web-busy.pdf', named('NotReadableError')),
    failing('private.pdf', named('NotAllowedError')),
    failing('odd.pdf', new Error("EISDIR: illegal operation on a directory, read 'D:\Drawings\odd.pdf'")),
  ]);
  const gone = (n: string) => `"${n}" is no longer in its folder. It may have been moved, renamed or deleted, so it was not opened. Open it from where it is now with File › Open.`;
  const busy = (n: string) => `${n} could not be read. Another program may have it locked. Close it there, then open the file again.`;
  assert.deepEqual(got.opened, [['A-101.pdf']]);
  assert.deepEqual(got.said, [
    [
      gone('gone.pdf'),
      busy('busy.pdf'),
      gone('web-gone.pdf'),
      busy('web-busy.pdf'),
      'redcolumn was not allowed to read private.pdf. Open it with File › Open and allow access.',
      'odd.pdf could not be opened. Check that the file can still be read, then open it with File › Open.',
    ],
  ]);
});

test('everything File > Open takes is let through', async () => {
  const names = ['plan.dwg', 'plan.DXF', 'scan.tif', 'scan.tiff', 'photo.png', 'model.ifc', 'A-101.pdf'];
  // As the desktop bridge and a browser type them: a drawing has its own type or none.
  const typed = (name: string) => ({ name, getFile: async () => new File(['x'], name, { type: /\.dwg$/i.test(name) ? 'image/vnd.dwg' : '' }) });
  assert.deepEqual(await launch(names.map(typed)), { opened: [names], said: [] });
});

test('a file that nothing here opens is named, not dropped', async () => {
  const notes = { name: 'notes.txt', getFile: async () => new File(['x'], 'notes.txt', { type: 'text/plain' }) };
  assert.deepEqual(await launch([notes]), { opened: [], said: [['notes.txt is not a kind of file redcolumn opens.']] });
});
