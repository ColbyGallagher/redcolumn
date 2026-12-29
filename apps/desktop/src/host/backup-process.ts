/**
 * The backup process: an Electron utility process. Reading one large snapshot blocks its thread for
 * seconds and takes a lot of memory, so none of this runs in the main process (backup-read.ts).
 */
import { serveBackups } from './backup-worker';

const parent = process.parentPort;

serveBackups({ post: (message) => parent.postMessage(message), onMessage: (listener) => void parent.on('message', ({ data }) => listener(data)) });
