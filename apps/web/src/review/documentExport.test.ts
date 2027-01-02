import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFolderAsker, exportMany, freeName, saveToFolder, type ExportResult, type Folder } from './documentExport.ts';

const items = ['one', 'two', 'three'].map((id) => ({ id, name: id, target: id }));
const states = (results: ExportResult[]) => results.map((r) => r.state);

describe('exporting several PDFs', () => {
  it('goes on after one fails, and says why that one did', async () => {
    const saved: string[] = [];
    const results = await exportMany(items, {
      make: async (id) => {
        if (id === 'two') throw new Error('unreadable');
        return { bytes: new Uint8Array(), filename: `${id}.pdf` };
      },
      save: async (name) => (saved.push(name), name),
      describe: (err) => (err as Error).message,
      onChange: () => {},
    });
    assert.deepEqual(saved, ['one.pdf', 'three.pdf']);
    assert.deepEqual(states(results), ['done', 'failed', 'done']);
    assert.equal(results[1]!.error, 'unreadable');
  });

  it('saves nothing more once cancelled', async () => {
    const abort = new AbortController();
    const saved: string[] = [];
    const results = await exportMany(items, {
      make: async (id) => {
        if (id === 'two') abort.abort();
        return { bytes: new Uint8Array(), filename: `${id}.pdf` };
      },
      save: async (name) => (saved.push(name), name),
      describe: String,
      onChange: () => {},
      signal: abort.signal,
    });
    assert.deepEqual(saved, ['one.pdf']);
    assert.deepEqual(states(results), ['done', 'cancelled', 'cancelled']);
  });

  it('numbers a name that is taken', async () => {
    const taken = new Set(['a.pdf', 'a (2).pdf']);
    assert.equal(await freeName('a.pdf', (n) => taken.has(n)), 'a (3).pdf');
    assert.equal(await freeName('b.pdf', (n) => taken.has(n)), 'b.pdf');
  });

  it('never writes over a file in the folder', async () => {
    const files = new Map<string, unknown>([['a.pdf', 'theirs']]);
    const folder: Folder = {
      async getFileHandle(name, options) {
        if (!files.has(name) && !options?.create) throw Object.assign(new Error('none'), { name: 'NotFoundError' });
        return { createWritable: async () => ({ write: async (data) => void files.set(name, data), close: async () => {} }) };
      },
    };
    assert.equal(await saveToFolder(folder)('a.pdf', new Uint8Array([1])), 'a (2).pdf');
    assert.equal(files.get('a.pdf'), 'theirs');
    assert.deepEqual(files.get('a (2).pdf'), new Uint8Array([1]));
  });
});

/** A folder that answers every name with `answer`, until a test has plainly gone on too long. */
function stubbornFolder(answer: (name: string, asked: number) => unknown) {
  const written: string[] = [];
  let asked = 0;
  const folder: Folder = {
    async getFileHandle(name, options) {
      asked += 1;
      // So that a loop with no end fails the test and does not hang it.
      const err = asked > 20_000 ? { name: 'NotFoundError' } : answer(name, asked);
      if (err && !options?.create) throw err;
      return { createWritable: async () => ({ write: async () => void written.push(name), close: async () => {} }) };
    },
  };
  return { folder, written, asked: () => asked };
}

const exportTo = (folder: Folder, signal?: AbortSignal) =>
  exportMany(items, {
    make: async (id) => ({ bytes: new Uint8Array(), filename: `${id}.pdf` }),
    save: saveToFolder(folder, signal),
    describe: (err) => (err as { name: string }).name,
    onChange: () => {},
    signal,
  });

describe('saving into a folder that will not answer as hoped', () => {
  for (const name of ['NotAllowedError', 'SecurityError', 'TypeError']) {
    it(`fails that file and goes on when the folder says ${name}`, async () => {
      const { folder, written } = stubbornFolder((asked) => ({ name: asked === 'two.pdf' ? name : 'NotFoundError' }));
      const results = await exportTo(folder);
      assert.deepEqual(states(results), ['done', 'failed', 'done']);
      assert.equal(results[1]!.error, name);
      assert.deepEqual(written, ['one.pdf', 'three.pdf']);
    });
  }

  it('numbers past a folder of the same name', async () => {
    const { folder, written } = stubbornFolder((name) => (name === 'one.pdf' ? { name: 'TypeMismatchError' } : { name: 'NotFoundError' }));
    await exportTo(folder);
    assert.equal(written[0], 'one (2).pdf');
  });

  it('gives up on a file when every name is taken', async () => {
    const { folder, written, asked } = stubbornFolder(() => null);
    const results = await exportTo(folder);
    assert.deepEqual(states(results), ['failed', 'failed', 'failed']);
    assert.deepEqual(written, []);
    assert.ok(asked() <= 3000, `asked ${asked()} times`);
  });

  it('stops looking for a name once cancelled', async () => {
    const abort = new AbortController();
    const { folder, written, asked } = stubbornFolder((_name, n) => {
      if (n === 5) abort.abort();
      return null;
    });
    const results = await exportTo(folder, abort.signal);
    assert.deepEqual(states(results), ['cancelled', 'cancelled', 'cancelled']);
    assert.deepEqual(written, []);
    assert.equal(asked(), 5);
  });
});

const refusal = (name: string, message = name) => Object.assign(new Error(message), { name });
const folderOfNothing = {} as Folder;

describe('asking for a folder to export into', () => {
  it('gives the folder picked, and downloads only where there is no picker', async () => {
    const ask = createFolderAsker();
    assert.deepEqual(await ask(async () => folderOfNothing), { kind: 'folder', folder: folderOfNothing });
    assert.deepEqual(await ask(undefined), { kind: 'downloads' });
  });

  it('never downloads because the picker failed', async () => {
    const ask = createFolderAsker();
    const failing = (err: Error) => ask(async () => Promise.reject(err));
    assert.deepEqual(await failing(refusal('AbortError')), { kind: 'dismissed' });
    for (const name of ['SecurityError', 'NotAllowedError', 'TypeError']) {
      assert.deepEqual(await failing(refusal(name)), { kind: 'refused' }, name);
    }
    // One asked for elsewhere on the page has not answered.
    assert.deepEqual(await failing(refusal('NotAllowedError', 'File picker already active.')), { kind: 'waiting' });
  });

  it('asks only once while the picker has not answered', async () => {
    const ask = createFolderAsker();
    let asked = 0;
    let answer!: (folder: Folder) => void;
    const pick = () => (asked++, new Promise<Folder>((resolve) => (answer = resolve)));
    const first = ask(pick);
    assert.deepEqual(await ask(pick), { kind: 'waiting' });
    assert.equal(asked, 1);
    answer(folderOfNothing);
    assert.equal((await first).kind, 'folder');
    void ask(pick);
    assert.equal(asked, 2);
  });
});

describe('what is said of a file handed to the browser to download', () => {
  it('is that it was sent, not that it was saved', async () => {
    const results = await exportMany(items.slice(0, 1), {
      make: async (id) => ({ bytes: new Uint8Array(), filename: `${id}.pdf` }),
      save: async (name) => name,
      sends: true,
      describe: String,
      onChange: () => {},
    });
    assert.deepEqual(states(results), ['sent']);
  });
});
