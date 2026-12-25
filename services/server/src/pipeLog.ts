// Where the hosted server's log goes. The app reads it through a pipe, and if it stops reading or
// closes its end, the server carries on. Writing through process.stdout would not do: on Windows that
// write is synchronous, and a full pipe stops the whole process.
import { write } from 'node:fs';

/** Lines waiting beyond this are dropped. */
const MAX_WAITING = 1 << 20;

export function pipeLog(fd = 1, maxWaiting = MAX_WAITING) {
  let waiting = '';
  let writing = false;
  let broken = false;
  let idle: (() => void)[] = [];

  function send(chunk: Buffer): void {
    write(fd, chunk, 0, chunk.length, null, (err, written) => {
      if (err?.code === 'EAGAIN') return void setTimeout(send, 50, chunk);
      if (err) broken = true;
      else if (written < chunk.length) return send(chunk.subarray(written));
      writing = false;
      next();
    });
  }

  function next(): void {
    if (writing) return;
    if (broken || !waiting) {
      waiting = '';
      for (const done of idle.splice(0)) done();
      return;
    }
    writing = true;
    const chunk = Buffer.from(waiting);
    waiting = '';
    send(chunk);
  }

  return {
    write(line: string): void {
      if (broken || waiting.length + line.length > maxWaiting) return;
      waiting += line;
      next();
    },
    /** True once everything is written, false if that takes longer than `ms`. */
    flush(ms: number): Promise<boolean> {
      if (!writing) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms, false);
        idle.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    },
  };
}
