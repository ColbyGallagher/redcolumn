import { msg } from '@nb/i18n';
import type { CustomColumn, Markup, MarkupStatusDef, StatusChange } from '@nb/markup';
import { exportWithAnnotations, type ExportOptions } from '@nb/markup/export';
import { projectMarkups } from '@nb/sync';
import { defaultFetch, getRevisionFile, type FetchLike, type RevisionTarget } from './documentsApi.ts';
import { projectStatusDefs } from './projectRegister.ts';
import { getRevisionSnapshot } from './registerApi.ts';

/*
 * Bluebeam-compatible PDF export for server documents. Projects server issue numbers, statuses,
 * checkmarks, replies, and author names onto a cloned `Markup[]` without mutating the live store,
 * then writes them through the existing `@nb/markup/export` annotation writer.
 */

export const ISSUE_NUMBER_COLUMN_ID = 'server:issueNumber';

export interface BluebeamProjectionOptions {
  statuses: readonly MarkupStatusDef[];
  /** Existing custom columns on the document, if any. */
  extraColumns?: readonly CustomColumn[];
  /** Include a Bluebeam custom column for server issue numbers when any markup is numbered. Defaults to true. */
  includeIssueNumberColumn?: boolean;
}

export interface BluebeamProjection {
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
 * Clones and enriches `markups` for Bluebeam PDF export without mutating any input markup or store.
 * - Adds a Bluebeam custom column (`Issue No`) when any markup carries a server issue number (`seq`).
 * - Ensures markups with an active status carry a `statusHistory` entry so Bluebeam's Markups List
 *   Status column reflects their current status.
 * - Normalises reply ordering (chronological) while keeping author names, timestamps and threading.
 */
export function projectMarkupsForBluebeamExport(
  markups: readonly Markup[],
  options: BluebeamProjectionOptions,
): BluebeamProjection {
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

    if (addIssueColumn && clone.seq !== undefined && clone.seq !== null) {
      clone.fields = { ...(clone.fields ?? {}), [ISSUE_NUMBER_COLUMN_ID]: String(clone.seq) };
    }

    if (clone.status && clone.status !== 'none' && (!clone.statusHistory || clone.statusHistory.length === 0)) {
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

export interface ProjectedBluebeamPdfOptions extends BluebeamProjectionOptions {
  pageLabels?: readonly (string | null)[];
  exportOptions?: Omit<ExportOptions, 'columns' | 'statuses' | 'pageLabels'>;
}

/** Writes `markups` (projected for Bluebeam without mutating inputs) into `pdfBytes`. */
export async function exportProjectedBluebeamPdf(
  pdfBytes: ArrayBuffer,
  markups: readonly Markup[],
  options: ProjectedBluebeamPdfOptions,
): Promise<Uint8Array> {
  const projected = projectMarkupsForBluebeamExport(markups, options);
  return exportWithAnnotations(pdfBytes, projected.markups, {
    ...(options.exportOptions ?? {}),
    columns: projected.columns,
    statuses: projected.statuses,
    ...(options.pageLabels ? { pageLabels: options.pageLabels } : {}),
  });
}

/** Safe filename for an exported Bluebeam PDF of a server document revision. */
export function bluebeamExportFileName(documentNumber: string, documentTitle: string, revisionLabel: string): string {
  const clean = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').replace(/\.pdf$/i, '').trim();
  const base = clean(documentNumber) || clean(documentTitle) || 'Document';
  const rev = clean(revisionLabel);
  return `${base}${rev ? ` Rev ${rev}` : ''} (Bluebeam).pdf`;
}

/**
 * Exports any server document revision as a Bluebeam-compatible PDF with its RLS-filtered markups,
 * issues, statuses, checkmarks and replies projected onto `Markup[]`.
 */
export async function exportServerRevisionBluebeamPdf(
  target: RevisionTarget,
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ filename: string; bytes: Uint8Array }> {
  const [snapshot, pdfBytes] = await Promise.all([
    getRevisionSnapshot(target, fetchImpl),
    getRevisionFile(target, fetchImpl),
  ]);
  const names = new Map(snapshot.members.map((m) => [m.userId, m.name]));
  const projectedView = projectMarkups(snapshot.state, {
    revisionId: snapshot.revision.id,
    pages: snapshot.pages,
    laneId: snapshot.laneId,
    resolveAuthor: (actor) => names.get(actor.userId) ?? msg('Unknown user'),
    statuses: snapshot.statuses,
  });
  const bytes = await exportProjectedBluebeamPdf(pdfBytes, projectedView.markups, {
    statuses: projectStatusDefs(snapshot.statuses),
    pageLabels: snapshot.pageLabels,
  });
  return {
    filename: bluebeamExportFileName(snapshot.document.number, snapshot.document.title, snapshot.revision.label),
    bytes,
  };
}
