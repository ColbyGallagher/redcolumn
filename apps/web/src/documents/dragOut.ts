import { msg } from '@nb/i18n';

/** Page numbers as people read them: [2, 3, 4, 7] is "3-5, 8". */
export function pageRanges(pages: readonly number[]): string {
  const sorted = [...pages].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i]!;
    while (sorted[i + 1] === sorted[i]! + 1) i++;
    const to = sorted[i]!;
    out.push(from === to ? `${from + 1}` : `${from + 1}-${to + 1}`);
  }
  return out.join(', ');
}

/** "plan pages 3-5.pdf" */
export function dragOutName(documentName: string, pages: readonly number[]): string {
  const name = documentName.replace(/\.pdf$/i, '');
  return `${msg('{name} {count, plural, one {page {pages}} other {pages {pages}}}', { name, count: pages.length, pages: pageRanges(pages) })}.pdf`;
}

/** Where a dragged thumbnail is: over the panel, elsewhere in the window, or outside the window. */
export type DragZone = 'panel' | 'window' | 'outside';

export interface DragOutSource {
  /** The PDF of the dragged pages. */
  build(): Promise<Uint8Array>;
  /** Hands it to the desktop app to write; null when it will not. */
  prepare(data: Uint8Array): Promise<string | null>;
  /** Starts the system's drag of that file. The mouse button must still be held. */
  start(id: string): void;
}

export interface DragOut {
  move(zone: DragZone): void;
  /** The button was released, or the drag cancelled: nothing starts after this. */
  end(): void;
}

/**
 * One thumbnail drag's way out of the window. The PDF is built once the pages leave the panel (they
 * may be heading out), and the system drag starts when they are outside the window and it is ready.
 */
export function dragOut(source: DragOutSource, onStarted: () => void, onError: (err: unknown) => void): DragOut {
  let zone: DragZone = 'panel';
  let over = false;
  let working = false;
  let built: Promise<Uint8Array> | null = null;
  let prepared: Promise<string | null> | null = null;
  const build = () => {
    if (!built) {
      built = source.build();
      // Reported when the pages leave the window; a reorder that never does stays quiet.
      built.catch(() => undefined);
    }
    return built;
  };
  const leave = async () => {
    if (working) return;
    working = true;
    try {
      const data = await build();
      if (over || zone !== 'outside') return;
      prepared ??= source.prepare(data);
      const id = await prepared;
      if (over || zone !== 'outside' || !id) return;
      over = true;
      source.start(id);
      onStarted();
    } catch (err) {
      if (!over) onError(err);
      over = true;
    } finally {
      working = false;
    }
  };
  return {
    move(next) {
      zone = next;
      if (over || next === 'panel') return;
      if (next === 'window') void build();
      else void leave();
    },
    end() {
      over = true;
    },
  };
}
