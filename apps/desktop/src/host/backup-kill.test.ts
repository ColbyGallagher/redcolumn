/**
 * A real process killed at points spread over a backup, a clean-up and a repair of repo.json: no handler
 * or `finally` of it runs. Whatever it leaves must open, restore, and take the same operation again.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeSource, RECOVERY_KEY, setUp } from '../../test/backup-helpers';
import type { Job } from '../../test/backup-killed';
import { listBackups, verifyBackups } from './backup-read';
import { openRepository, openWithRecoveryKey } from './backup-repo';
import { writeBackup } from './backup-write';

const POINTS = 20;
const testFile = (name: string) => new URL(`../../test/${name}`, import.meta.url);

function start(job: Job) {
  const args = ['--experimental-strip-types', '--import', testFile('resolve-ts.mjs').href, fileURLToPath(testFile('backup-killed.ts'))];
  return spawnSync(process.execPath, [...args, JSON.stringify(job)], { encoding: 'utf8', timeout: 60_000 });
}

/** Three days of backups and a source for a fourth. */
async function prepared(t: TestContext) {
  const set = await setUp(t);
  const known: string[] = [];
  for (const n of [1, 2, 3]) {
    await makeSource(set.source, `dump ${n}`, { kept: 'Fictional site plan', [`new-${n}`]: `Fictional sheet ${n}` });
    known.push((await writeBackup(set.repo, { source: set.source, settings: {}, kind: 'scheduled', now: () => new Date(Date.UTC(2030, 0, n)) })).name);
  }
  await makeSource(set.source, 'dump 4', { kept: 'Fictional site plan', new: 'Fictional sheet 4' });
  return { ...set, known };
}

for (const operation of ['backup', 'prune', 'repair'] as const) {
  test(`a ${operation} killed at any of ${POINTS} points leaves a repository that works`, async (t) => {
    const { repo, source, known, root } = await prepared(t);
    if (operation === 'repair') await writeFile(join(repo.dir, 'repo.json'), 'gone bad');
    const pristine = join(root, 'pristine');
    await cp(repo.dir, pristine, { recursive: true, preserveTimestamps: true });
    const reset = async () => {
      await rm(repo.dir, { recursive: true });
      await cp(pristine, repo.dir, { recursive: true, preserveTimestamps: true });
    };
    const job = { operation, dir: repo.dir, backupKey: repo.backupKey.toString('hex'), repoFile: repo.repoFile, source, known };

    const whole = start({ ...job, stopAt: 0 });
    assert.equal(whole.status, 0, whole.stderr);
    const steps = Number(whole.stdout);
    assert.ok(steps >= 5, `${steps} steps`);
    // From the first operation to the last, evenly.
    const points = new Set(Array.from({ length: POINTS }, (_, i) => 1 + Math.round((i * (steps - 1)) / (POINTS - 1))));
    for (const stopAt of points) {
      await reset();
      const killed = start({ ...job, stopAt });
      assert.equal(killed.stdout, '', `step ${stopAt} of ${steps} was not reached`);
      assert.notEqual(killed.status, 0);

      const left = await openRepository(repo.dir, repo.backupKey, { hostCopy: repo.repoFile });
      assert.equal((await openWithRecoveryKey(repo.dir, RECOVERY_KEY)).repoFile, repo.repoFile, `step ${stopAt}`);
      const names = (await listBackups(left)).map((b) => b.name);
      // A clean-up keeps the last one; the others never remove any.
      for (const name of operation === 'prune' ? known.slice(-1) : known) assert.ok(names.includes(name), `step ${stopAt}`);
      for (const { name, problem } of (await verifyBackups(left)).backups) assert.equal(problem, null, `step ${stopAt}: ${name}`);

      const again = start({ ...job, stopAt: 0 });
      assert.equal(again.status, 0, `step ${stopAt}: ${again.stderr}`);
      for (const { problem } of (await verifyBackups(left)).backups) assert.equal(problem, null, `again after step ${stopAt}`);
      if (operation === 'repair') assert.equal(await readFile(join(repo.dir, 'repo.json'), 'utf8'), repo.repoFile);
    }
  });
}
