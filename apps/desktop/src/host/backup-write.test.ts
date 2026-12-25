import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BLOBS, content, errno, faultyIo, files, makeSource, setUp, sha, snapshotOf } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { sealedSize } from './backup-format';
import { limitUsed, MANIFEST_MAX_BYTES } from './backup-manifest';
import { restoreBackup } from './backup-read';
import { withRepoLock } from './backup-repo';
import { writeBackup } from './backup-write';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};
const settings = { TOTP_ENCRYPTION_KEY: 'fictional-secret-value', TLS_KEY: 'another-one' };
const options = (source: string) => ({ source, settings, kind: 'manual' as const, now: () => new Date('2030-01-02T03:04:05.678Z') });
const snapshots = async (dir: string) =>
  (await readdir(join(dir, 'snapshots')).catch(() => [])).filter((n) => !n.startsWith('.') && n !== 'repo.json');
const objects = async (dir: string) => Object.keys(await files(join(dir, 'objects'))).map((p) => basename(p)).sort();

test('a backup stores each file once, encrypted, then the snapshot', async (t) => {
  const { source, repo } = await setUp(t);
  const result = await writeBackup(repo, options(source));
  assert.match(result.name, /^20300102T030405Z-[0-9a-f]{16}$/);
  assert.equal(result.written, 3);
  assert.deepEqual(await snapshots(repo.dir), [result.name]);

  const snapshot = await snapshotOf(repo, result.name);
  assert.equal(snapshot.createdAt, '2030-01-02T03:04:05.000Z');
  assert.equal(snapshot.kind, 'manual');
  assert.deepEqual(snapshot.settings, settings);
  assert.equal(snapshot.manifest, await readFile(join(source, 'manifest.json'), 'utf8'));
  for (const data of ['dump of day one', ...Object.values(BLOBS)]) {
    const [part] = snapshot.parts[sha(data)]!;
    assert.equal((await content(repo, 'object', part!.object)).toString(), data);
  }

  // Nothing readable is in the folder: no content, names, hashes or settings.
  for (const path of Object.keys(await files(repo.dir))) {
    const bytes = (await readFile(join(repo.dir, path))).toString('latin1');
    for (const secret of ['Fictional', 'alpha', 'dump of', sha(BLOBS['projects/alpha/plan']), 'fictional-secret', 'TOTP']) {
      assert.ok(!bytes.includes(secret) && !path.includes(secret), `${secret} in ${path}`);
    }
  }
});

test('unchanged content is not stored again, and nothing earlier is rewritten', async (t) => {
  const { source, repo } = await setUp(t);
  await writeBackup(repo, options(source));
  const before = await files(repo.dir);
  await makeSource(source, 'dump of day two', { ...BLOBS, 'projects/alpha/copy': BLOBS['projects/alpha/plan'] });
  const second = await writeBackup(repo, options(source));
  assert.deepEqual([second.written, second.reused], [1, 2]);
  const after = await files(repo.dir);
  for (const [path, hash] of Object.entries(before)) assert.equal(after[path], hash, path);
  assert.equal((await objects(repo.dir)).length, 4);
});

test('a stored object of the wrong length, or one found damaged, is written again', async (t) => {
  const { source, repo } = await setUp(t);
  const first = await writeBackup(repo, options(source));
  const snapshot = await snapshotOf(repo, first.name);
  const [plan] = snapshot.parts[sha(BLOBS['projects/alpha/plan'])]!;
  const [detail] = snapshot.parts[sha(BLOBS['projects/alpha/detail'])]!;
  const path = (name: string) => join(repo.dir, 'objects', name.slice(0, 2), name);
  await writeFile(path(plan!.object), (await readFile(path(plan!.object))).subarray(0, 50));
  const flipped = await readFile(path(detail!.object));
  flipped[60]! ^= 1;
  await writeFile(path(detail!.object), flipped);

  const second = await writeBackup(repo, { ...options(source), rewrite: new Set([detail!.object]) });
  assert.equal(second.written, 2);
  assert.deepEqual(second.rewritten, [detail!.object]);
  assert.equal((await content(repo, 'object', plan!.object)).toString(), BLOBS['projects/alpha/plan']);
  assert.equal((await content(repo, 'object', detail!.object)).toString(), BLOBS['projects/alpha/detail']);
});

test('large files are stored in parts, so that none passes the FAT32 limit', async (t) => {
  const { source, repo } = await setUp(t);
  const big = Buffer.from(Array.from({ length: 2500 }, (_, i) => i % 251));
  await makeSource(source, big, {});
  const { name, written } = await writeBackup(repo, { ...options(source), partBytes: 1000 });
  const parts = (await snapshotOf(repo, name)).parts[sha(big)]!;
  assert.deepEqual([written, parts.map((p) => p.size)], [3, [1000, 1000, 500]]);
  const joined = Buffer.concat(await Promise.all(parts.map((p) => content(repo, 'object', p.object))));
  assert.ok(joined.equals(big));
});

test('content over one chunk, and empty files, are stored whole', async (t) => {
  const { source, repo } = await setUp(t);
  const big = Buffer.alloc(2 * 1024 * 1024 + 5, 9);
  await makeSource(source, big, { empty: '' });
  const { name } = await writeBackup(repo, options(source));
  const snapshot = await snapshotOf(repo, name);
  assert.ok((await content(repo, 'object', snapshot.parts[sha(big)]![0]!.object)).equals(big));
  assert.equal((await content(repo, 'object', snapshot.parts[sha('')]![0]!.object)).length, 0);
});

test('blobs can be read from where they are', async (t) => {
  const { root, source, repo } = await setUp(t);
  const elsewhere = join(root, 'live');
  await makeSource(elsewhere, '', BLOBS);
  await rm(join(source, 'blobs'), { recursive: true });
  assert.equal((await writeBackup(repo, { ...options(source), blobsDir: join(elsewhere, 'blobs') })).written, 3);
});

test('a source that does not match its manifest makes no backup', async (t) => {
  const { root, source, repo } = await setUp(t);
  const plan = join(source, 'blobs', 'projects', 'alpha', 'plan');
  const manifest = await readFile(join(source, 'manifest.json'), 'utf8');
  const changed = (from: string, to: string) => writeFile(join(source, 'manifest.json'), manifest.replace(from, to));
  const cases: [string, () => Promise<unknown>, BackupErrorCode?][] = [
    ['a missing blob', () => rm(plan)],
    ['a shorter blob', () => writeFile(plan, 'x')],
    ['a longer blob that starts the same', () => writeFile(plan, `${BLOBS['projects/alpha/plan']}!`)],
    ['a changed blob of the same length', () => writeFile(plan, 'FICTIONAL PLAN A-101')],
    ['a link for a blob', async () => {
      await rm(plan);
      await symlink(join(source, 'blobs'), plan, 'junction');
    }],
    ['no manifest', () => rm(join(source, 'manifest.json'))],
    ['not JSON', () => writeFile(join(source, 'manifest.json'), 'nope')],
    ['a newer manifest', () => changed('"version": 1', '"version": 2'), 'newer_version'],
    ['a path that leaves the folder', () => changed('projects/alpha/plan', '../../plan')],
    ['an absolute path', () => changed('projects/alpha/plan', '/etc/plan')],
    ['a drive letter', () => changed('projects/alpha/plan', 'C:/plan')],
    ['a backslash', () => changed('projects/alpha/plan', 'a\\\\plan')],
    ['a reserved name', () => changed('projects/alpha/plan', 'projects/NUL.pdf')],
    ['a trailing dot', () => changed('projects/alpha/plan', 'projects/plan.')],
    ['two paths differing in case', () => changed('projects/alpha/detail', 'projects/ALPHA/Plan')],
    ['another dump name', () => changed('"database.dump"', '"other.dump"')],
    ['a bad hash', () => changed(sha('dump of day one'), 'zz')],
  ];
  for (const [label, damage, want = 'source_invalid'] of cases) {
    await rm(source, { recursive: true, force: true });
    await makeSource(source, 'dump of day one', BLOBS);
    await damage();
    await assert.rejects(writeBackup(repo, options(source)), code(want), label);
    assert.deepEqual(await snapshots(repo.dir), [], label);
  }
  // A multi-part file is checked as a whole before anything is written.
  await makeSource(join(root, 'multi'), 'abcdefgh', {});
  await writeFile(join(root, 'multi', 'database.dump'), 'abcdefgX');
  const before = await files(repo.dir);
  await assert.rejects(writeBackup(repo, { ...options(join(root, 'multi')), partBytes: 3 }), code('source_invalid'));
  assert.deepEqual(await files(repo.dir), before);
});

test('a manifest too large to be one is refused before it is read', async (t) => {
  const { source, repo } = await setUp(t);
  // A sparse file: only its length is looked at.
  await truncate(join(source, 'manifest.json'), MANIFEST_MAX_BYTES + 1);
  await assert.rejects(writeBackup(repo, options(source)), code('too_large'));
});

test('a snapshot over its limit is refused, and one near it says how near', async (t) => {
  const { source, repo } = await setUp(t);
  const big = { ...options(source), settings: { A: 'x'.repeat(2000) } };
  await assert.rejects(writeBackup(repo, { ...big, snapshotMaxBytes: 2000 }), code('too_large'));
  assert.deepEqual(await snapshots(repo.dir), []);
  const { name, limitUsed: used } = await writeBackup(repo, big);
  const manifest = await readFile(join(source, 'manifest.json'));
  assert.equal(used, limitUsed(manifest.length, 3, (await content(repo, 'snapshot', name)).length));
  assert.ok(used > 0 && used < 0.001);
});

test('a snapshot whose object went or changed length meanwhile is removed, and the backup fails', async (t) => {
  const { source, repo } = await setUp(t);
  const first = await writeBackup(repo, options(source));
  const name = repo.keys.objectName(Buffer.from(sha(BLOBS['projects/alpha/plan']), 'hex'));
  const path = join(repo.dir, 'objects', name.slice(0, 2), name);
  const good = await readFile(path);
  for (const damage of [() => rmSync(path), () => writeFileSync(path, good.subarray(0, 50))]) {
    const io = faultyIo((op, at) => {
      // After the backup has found the object there and reused it.
      if (op === 'create' && at.includes('snapshots')) damage();
    });
    await assert.rejects(writeBackup({ ...repo, io }, options(source)), code('missing'));
    assert.deepEqual(await snapshots(repo.dir), [first.name]);
    await writeFile(path, good);
  }
});

test('a bad copy of repo.json is written again by the next backup', async (t) => {
  const { source, repo } = await setUp(t);
  for (const path of [join(repo.dir, 'repo.json'), join(repo.dir, 'snapshots', 'repo.json')]) {
    await writeFile(path, 'gone bad');
    await writeBackup(repo, options(source));
    assert.equal(await readFile(path, 'utf8'), repo.repoFile);
  }
});

test('a backup cut off at any step is not listed, harms no earlier one, and can be run again', async (t) => {
  const { source, repo } = await setUp(t);
  const first = await writeBackup(repo, options(source));
  const earlier = await files(repo.dir);
  await makeSource(source, 'dump of day two', { ...BLOBS, 'projects/beta/new': 'Fictional section B-201' });

  let cuts = 0;
  for (let stopAt = 1; stopAt <= 1000; stopAt++) {
    let step = 0;
    // From the chosen step on, nothing works: the app has ended or the drive is out.
    const io = faultyIo(() => {
      if (++step >= stopAt) throw errno('ENODEV');
    });
    const outcome = await writeBackup({ ...repo, io }, options(source)).then(
      (result) => result,
      (err) => {
        assert.ok(err instanceof BackupError, `step ${stopAt}: ${String(err)}`);
        return null;
      },
    );
    const now = await files(repo.dir);
    for (const [path, hash] of Object.entries(earlier)) assert.equal(now[path], hash, `step ${stopAt} harmed ${path}`);
    const complete = (await snapshots(repo.dir)).filter((name) => name !== first.name);
    for (const name of complete) {
      // A listed backup is a whole one, even when the cut came after its last step.
      const parts = Object.values((await snapshotOf(repo, name)).parts).flat();
      for (const part of parts) assert.equal((await content(repo, 'object', part.object)).length, part.size);
      await rm(join(repo.dir, 'snapshots', name));
    }
    if (outcome) break;
    cuts++;
    // Start the next cut from the first backup alone.
    for (const path of Object.keys(await files(repo.dir))) if (!(path in earlier)) await rm(join(repo.dir, path));
  }
  assert.ok(cuts > 30 && cuts < 1000, `${cuts} steps were cut`);
});

test('a failure of the folder has a code of its own, and says nothing else', async (t) => {
  const { source, drive, repo } = await setUp(t);
  const failing = (op: string, error: string) =>
    faultyIo((at, path) => {
      if (at === op && path.startsWith(drive)) throw errno(error);
    });
  const cases: [string, string, BackupErrorCode][] = [
    ['write', 'ENOSPC', 'disk_full'],
    ['sync', 'EDQUOT', 'disk_full'],
    ['write', 'EFBIG', 'file_too_large'],
    ['create', 'EROFS', 'folder_not_writable'],
    ['mkdir', 'EACCES', 'folder_not_writable'],
    ['rename', 'EBUSY', 'file_locked'],
    ['rename', 'EPERM', 'folder_not_writable'],
    ['write', 'ENOENT', 'folder_unreachable'],
    ['lstat', 'ETIMEDOUT', 'folder_unreachable'],
    ['sync', 'UNKNOWN', 'io_error'],
    ['close', 'EIO', 'io_error'],
  ];
  for (const [op, error, want] of cases) {
    const err = await writeBackup({ ...repo, io: failing(op, error) }, options(source)).then(() => null, (e) => e);
    code(want)(err);
    assert.equal(err.message, want);
    assert.equal(err.cause, undefined);
    assert.ok(!`${err.stack}${JSON.stringify(err)}`.includes('private'), `${op} ${error}`);
    assert.deepEqual(await snapshots(repo.dir), [], `${op} ${error}`);
    assert.ok(Object.keys(await files(repo.dir)).every((path) => !path.includes('tmp')), 'temporary files are removed');
  }
});

test('a file held for a moment by a scanner is waited for', async (t) => {
  const { source, repo } = await setUp(t);
  let held = 3;
  const io = faultyIo((op) => {
    if (op === 'rename' && held-- > 0) throw errno('EPERM');
  });
  assert.equal((await writeBackup({ ...repo, io }, options(source))).written, 3);
});

test('a full disk is found before anything is written; an unknown amount of space is not a full disk', async (t) => {
  const { source, repo } = await setUp(t);
  const withSpace = (space: object) => ({ ...repo, io: { ...repo.io, statfs: (async () => space) as never } });
  await assert.rejects(writeBackup(withSpace({ blocks: 100, bavail: 0, bsize: 4096 }), options(source)), code('disk_full'));
  // Enough for the files' own bytes but not for what encryption adds.
  const bytes = 'dump of day one'.length + Object.values(BLOBS).join('').length;
  await assert.rejects(writeBackup(withSpace({ blocks: 1, bavail: bytes, bsize: 1 }), options(source)), code('disk_full'));
  assert.deepEqual(Object.keys(await files(repo.dir)).sort(), ['repo.json', 'snapshots/repo.json']);
  const result = await writeBackup(withSpace({ blocks: 0, bavail: 0, bsize: 0 }), options(source));
  const stored = Object.values((await snapshotOf(repo, result.name)).parts).flat();
  const snapshotBytes = (await readFile(join(repo.dir, 'snapshots', result.name))).length;
  assert.equal(result.bytesWritten, stored.reduce((sum, p) => sum + sealedSize(p.size), snapshotBytes));
});

test('what was written is read back before its name appears', async (t) => {
  const { source, repo } = await setUp(t);
  for (const folder of ['objects', 'snapshots']) {
    const io = faultyIo((op, path, data) => {
      // A drive that changes what it is given: the last byte of a chunk's tag.
      // Not the header: one of the files is as long as one.
      if (op === 'write' && path.includes(join(repo.dir, folder)) && data && data.toString('latin1', 0, 4) !== 'RCBK') data[data.length - 1]! ^= 1;
    });
    await assert.rejects(writeBackup({ ...repo, io }, options(source)), code('damaged'), folder);
    assert.deepEqual(await snapshots(repo.dir), []);
    if (folder === 'objects') assert.deepEqual(await objects(repo.dir), []);
  }
});

test('a source that changes while it is read makes no backup', async (t) => {
  const { source, repo } = await setUp(t);
  const io = faultyIo((op, path) => {
    // Changes after its length was checked, keeping the length.
    if (op === 'create' && path.includes('objects')) {
      writeFileSync(join(source, 'database.dump'), 'DUMP OF DAY ONE');
    }
  });
  await assert.rejects(writeBackup({ ...repo, io }, options(source)), code('source_invalid'));
  assert.deepEqual(await snapshots(repo.dir), []);
});

test('only one backup of a folder runs at a time, and it can be cancelled', async (t) => {
  const { source, repo } = await setUp(t);
  const [a, b] = await Promise.allSettled([writeBackup(repo, options(source)), writeBackup(repo, options(source))]);
  assert.equal(a.status, 'fulfilled');
  assert.ok(b.status === 'rejected' && code('busy')(b.reason));
  await assert.rejects(withRepoLock(repo, () => withRepoLock({ ...repo, dir: repo.dir.toUpperCase() }, async () => 1)), code('busy'));

  await makeSource(source, 'dump of day two', {});
  await assert.rejects(writeBackup(repo, { ...options(source), signal: AbortSignal.abort() }), code('cancelled'));
  const stop = new AbortController();
  const io = faultyIo((op, path) => {
    if (op === 'create' && path.includes('objects')) stop.abort();
  });
  await assert.rejects(writeBackup({ ...repo, io }, { ...options(source), signal: stop.signal }), code('cancelled'));
  assert.equal((await snapshots(repo.dir)).length, 1);
});

test('a folder or link in the place of an object is not replaced', async (t) => {
  const { source, repo } = await setUp(t);
  const name = repo.keys.objectName(Buffer.from(sha('dump of day one'), 'hex'));
  await mkdir(join(repo.dir, 'objects', name.slice(0, 2), name), { recursive: true });
  await assert.rejects(writeBackup(repo, options(source)), code('folder_not_ours'));

  const other = await setUp(t);
  await mkdir(join(other.root, 'elsewhere'));
  await symlink(join(other.root, 'elsewhere'), join(other.repo.dir, 'objects'), 'junction');
  await assert.rejects(writeBackup(other.repo, options(other.source)), code('folder_not_ours'));
  assert.deepEqual(await readdir(join(other.root, 'elsewhere')), []);
});

test('a folder that is no longer this workspace is not written to', async (t) => {
  const { source, repo } = await setUp(t);
  await rm(join(repo.dir, 'snapshots', 'repo.json'));
  await rm(join(repo.dir, 'repo.json'));
  // Named after another repository, so not even the host's own copy is written there.
  await rename(repo.dir, `${repo.dir}-moved`);
  await mkdir(repo.dir.replace(/.{8}$/, '00000000'));
  await assert.rejects(writeBackup({ ...repo, dir: repo.dir.replace(/.{8}$/, '00000000') }, options(source)), code('missing'));
  await rename(`${repo.dir}-moved`, repo.dir);
  await assert.rejects(writeBackup({ ...repo, dir: repo.dir.replace(/.{8}$/, '00000000') }, options(source)), code('missing'));
  await rm(repo.dir, { recursive: true });
  await assert.rejects(writeBackup(repo, options(source)), code('folder_unreachable'));
});

test('each file is flushed and read back before it gets its name', async (t) => {
  const { source, repo } = await setUp(t);
  const log: [string, string][] = [];
  const io = faultyIo((op, path) => log.push([op, path]));
  await writeBackup({ ...repo, io }, options(source));
  const renames = log.filter(([op]) => op === 'rename');
  assert.equal(renames.length, 4);
  for (const [, temporary] of renames) {
    const steps = log.filter(([, path]) => path === temporary).map(([op]) => op).filter((op) => op !== 'write' && op !== 'read');
    assert.deepEqual(steps, ['create', 'sync', 'close', 'lstat', 'open', 'close', 'rename']);
  }
});

test('every file sealed has its own salt', async (t) => {
  const { source, repo } = await setUp(t);
  await writeBackup(repo, options(source));
  await writeBackup(repo, options(source));
  const paths = Object.keys(await files(repo.dir)).filter((path) => !path.endsWith('repo.json'));
  const salts = await Promise.all(paths.map(async (path) => (await readFile(join(repo.dir, path))).subarray(6, 38).toString('hex')));
  assert.equal(new Set(salts).size, 5);
});

test('cancelling stops between chunks', async (t) => {
  const { source, repo } = await setUp(t);
  await makeSource(source, Buffer.alloc(5 * 1024 * 1024, 1), {});
  const stop = new AbortController();
  let writes = 0;
  const io = faultyIo((op, path) => {
    // The header, then the first chunk.
    if (op === 'write' && path.includes('objects') && ++writes === 2) stop.abort();
  });
  await assert.rejects(writeBackup({ ...repo, io }, { ...options(source), signal: stop.signal }), code('cancelled'));
  assert.equal(writes, 2);
});

/** A backup of three files, and where the object of one of them is. */
async function stored(t: TestContext) {
  const set = await setUp(t);
  const first = await writeBackup(set.repo, options(set.source));
  const object = set.repo.keys.objectName(Buffer.from(sha(BLOBS['projects/alpha/plan']), 'hex'));
  return { ...set, first, object, path: join(set.repo.dir, 'objects', object.slice(0, 2), object) };
}
/** As a program that lets others read a file, but not replace it. */
const unreplaceable = (held: string) => (op: string, path: string) => {
  // A rename is told its first path only: the object's folder is where its temporary file is.
  if (op === 'rename' && path.startsWith(dirname(held))) throw errno('EPERM');
};

test('an object listed as damaged that reads back well is not written again', async (t) => {
  const { source, repo, object, path } = await stored(t);
  const before = await readFile(path);
  const io = faultyIo(unreplaceable(path));
  const result = await writeBackup({ ...repo, io }, { ...options(source), rewrite: new Set([object]) });
  assert.deepEqual([result.written, result.reused, result.rewritten], [0, 3, [object]]);
  assert.ok(before.equals(await readFile(path)));
});

test('a listed object that the backup does not need is forgotten only when it is good', async (t) => {
  const { source, repo, object, path } = await stored(t);
  await makeSource(source, 'dump of day two', {});
  const gone = 'ab'.repeat(32);
  const second = await writeBackup(repo, { ...options(source), rewrite: new Set([object, gone]) });
  assert.deepEqual(second.rewritten, [object]);

  const flipped = await readFile(path);
  flipped[60]! ^= 1;
  await writeFile(path, flipped);
  // Still damaged, and there is nothing to write it from: it stays on the host's list.
  assert.deepEqual((await writeBackup(repo, { ...options(source), rewrite: new Set([object]) })).rewritten, []);
});

test('a damaged object that cannot be replaced fails the backup', async (t) => {
  const { source, repo, first, object, path } = await stored(t);
  const flipped = await readFile(path);
  flipped[60]! ^= 1;
  await writeFile(path, flipped);
  const io = faultyIo(unreplaceable(path));
  await assert.rejects(writeBackup({ ...repo, io }, { ...options(source), rewrite: new Set([object]) }), code('file_locked'));
  assert.deepEqual(await snapshots(repo.dir), [first.name]);
});

test("the host is told a backup's name, and can save it, before the snapshot is written", async (t) => {
  const { source, repo } = await setUp(t);
  const told: [string, string[]][] = [];
  const beforeSnapshot = async (name: string) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    told.push([name, await snapshots(repo.dir)]);
  };
  const { name } = await writeBackup(repo, { ...options(source), beforeSnapshot });
  assert.deepEqual(told, [[name, []]]);
  const failing = async () => {
    throw new Error('the host could not save it');
  };
  await assert.rejects(writeBackup(repo, { ...options(source), beforeSnapshot: failing }), /could not save/);
  assert.deepEqual(await snapshots(repo.dir), [name]);
});

test('a few objects are written at once, all before the snapshot, and none after a failure returns', async (t) => {
  const { source, repo } = await setUp(t);
  const blobs = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`sheet-${i}`, `Fictional sheet ${i}`]));
  await makeSource(source, 'dump', blobs);
  const open = new Set<string>();
  let most = 0;
  const log: string[] = [];
  const watch = (fail: number) => {
    let renames = 0;
    return faultyIo((op, path) => {
      log.push(`${op} ${path}`);
      if (!path.includes('tmp') || !path.includes('objects')) return;
      if (op === 'create') most = Math.max(most, open.add(path).size);
      if (op === 'rename') {
        open.delete(path);
        if (++renames === fail) throw errno('ENOSPC');
      }
    });
  };
  await assert.rejects(writeBackup({ ...repo, io: watch(3) }, options(source)), code('disk_full'));
  const atReturn = log.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(log.length, atReturn);
  assert.ok(Object.keys(await files(repo.dir)).every((path) => !path.includes('tmp')));

  log.length = most = 0;
  open.clear();
  await writeBackup({ ...repo, io: watch(0) }, options(source));
  assert.ok(most > 1 && most <= 4, `${most} at once`);
  const snapshotAt = log.findIndex((line) => line.startsWith('create') && line.includes('snapshots'));
  const renamed = log.findLastIndex((line) => line.startsWith('rename') && line.includes('objects'));
  assert.ok(renamed > 0 && renamed < snapshotAt);
});

test('content kept under two paths is read from the one that still has it', async (t) => {
  const text = 'Fictional plan A-101, kept in two projects';
  const paths = ['projects/alpha/plan', 'projects/beta/plan'] as const;
  const harms = {
    changed: (path: string) => writeFile(path, text.toUpperCase()),
    cut: (path: string) => truncate(path, 3),
    gone: (path: string) => rm(path),
  };
  for (const [label, harm] of Object.entries(harms)) {
    for (const bad of paths) {
      // Whole, and in parts.
      for (const partBytes of [undefined, 16]) {
        const where = `${label} ${bad} ${partBytes}`;
        const { root, source, repo } = await setUp(t);
        await makeSource(source, 'dump', Object.fromEntries(paths.map((path) => [path, text])));
        await harm(join(source, 'blobs', bad));
        const { name } = await writeBackup(repo, { ...options(source), partBytes });
        const out = join(root, 'restored');
        await restoreBackup(repo, name, out);
        for (const path of paths) assert.equal(await readFile(join(out, 'blobs', path), 'utf8'), text, where);
      }
    }
  }
});
