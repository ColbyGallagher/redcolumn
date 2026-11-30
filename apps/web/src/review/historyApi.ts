import { getJson, type FetchLike } from './documentsApi.ts';

/** One change to a document or its issues, as the server lists it for a reader. */
export interface HistoryEntry {
  /** The operation that made the change. */
  id: string;
  /** The server's clock, ms since the epoch. */
  at: number;
  /** The author's clock when they made it offline, or null. */
  clientTime: number | null;
  actor: { userId: string; name: string | null };
  /** The operation's type, such as `status.transition` or `response.create`. */
  type: string;
  markupId: string | null;
  issueId: string | null;
  detail: Record<string, unknown>;
}

export interface HistoryPage {
  /** Newest first. */
  entries: HistoryEntry[];
  /** Asks for the page of older changes, or null when these are the oldest. Opaque: it is handed back as it is. */
  next: string | null;
}

export interface HistoryTarget {
  projectId: string;
  documentId: string;
}

/** The history of a document, or of one markup of it (and its issue). Only what the person may see is returned. */
export function getHistory(target: HistoryTarget, markupId: string | null, fetchImpl?: FetchLike, before: string | null = null): Promise<HistoryPage> {
  const base = `/api/projects/${encodeURIComponent(target.projectId)}/documents/${encodeURIComponent(target.documentId)}/history`;
  const query = [markupId === null ? null : `markupId=${encodeURIComponent(markupId)}`, before === null ? null : `before=${encodeURIComponent(before)}`].filter(Boolean);
  return getJson<HistoryPage>(query.length ? `${base}?${query.join('&')}` : base, fetchImpl);
}
