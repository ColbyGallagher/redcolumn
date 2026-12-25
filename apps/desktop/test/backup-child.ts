// The backup process of backup.integration.test.ts: what backup-process.ts does, over a plain Node IPC
// channel in place of an Electron utility process.
import { serveBackups } from '../src/host/backup-worker';

serveBackups({ post: (message) => void process.send!(message), onMessage: (listener) => void process.on('message', listener) });
