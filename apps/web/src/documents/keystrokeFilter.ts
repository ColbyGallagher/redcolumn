/**
 * Lets a field's keystroke script refuse typing even though the script runs in a worker and answers a little
 * later. The box shows what is typed at once; each change is replayed, in order, on the text the script has
 * accepted so far, and one it refuses is taken out of the box once the answers are in, with whatever was
 * typed after it kept (so "12a3.5" typed fast into a number field still ends as "123.5").
 */

/** A change to a text: `remove` characters at `start` became `add`. */
export interface Edit {
  start: number;
  remove: number;
  add: string;
}

/** The change that made `prev` into `next`: what they do not share at the start and the end. */
export function diffEdit(prev: string, next: string): Edit {
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev--;
    endNext--;
  }
  return { start, remove: endPrev - start, add: next.slice(start, endNext) };
}

export class KeystrokeFilter {
  /** The text the script has accepted. */
  accepted: string;
  /** What the box shows. */
  private shown: string;
  private pending = 0;
  /** Changes refused since the box last matched `accepted`: later changes were typed on text that held them. */
  private refused: Edit[] = [];
  private queue: Promise<void> = Promise.resolve();

  /**
   * `ask(before, after)` says whether the script accepts the change of `before` into `after`; `settle(text)`
   * puts `text` in the box when every change has been answered and the box shows something else.
   */
  constructor(
    initial: string,
    private readonly ask: (before: string, after: string) => Promise<boolean>,
    private readonly settle: (text: string) => void,
  ) {
    this.accepted = initial;
    this.shown = initial;
  }

  /** Once every change typed so far has been answered: the text the script accepted. */
  async whenSettled(): Promise<string> {
    let q: Promise<void>;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue);
    return this.accepted;
  }

  /** The box now shows `next`. */
  type(next: string): void {
    const edit = diffEdit(this.shown, next);
    this.shown = next;
    this.pending++;
    this.queue = this.queue.then(async () => {
      // Where the change lands on the accepted text: earlier refused changes left their text out of it.
      let start = edit.start;
      for (const r of this.refused) if (r.start < edit.start) start -= r.add.length - r.remove;
      const before = this.accepted;
      start = Math.max(0, Math.min(before.length, start));
      const after = before.slice(0, start) + edit.add + before.slice(start + edit.remove);
      let ok = true;
      try {
        ok = await this.ask(before, after);
      } catch {
        // Scripts that cannot be run do not stop typing.
      }
      if (ok) this.accepted = after;
      else this.refused.push(edit);
      if (--this.pending === 0) {
        this.refused = [];
        if (this.shown !== this.accepted) {
          this.shown = this.accepted;
          this.settle(this.accepted);
        }
      }
    });
  }
}
