import { useCallback, useLayoutEffect, useState, type RefObject, type SetStateAction } from 'react';
import { keep, kept } from './projectPlace.ts';

/** State that is found again when the component comes back with the same key. */
export function useKeptState<T>(key: string, initial: T): [T, (next: SetStateAction<T>) => void] {
  const [value, setValue] = useState<T>(() => kept<T>(key) ?? initial);
  const set = useCallback(
    (next: SetStateAction<T>) =>
      setValue((current) => {
        const made = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
        keep(key, made);
        return made;
      }),
    [key],
  );
  return [value, set];
}

type Positions = Record<string, { top: number; left: number }>;

/**
 * How far the register was scrolled, in its view and in its table. What is put back waits for the
 * register to be read again, and gives way to the person's own scrolling.
 */
export function useKeptScroll(inside: RefObject<HTMLElement | null>, key: string, on: boolean): void {
  useLayoutEffect(() => {
    const view = inside.current?.closest<HTMLElement>('.server-view');
    if (!on || !view) return;
    const want: Positions = { ...kept<Positions>(key) };
    let restoring = Object.keys(want).length > 0;
    const table = () => view.querySelector<HTMLElement>('.server-register-table-wrap');
    const observer = new MutationObserver(() => restore());
    const stop = () => {
      restoring = false;
      observer.disconnect();
    };
    function restore() {
      for (const [name, to] of Object.entries(want)) {
        const element = name === 'page' ? view! : table();
        if (!element) continue;
        element.scrollTop = to.top;
        element.scrollLeft = to.left;
        if (Math.abs(element.scrollTop - to.top) < 1) delete want[name];
      }
      if (!Object.keys(want).length) stop();
    }
    const record = (e: Event) => {
      const name = e.target === view ? 'page' : e.target === table() ? 'table' : null;
      if (restoring || !name) return;
      const { scrollTop: top, scrollLeft: left } = e.target as HTMLElement;
      keep<Positions>(key, { ...kept<Positions>(key), [name]: { top, left } });
    };
    const theirs = ['wheel', 'pointerdown', 'keydown'] as const;
    view.addEventListener('scroll', record, true);
    for (const type of theirs) view.addEventListener(type, stop, { passive: true });
    if (restoring) {
      observer.observe(view, { childList: true, subtree: true });
      restore();
    }
    // Before the next section is drawn, so that its own length is not taken for a scroll of this one.
    return () => {
      observer.disconnect();
      view.removeEventListener('scroll', record, true);
      for (const type of theirs) view.removeEventListener(type, stop);
    };
  }, [inside, key, on]);
}
