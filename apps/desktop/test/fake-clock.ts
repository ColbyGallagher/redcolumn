// A clock that moves only when told to.
import type { Clock } from '../src/host/clock';

export class FakeClock implements Clock {
  time = Date.parse('2026-12-25T00:00:00Z');
  private waiting: { at: number; wake: () => void }[] = [];

  now() {
    return this.time;
  }

  sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const entry = {
        at: this.time + ms,
        wake: () => {
          this.waiting = this.waiting.filter((w) => w !== entry);
          signal?.removeEventListener('abort', entry.wake);
          resolve();
        },
      };
      this.waiting.push(entry);
      signal?.addEventListener('abort', entry.wake);
    });
  }

  /** Lets everything that is ready to run do so. */
  async settle() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  /** Moves time on, waking sleepers in the order they are due. */
  async advance(ms: number) {
    const end = this.time + ms;
    await this.settle();
    for (;;) {
      const next = this.waiting.filter((w) => w.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.time = Math.max(this.time, next.at);
      next.wake();
      await this.settle();
    }
    this.time = end;
  }
}
