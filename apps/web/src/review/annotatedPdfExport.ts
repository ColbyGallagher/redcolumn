import { msg } from '@nb/i18n';
import type { CustomColumn, Markup, MarkupStatusDef, Reply, StatusChange } from '@nb/markup';
import { exportWithAnnotations, type ExportOptions } from '@nb/markup/export';
import type { OpsState } from '@nb/ops';
import { projectMarkups } from '@nb/sync';
import { getRevisionFile, type FetchLike, type RevisionTarget } from './documentsApi.ts';
import { exportableMarkups } from './exportableMarkups.ts';
import { projectStatusDefs } from './projectRegister.ts';
import { getRevisionSnapshot, type AudienceQueryOptions } from './registerApi.ts';

/*
 * Annotated PDF export for server documents. Projects server issue numbers, statuses,
 * checkmarks, replies, and author names onto a cloned `Markup[]` without mutating the live store,
 * then writes them through the existing `@nb/markup/export` annotation writer.
 */

export const ISSUE_NUMBER_COLUMN_ID = 'server:issueNumber';

export interface AnnotatedPdfProjectionOptions {
  statuses: readonly MarkupStatusDef[];
  /** Existing custom columns on the document, if any. */
  extraColumns?: readonly CustomColumn[];
  /** Include a custom column for server issue numbers when any markup is numbered. Defaults to true. */
  includeIssueNumberColumn?: boolean;
  /**
   * When provided, replaces any raw `markup.replies` with ONLY the audience-filtered replies for
   * each markup id (and clears `replies` for markups absent from the map).
   */
  audienceRepliesByMarkupId?: ReadonlyMap<string, readonly Reply[]>;
  /**
   * When provided, replaces any raw `markup.statusHistory` with ONLY the audience-filtered status
   * history for each markup id (and clears `statusHistory` for markups absent from the map).
   */
  audienceStatusHistoryByMarkupId?: ReadonlyMap<string, readonly StatusChange[]>;
}

/**
 * Strips any raw/unreleased `replies`, `statusHistory`, `status`, or `pdfAnnot` fields carried on
 * `markupRecord.content` before `projectMarkups` projects the server-filtered `responses` and
 * `statusEvents` onto `Markup[]`. Prevents hidden names, notes, and states from leaking into
 * exported PDF annotations. Also leaves out positions carried from an earlier revision that nobody
 * has confirmed: a PDF annotation cannot say it is only a suggestion.
 */
export function scrubOpsStateForPdfExport(state: OpsState): OpsState {
  const scrubbedMarkups: Record<string, OpsState['markups'][string]> = {};
  for (const [id, record] of Object.entries(state.markups)) {
    const content = structuredClone(record.content) as Record<string, unknown>;
    delete content.replies;
    delete content.statusHistory;
    delete content.status;
    delete content.pdfAnnot;
    scrubbedMarkups[id] = {
      ...record,
      content: content as typeof record.content,
    };
  }
  return {
    ...state,
    markups: scrubbedMarkups,
    placements: Object.fromEntries(Object.entries(state.placements).filter(([, p]) => p.state !== 'suggested')),
  };
}

/**
 * The markups of an open server revision that may be written into a PDF: all but those whose
 * position on it nobody has confirmed. A PDF annotation cannot say it is only a suggestion.
 */
export function confirmedMarkups(markups: readonly Markup[], doc: { unconfirmedPlacements(): ReadonlySet<string> }): Markup[] {
  return exportableMarkups(doc, [...markups]);
}

export interface AnnotatedPdfProjection {
  markups: Markup[];
  columns: CustomColumn[];
  statuses: MarkupStatusDef[];
}

function statusDisplay(statusId: string, statuses: readonly MarkupStatusDef[]): { state: string; model: string } {
  const def = statuses.find((s) => s.id === statusId);
  return {
    state: def?.name || (statusId === 'none' ? 'None' : statusId.charAt(0).toUpperCase() + statusId.slice(1)),
    model: def?.model || 'Review',
  };
}

/**
 * Clones and enriches `markups` for annotated PDF export without mutating any input markup or store.
 * - Adds a custom column (`Issue No`) when any markup carries a server issue number (`seq`).
 * - Ensures markups with an active status carry a `statusHistory` entry so PDF markup lists
 *   reflect their current status.
 * - Normalises reply ordering (chronological) while keeping author names, timestamps and threading.
 */
export function projectMarkupsForPdfExport(
  markups: readonly Markup[],
  options: AnnotatedPdfProjectionOptions,
): AnnotatedPdfProjection {
  const statuses = [...options.statuses];
  const baseColumns = [...(options.extraColumns ?? [])];
  const hasNumbered = markups.some((m) => m.seq !== undefined && m.seq !== null);
  const addIssueColumn = options.includeIssueNumberColumn !== false && hasNumbered;
  const columns: CustomColumn[] =
    addIssueColumn && !baseColumns.some((c) => c.id === ISSUE_NUMBER_COLUMN_ID)
      ? [{ id: ISSUE_NUMBER_COLUMN_ID, name: 'Issue No', type: 'text' }, ...baseColumns]
      : baseColumns;

  const projected: Markup[] = markups.map((source) => {
    const clone = structuredClone(source);

    if (options.audienceRepliesByMarkupId) {
      delete clone.replies;
      const allowedReplies = options.audienceRepliesByMarkupId.get(clone.id);
      if (allowedReplies?.length) {
        clone.replies = structuredClone([...allowedReplies]);
      }
    }

    if (options.audienceStatusHistoryByMarkupId) {
      delete clone.statusHistory;
      const allowedHistory = options.audienceStatusHistoryByMarkupId.get(clone.id);
      if (allowedHistory?.length) {
        clone.statusHistory = structuredClone([...allowedHistory]);
      }
    }

    if (addIssueColumn && clone.seq !== undefined && clone.seq !== null) {
      clone.fields = { ...(clone.fields ?? {}), [ISSUE_NUMBER_COLUMN_ID]: String(clone.seq) };
    }

    if (
      !options.audienceStatusHistoryByMarkupId &&
      clone.status &&
      clone.status !== 'none' &&
      (!clone.statusHistory || clone.statusHistory.length === 0)
    ) {
      const { state, model } = statusDisplay(clone.status, statuses);
      const entry: StatusChange = {
        state,
        model,
        author: clone.author,
        at: clone.modifiedAt || clone.createdAt,
      };
      clone.statusHistory = [entry];
    }

    if (clone.replies?.length) {
      clone.replies = [...clone.replies].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }

    return clone;
  });

  return { markups: projected, columns, statuses };
}

export interface ProjectedPdfExportOptions extends AnnotatedPdfProjectionOptions {
  pageLabels?: readonly (string | null)[];
  exportOptions?: Omit<ExportOptions, 'columns' | 'statuses' | 'pageLabels'>;
}

/** Writes `markups` (projected for PDF export without mutating inputs) into `pdfBytes`. */
export async function exportProjectedPdf(
  pdfBytes: ArrayBuffer,
  markups: readonly Markup[],
  options: ProjectedPdfExportOptions,
): Promise<Uint8Array> {
  const projected = projectMarkupsForPdfExport(markups, options);
  return exportWithAnnotations(pdfBytes, projected.markups, {
    ...(options.exportOptions ?? {}),
    columns: projected.columns,
    statuses: projected.statuses,
    ...(options.pageLabels ? { pageLabels: options.pageLabels } : {}),
  });
}

/** Safe filename for an exported annotated PDF of a server document revision. */
export function annotatedPdfExportFileName(documentNumber: string, documentTitle: string, revisionLabel: string): string {
  // Windows also refuses control characters, and drops dots and spaces at the end of a name.
  const clean = (s: string) =>
    s
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_')
      .replace(/\.pdf$/i, '')
      .replace(/[. ]+$/, '')
      .trim();
  const base = clean(documentNumber) || clean(documentTitle) || 'Document';
  const rev = clean(revisionLabel);
  const name = `${base}${rev ? ` Rev ${rev}` : ''}.pdf`;
  // A device's name is refused as a file's, with any extension.
  return /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(name) ? `_${name}` : name;
}

/**
 * Exports any server document revision as an annotated PDF with its RLS-filtered (and optionally
 * audience-limited) markups, issues, statuses, checkmarks and replies projected onto `Markup[]`.
 * Raw in-markup `replies` and `statusHistory` are always scrubbed before projection.
 */
export async function exportServerRevisionAnnotatedPdf(
  target: RevisionTarget,
  fetchImpl: FetchLike,
  options: AudienceQueryOptions = {},
): Promise<{ filename: string; bytes: Uint8Array }> {
  const [snapshot, pdfBytes] = await Promise.all([
    getRevisionSnapshot(target, fetchImpl, options),
    getRevisionFile(target, fetchImpl),
  ]);
  const names = new Map(snapshot.members.map((m) => [m.userId, m.name]));
  const scrubbedState = scrubOpsStateForPdfExport(snapshot.state);
  const projectedView = projectMarkups(scrubbedState, {
    revisionId: snapshot.revision.id,
    pages: snapshot.pages,
    laneId: snapshot.laneId,
    resolveAuthor: (actor) => names.get(actor.userId) ?? msg('Unknown user'),
    statuses: snapshot.statuses,
  });
  const bytes = await exportProjectedPdf(pdfBytes, projectedView.markups, {
    statuses: projectStatusDefs(snapshot.statuses),
    pageLabels: snapshot.pageLabels,
  });
  return {
    filename: annotatedPdfExportFileName(snapshot.document.number, snapshot.document.title, snapshot.revision.label),
    bytes,
  };
}
