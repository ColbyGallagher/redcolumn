import type { DocumentSummary } from './documentsApi.ts';

/*
 * What the overview says about each project beyond what the project list gives. It is worked out
 * from the project's document list, which the project's view reads too.
 */

export interface ProjectSummary {
  documents: number;
  /** When the newest revision was added, or null with none. */
  latestRevisionAt: string | null;
}

export function summarizeDocuments(documents: readonly DocumentSummary[]): ProjectSummary {
  let latest: string | null = null;
  for (const document of documents) {
    for (const { createdAt } of document.revisions) {
      if (createdAt && (latest === null || Date.parse(createdAt) > Date.parse(latest))) latest = createdAt;
    }
  }
  return { documents: documents.length, latestRevisionAt: latest };
}

/** How many document lists the overview reads at once. */
export const SUMMARY_READS_AT_ONCE = 4;

/**
 * Reads something for each id, a few at a time, and hands each answer to `done` as it arrives:
 * null for one that failed. Nothing more is read, or handed over, once `wanted` says no.
 */
export async function readEach<T>(
  ids: readonly string[],
  atOnce: number,
  read: (id: string) => Promise<T>,
  done: (id: string, answer: T | null) => void,
  wanted: () => boolean,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < ids.length && wanted()) {
      const id = ids[next++]!;
      let answer: T | null = null;
      try {
        answer = await read(id);
      } catch {
        // Said as unavailable; the others are still read.
      }
      if (wanted()) done(id, answer);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, ids.length) }, worker));
}

/** Where a key moves the focus in a list of `count` items from item `index`, or null for other keys. */
export function movedFocus(key: string, index: number, count: number): number | null {
  if (key === 'ArrowDown' || key === 'ArrowRight') return Math.min(index + 1, count - 1);
  if (key === 'ArrowUp' || key === 'ArrowLeft') return Math.max(index - 1, 0);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}
