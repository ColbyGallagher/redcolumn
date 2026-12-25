// Run by backup-runner.test.ts as a process of its own: one backup with a clean-up, ending itself just
// before or just after the save of the state with the given number. Prints how many saves there were.
import { BackupRunner } from '../src/host/backup-runner';
import { stateStore, type StateStore } from '../src/host/backup-state';
import { fakeDump, request } from './backup-runner-helpers';

export interface Job {
  paths: { dataDir: string; stateFile: string; blobDir: string; staging: string };
  stopAt: number;
  after: boolean;
  time: number;
}

async function run({ paths, stopAt, after, time }: Job) {
  const real = stateStore(paths.stateFile);
  let saves = 0;
  const store: StateStore = {
    load: real.load,
    putAside: real.putAside,
    async save(state) {
      saves++;
      if (saves === stopAt && !after) process.kill(process.pid, 'SIGKILL');
      await real.save(state);
      if (saves === stopAt) process.kill(process.pid, 'SIGKILL');
    },
  };
  const runner = new BackupRunner({ paths, store, dump: fakeDump(() => 'dump of the killed run'), now: () => new Date(time) });
  await runner.backUp(request({ retention: { keepDaily: 1, keepWeekly: 0 } }));
  process.stdout.write(String(saves));
}

void run(JSON.parse(process.argv[2]!) as Job);
