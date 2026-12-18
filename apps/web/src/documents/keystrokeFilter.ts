/**
 * Lets a field's keystroke script refuse typing even though the script runs in a worker and answers a little
 * later. The box shows what is typed at once. Every character the user typed is tracked on its own: each
 * change is replayed, in order, on the text the script has accepted so far, and the characters of one the
 * script refuses are taken out of the box once the answers are in. Whatever was typed or deleted after them
 * stays, because later changes name characters, not positions ("12a3.5" typed fast into a number field ends as
 * "123.5", and deleting a refused letter before the answer arrives deletes that letter and nothing else).
 */

/** A change to a text: `remove` characters at `start` became `add`. Characters are code points, never halves of a surrogate pair. */
export interface Edit {
  start: number;
  remove: number;
  add: string;
}

/** The change that made `prev` into `next`: what they do not share at the start and the end, in code points. */
export function diffEdit(prev: string, next: string): Edit {
  return diffPoints([...prev], [...next]);
}

function diffPoints(prev: string[], next: string[]): Edit {
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev--;
    endNext--;
  }
  return { start, remove: endPrev - start, add: next.slice(start, endNext).join('') };
}

/** One character the box has held. */
interface Item {
  ch: string;
  /** The script has accepted the change that typed it (the starting text is accepted). */
  accepted: boolean;
  /** The user has deleted it: the box no longer shows it. */
  deleted: boolean;
  /** The script has accepted the change that deleted it. */
  gone: boolean;
}

/** One typed change, waiting for its answer. */
interface Step {
  removed: Item[];
  added: Item[];
}

export class KeystrokeFilter {
  /** The text the script has accepted. */
  accepted: string;
  /** What the box shows. */
  private shown: string;
  /** Every character the box has held since it last matched the accepted text, in the order of the text. */
  private items: Item[];
  private pending = 0;
  private queue: Promise<void> = Promise.resolve();

  /**
   * `ask(before, after)` says whether the script accepts the change of `before` into `after`; `settle(text,
   * caret)` puts `text` in the box when every change has been answered and the box shows something else, and
   * `caret(offset)` says where an offset in the text the box showed lands in `text`. `settle` returns false
   * when the box cannot take the text now (an IME is composing): the filter then still counts the box as showing
   * what it showed, and settles once the next `type` has been answered (the editor calls it with the box's
   * text when the composition ends, even if that text is unchanged).
   */
  constructor(
    initial: string,
    private readonly ask: (before: string, after: string) => Promise<boolean>,
    private readonly settle: (text: string, caret: (offset: number) => number) => unknown,
  ) {
    this.accepted = initial;
    this.shown = initial;
    this.items = KeystrokeFilter.fresh(initial);
  }

  private static fresh(text: string): Item[] {
    return [...text].map((ch) => ({ ch, accepted: true, deleted: false, gone: false }));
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

  private acceptedText(): string {
    return this.items.filter((i) => i.accepted && !i.gone).map((i) => i.ch).join('');
  }

  /** The box now shows `next`. */
  type(next: string): void {
    // Code points throughout: a change never starts or ends inside a surrogate pair.
    const edit = diffPoints([...this.shown], [...next]);
    const { start, remove } = edit;
    this.shown = next;
    const visible = this.items.filter((i) => !i.deleted);
    const removed = visible.slice(start, start + remove);
    for (const i of removed) i.deleted = true;
    const added: Item[] = [...edit.add].map((ch) => ({ ch, accepted: false, deleted: false, gone: false }));
    // Where they go among all the items: after what was replaced, else after the character before, else first.
    const after = removed.length ? removed[removed.length - 1] : start > 0 ? visible[start - 1] : null;
    const at = after ? this.items.indexOf(after) + 1 : 0;
    this.items.splice(at, 0, ...added);
    const step: Step = { removed, added };
    this.pending++;
    this.queue = this.queue.then(() => this.answer(step));
  }

  private async answer(step: Step): Promise<void> {
    const before = this.acceptedText();
    // What the script sees: this change on the accepted text (later changes are not in it yet).
    for (const i of step.removed) i.gone = true;
    for (const i of step.added) i.accepted = true;
    const after = this.acceptedText();
    let ok = true;
    if (after !== before) {
      try {
        ok = await this.ask(before, after);
      } catch {
        // Scripts that cannot be run do not stop typing.
      }
    }
    if (!ok) {
      // Refused: its characters were never accepted, and what it deleted is still there.
      for (const i of step.removed) i.gone = false;
      for (const i of step.added) i.accepted = false;
    }
    this.accepted = this.acceptedText();
    if (--this.pending === 0) {
      const final = this.accepted;
      if (this.shown !== final) {
        const items = this.items;
        const shownBefore = this.shown;
        const visible = items.filter((i) => !i.deleted);
        const caret = (offset: number) => {
          const n = [...shownBefore.slice(0, offset)].length;
          const at = n > 0 ? visible[Math.min(n, visible.length) - 1] : undefined;
          const last = at ? items.indexOf(at) : -1;
          const kept = items.slice(0, last + 1).filter((i) => i.accepted && !i.gone).map((i) => i.ch).join('');
          return kept.length;
        };
        // The box takes the text now, or later: until it has, the filter's idea of what the box shows stays.
        if (this.settle(final, caret) === false) return;
        this.shown = final;
      }
      this.items = KeystrokeFilter.fresh(final);
    }
  }
}
