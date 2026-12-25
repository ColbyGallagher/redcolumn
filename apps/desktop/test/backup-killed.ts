// Run by backup-kill.test.ts as a process of its own: does one backup, clean-up or repair, and kills
// itself just before the file operation with the given number. Prints how many there were if it ends.
import { openRepository, repairRepoFile } from '../src/host/backup-repo';
import { pruneBackups } from '../src/host/backup-prune';
import { writeBackup } from '../src/host/backup-write';
import { faultyIo } from './backup-helpers';

export interface Job {
  operation: 'backup' | 'prune' | 'repair';
  dir: string;
  backupKey: string;
  repoFile: string;
  source: string;
  known: string[];
  stopAt: number;
}

async function run(job: Job) {
  let step = 0;
  const io = faultyIo(() => {
    if (++step === job.stopAt) process.kill(process.pid, 'SIGKILL');
  });
  const repo = await openRepository(job.dir, Buffer.from(job.backupKey, 'hex'), { hostCopy: job.repoFile, io });
  const now = new Date('2031-01-01T00:00:00Z');
  if (job.operation === 'repair') await repairRepoFile(repo);
  if (job.operation === 'backup') await writeBackup(repo, { source: job.source, settings: {}, kind: 'manual', now: () => now });
  if (job.operation === 'prune') {
    const retention = { keepDaily: 1, keepWeekly: 0, keepBeforeUpdate: 0 };
    await pruneBackups(repo, { known: job.known, now, retention });
  }
  process.stdout.write(String(step));
}

void run(JSON.parse(process.argv[2]!) as Job);
