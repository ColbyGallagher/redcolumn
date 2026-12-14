import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FolderStore } from './folderDrive.ts';

const json = (v: unknown) => Buffer.from(JSON.stringify(v));
const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');

async function setup() {
  // The store keeps roots by their real path, and on Windows os.tmpdir() can be an 8.3 short
  // name (C:\Users\RUNNER~1), so compare against the real path too.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rc-folder-')));
  const store = new FolderStore({}, 'me');
  const root = await store.addRoot(dir);
  return { dir, store, root };
}

test('files round-trip with their properties, and a new file never replaces another', async () => {
  const { dir, store, root } = await setup();
  const project = await store.createFolder(root, 'Tower (redcolumn project)');
  const a = await store.createFile(project, 'project.json', json({ name: 'Tower' }), { nbRole: 'manifest' });
  const b = await store.createFile(project, 'project.json', json({ name: 'Other' }), { nbRole: 'manifest' });
  assert.notEqual(a.id, b.id);
  assert.equal(b.name, 'project-1.json');
  assert.deepEqual(JSON.parse(text(await store.download(a.id))), { name: 'Tower' });
  const listed = await store.list(project);
  assert.equal(listed.find((f) => f.id === a.id)?.properties.nbRole, 'manifest');
  assert.equal(await store.ownedByMe(a.id), true);
  assert.equal(await new FolderStore(store.saved(), 'someone-else').ownedByMe(a.id), false);
  // The page never sees a path.
  assert.ok(!a.id.includes(dir) && !a.id.includes('Tower'));
});

test('replacing keeps properties and changes the version; properties update on their own', async () => {
  const { store, root } = await setup();
  const f = await store.createFile(root, 'presence-x.json', json({ v: 1 }), { nbRole: 'presence' });
  const v2 = await store.updateContent(f.id, json({ v: 2 }));
  assert.notEqual(v2, f.version);
  const v3 = await store.updateProperties(f.id, { nbPage: '3' });
  const listed = (await store.list(root)).find((x) => x.id === f.id)!;
  assert.equal(listed.version, v3);
  assert.deepEqual(listed.properties, { nbRole: 'presence', nbOwner: 'me', nbPage: '3' });
  assert.deepEqual(JSON.parse(text(await store.download(f.id))), { v: 2 });
});

test('paths cannot leave the chosen folder, and only lock files are deleted', async () => {
  const { dir, store, root } = await setup();
  const escape = `${root}${Buffer.from('../outside.json').toString('base64url')}`;
  await assert.rejects(store.download(escape), /not allowed/);
  await assert.rejects(store.download('lf:unknown:'), /no longer chosen/);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-outside-'));
  await fs.writeFile(path.join(outside, 'secret.json'), '{}');
  await fs.symlink(outside, path.join(dir, 'link'), 'junction');
  await assert.rejects(store.list(`${root}${Buffer.from('link').toString('base64url')}`), /outside the chosen folder/);
  const doc = await store.createFile(root, 'project.json', json({}), {});
  await assert.rejects(store.remove(doc.id), /only deletes its own lock files/);
  const lock = await store.createFile(root, 'lock-f1-abc.json', json({ by: 'Hana' }), {});
  await store.remove(lock.id);
  await store.remove(lock.id);
  await assert.rejects(store.createFile(root, 'notes.exe', Buffer.from('x'), {}), /Only the files Projects and Live Sessions use/);
});

test('a link to a file outside the folder is neither listed nor read, even under an app file name', async (t) => {
  const { dir, store, root } = await setup();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-outside-'));
  await fs.writeFile(path.join(outside, 'secret.json'), json({ _nb: { nbRole: 'record' } }));
  try {
    await fs.symlink(path.join(outside, 'secret.json'), path.join(dir, 'rec-link.json'), 'file');
  } catch {
    return t.skip('this system does not let the test make a file link');
  }
  await store.createFile(root, 'rec-real.json', json({ entries: [] }), { nbRole: 'record' });
  assert.deepEqual((await store.list(root)).map((f) => f.name), ['rec-real.json']);
});

test("sync clients' conflict copies and half-written files are not listed", async () => {
  const { dir, store, root } = await setup();
  await store.createFile(root, 'rec-hana.json', json({ entries: [] }), { nbRole: 'record' });
  await fs.writeFile(path.join(dir, "rec-hana (Sam's conflicted copy).json"), json({ _nb: { nbRole: 'record' } }));
  await fs.writeFile(path.join(dir, 'rec-sam.json'), '{"entr');
  await fs.writeFile(path.join(dir, '.rec-hana.json.abc.tmp'), '{}');
  assert.deepEqual((await store.list(root)).map((f) => f.name), ['rec-hana.json']);
});

test('Live Session files: seats keep properties, room files are binary, documents keep their names', async () => {
  const { store, root } = await setup();
  const session = await store.createFolder(root, 'Level 2 (redcolumn session)');
  const seat = await store.createFile(session, 'Hana (x1y2).nbseat', json({ v: 2 }), { nbRole: 'seat', nbName: 'Hana' });
  await store.updateProperties(seat.id, { nbSeen: '42' });
  const room = await store.createFile(session, 'f00aa.f11bb.nbsnap', new Uint8Array([1, 2, 3]), {});
  const doc = await store.createFile(session, 'Level 2 – Plan (rev B).pdf', Buffer.from('%PDF-1.7'), { nbRole: 'document' });
  const listed = new Map((await store.list(session)).map((f) => [f.name, f]));
  assert.deepEqual(listed.get(seat.name)?.properties, { nbRole: 'seat', nbName: 'Hana', nbOwner: 'me', nbSeen: '42' });
  assert.deepEqual(JSON.parse(text(await store.download(seat.id))), { v: 2 });
  assert.deepEqual(listed.get(room.name)?.properties, {});
  assert.equal(listed.get(room.name)?.mimeType, 'application/octet-stream');
  assert.deepEqual([...(await store.download(room.id))], [1, 2, 3]);
  assert.equal(listed.get('Level 2 – Plan (rev B).pdf')?.id, doc.id);
  await assert.rejects(store.createFile(session, 'run.exe', Buffer.from('x'), {}), /Only the files/);
});

test('only a session folder this install made can be removed', async () => {
  const { dir, store, root } = await setup();
  const mine = await store.createFolder(root, 'Mine (redcolumn session)');
  await store.createFile(mine, 'session.json', json({ v: 1 }), { nbRole: 'manifest' });
  assert.equal(await store.sessionFolderToRemove(mine), path.join(dir, 'Mine (redcolumn session)'));
  const theirs = await new FolderStore(store.saved(), 'someone-else').createFolder(root, 'Theirs (redcolumn session)');
  await new FolderStore(store.saved(), 'someone-else').createFile(theirs, 'session.json', json({ v: 1 }), { nbRole: 'manifest' });
  await assert.rejects(store.sessionFolderToRemove(theirs), /only removes session folders it made/);
  const project = await store.createFolder(root, 'Tower (redcolumn project)');
  await store.createFile(project, 'project.json', json({ name: 'Tower' }), { nbRole: 'manifest' });
  await assert.rejects(store.sessionFolderToRemove(project), /only removes session folders it made/);
  await assert.rejects(store.sessionFolderToRemove(root), /only removes session folders it made/);
});

/** Counts the files the store reads from disk while `fn` runs. */
async function countingReads<T>(fn: () => Promise<T>): Promise<{ result: T; reads: number }> {
  // Files are read by path (fs.readFile) or through an open handle (FileHandle.readFile): count both.
  const real = fs.readFile;
  const probe = await fs.open(import.meta.filename, 'r');
  const handleProto = Object.getPrototypeOf(probe) as { readFile: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  const realHandle = handleProto.readFile;
  let reads = 0;
  (fs as { readFile: unknown }).readFile = (...args: Parameters<typeof real>) => {
    reads++;
    return real(...args);
  };
  handleProto.readFile = function (this: unknown, ...args: unknown[]) {
    reads++;
    return realHandle.apply(this, args);
  };
  try {
    return { result: await fn(), reads };
  } finally {
    (fs as { readFile: unknown }).readFile = real;
    handleProto.readFile = realHandle;
  }
}

const settle = (file: string, secondsAgo = 10) => fs.utimes(file, new Date(Date.now() - secondsAgo * 1000), new Date(Date.now() - secondsAgo * 1000));

test('a listing does not read files that have not changed since the last one', async () => {
  const { dir, store, root } = await setup();
  const project = await store.createFolder(root, 'Level 2 (redcolumn session)');
  const folder = path.join(dir, 'Level 2 (redcolumn session)');
  const room = await store.createFile(project, 'seat1.room.nbdelta', Buffer.from('one'), {});
  const seat = await store.createFile(project, 'Hana (x1y2).nbseat', json({ v: 2 }), { nbRole: 'seat', nbName: 'Hana' });
  await settle(path.join(folder, 'seat1.room.nbdelta'));
  await settle(path.join(folder, 'Hana (x1y2).nbseat'));

  const first = await countingReads(() => store.list(project));
  assert.equal(first.reads, 2, 'the first listing reads both files');
  const again = await countingReads(() => store.list(project));
  assert.equal(again.reads, 0, 'the next reads neither');
  assert.deepEqual(again.result, first.result, 'and says the same');
  assert.equal(again.result.find((f) => f.id === seat.id)?.properties.nbName, 'Hana');
  assert.equal(again.result.find((f) => f.id === room.id)?.version, first.result.find((f) => f.id === room.id)?.version);
});

test('a changed file is read again, and one changed a moment ago is read every time until it settles', async () => {
  const { dir, store, root } = await setup();
  const project = await store.createFolder(root, 'Level 2 (redcolumn session)');
  const file = path.join(dir, 'Level 2 (redcolumn session)', 'seat1.room.nbdelta');
  const made = await store.createFile(project, 'seat1.room.nbdelta', Buffer.from('aaaa'), {});
  // Just written: not trusted yet, however many times it is listed.
  assert.equal((await countingReads(() => store.list(project))).reads, 1);
  assert.equal((await countingReads(() => store.list(project))).reads, 1, 'still read: it may change again within the same clock tick');

  await settle(file);
  const settled = (await store.list(project)).find((f) => f.id === made.id)!;
  assert.equal((await countingReads(() => store.list(project))).reads, 0, 'once still for a while, trusted');

  // Same size, new content, written over by a sync client: a new file on disk, so a new version.
  await fs.writeFile(`${file}.new`, 'bbbb');
  await fs.rename(`${file}.new`, file);
  await settle(file, 5);
  const after = (await store.list(project)).find((f) => f.id === made.id)!;
  assert.notEqual(after.version, settled.version);
  assert.equal(text(await store.download(made.id)), 'bbbb');

  // The same file read twice has the same version, and a file written through the store shows its new version at once.
  const v = await store.updateContent(made.id, Buffer.from('cccc'));
  assert.equal((await store.list(project)).find((f) => f.id === made.id)!.version, v);
});
