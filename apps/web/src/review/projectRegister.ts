import { msg } from '@nb/i18n';
import { MARKUP_LABELS, type Markup, type MarkupStatusDef, type MarkupType, type Reply } from '@nb/markup';
import { summaryPdf, type SummaryColumn, type SummaryRow } from '@nb/markup/summary';
import type { StatusCategory, StatusDef } from '@nb/ops';
import { BUILT_IN_COLUMNS, type Cell, type ListColumn, type ListRowData } from '../columns/listColumns.ts';
import {
  exportRegisterWorkbook,
  withStatuses,
  type RegisterColumn,
  type RegisterTemplate,
  type RegisterValue,
} from '../sheetsync/register.ts';
import { registerIssueLabel } from './issueNumbering.ts';
import type { ProjectRegisterData, ProjectRegisterEntry } from './registerApi.ts';

/*
 * Live project register helpers: filtering, counts, conversion to ListRowData for the existing
 * register templates (.xlsx export), and landscape PDF register export via `@nb/markup/summary`.
 */

export interface RegisterFilter {
  /** Document id, or '' for all documents. */
  documentId: string;
  /** Status id ('none' for no status, '__open__' for all open, '__closed__' for all closed), or '' for all. */
  statusId: string;
  /** Document discipline, or '' for all. */
  discipline: string;
  /** Free-text search across issue number, document, sheet, subject, comment, author, and replies. */
  search: string;
  /** When true, hide markups that have no raised issue and no comment/text. */
  onlyIssues: boolean;
  /** Filter by tick/checkmark state. */
  ticked: 'all' | 'yes' | 'no';
}

export const EMPTY_REGISTER_FILTER: RegisterFilter = {
  documentId: '',
  statusId: '',
  discipline: '',
  search: '',
  onlyIssues: false,
  ticked: 'all',
};

const CATEGORY_COLOURS: Readonly<Record<StatusCategory, string>> = { open: '#d97706', closed: '#16a34a', void: '#6b7280' };
const STATUS_COLOURS: Readonly<Record<string, string>> = { actioned: '#7c3aed', answered: '#0891b2' };

/** Converts a server project's statuses into the `MarkupStatusDef[]` shape used by register templates. */
export function projectStatusDefs(statuses: readonly StatusDef[]): MarkupStatusDef[] {
  return [
    { id: 'none', name: 'None', color: '#9aa1a9' },
    ...statuses.map((s) => ({
      id: s.id,
      name: s.name,
      color: (Object.hasOwn(STATUS_COLOURS, s.id) ? STATUS_COLOURS[s.id] : undefined) ?? CATEGORY_COLOURS[s.category],
    })),
  ];
}

/** The revision a register entry was raised on, falling back to its newest one for an older server. */
export function revisionRaisedOn(entry: Pick<ProjectRegisterEntry, 'revisionLabel' | 'revisionRaisedOnLabel'>): string {
  return entry.revisionRaisedOnLabel ?? entry.revisionLabel;
}

/** The revision recorded as checked when the entry was closed; empty when open or not recorded. */
export function revisionChecked(entry: Pick<ProjectRegisterEntry, 'revisionCheckedLabel'>): string {
  return entry.revisionCheckedLabel ?? '';
}

/** Primary comment text for a register entry: comment, else text content. */
export function entryBodyText(entry: Pick<ProjectRegisterEntry, 'comment' | 'text'>): string {
  return (entry.comment || entry.text || '').trim();
}

/** Display label for a status id in the project's status set. */
export function registerStatusName(statusId: string, statuses: readonly StatusDef[]): string {
  if (!statusId || statusId === 'none') return msg('Open');
  return statuses.find((s) => s.id === statusId)?.name ?? statusId;
}

/** Whether a status id counts as closed in the project's status set. */
export function isClosedStatus(statusId: string, statuses: readonly StatusDef[]): boolean {
  return statuses.find((s) => s.id === statusId)?.category === 'closed';
}

/** Filters project register entries by document, status, discipline, tick, issue presence, and search text. */
export function filterRegisterEntries(
  entries: readonly ProjectRegisterEntry[],
  filter: RegisterFilter,
  statuses: readonly StatusDef[],
): ProjectRegisterEntry[] {
  const query = filter.search.trim().toLowerCase();
  const statusById = new Map(statuses.map((s) => [s.id, s]));

  return entries.filter((entry) => {
    if (filter.documentId && entry.documentId !== filter.documentId) return false;
    if (filter.discipline && (entry.discipline ?? '') !== filter.discipline) return false;
    if (filter.onlyIssues && !entry.issueId) return false;
    if (filter.ticked === 'yes' && !entry.checked) return false;
    if (filter.ticked === 'no' && entry.checked) return false;

    if (filter.statusId) {
      if (filter.statusId === '__open__') {
        const cat = statusById.get(entry.statusId)?.category;
        if (cat === 'closed' || cat === 'void') return false;
      } else if (filter.statusId === '__closed__') {
        if (statusById.get(entry.statusId)?.category !== 'closed') return false;
      } else if (entry.statusId !== filter.statusId) {
        return false;
      }
    }

    if (query) {
      const haystack = [
        entry.issueNumber !== null ? `#${entry.issueNumber} ${entry.issueNumber}` : registerIssueLabel(entry),
        entry.documentNumber,
        entry.documentTitle,
        entry.discipline ?? '',
        entry.revisionLabel,
        entry.sheetNumber,
        `p.${entry.pageIndex + 1}`,
        entry.subject,
        entry.label,
        entry.comment,
        entry.text,
        entry.authorName,
        entry.closedByName ?? '',
        ...entry.replies.map((r) => `${r.authorName} ${r.text}`),
      ]
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}

export interface RegisterSummaryCounts {
  total: number;
  open: number;
  closed: number;
  ticked: number;
}

/** Counts of total, open, closed, and ticked entries. */
export function registerSummaryCounts(entries: readonly ProjectRegisterEntry[], statuses: readonly StatusDef[]): RegisterSummaryCounts {
  const statusById = new Map(statuses.map((s) => [s.id, s]));
  let open = 0;
  let closed = 0;
  let ticked = 0;
  for (const e of entries) {
    const cat = statusById.get(e.statusId)?.category;
    if (cat === 'closed') closed += 1;
    else if (cat !== 'void') open += 1;
    if (e.checked) ticked += 1;
  }
  return { total: entries.length, open, closed, ticked };
}

/** Distinct disciplines present across the project's documents. */
export function registerDisciplines(register: ProjectRegisterData): string[] {
  const set = new Set<string>();
  for (const doc of register.documents) {
    if (doc.discipline?.trim()) set.add(doc.discipline.trim());
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Additional project-level columns available when exporting a multi-document register. */
export const PROJECT_REGISTER_EXTRA_COLUMNS: readonly ListColumn[] = [
  { key: 'document', label: 'Document', defaultWidth: 180 },
  { key: 'documentNumber', label: 'Document No', defaultWidth: 110 },
  { key: 'revision', label: 'Revision', defaultWidth: 64 },
  { key: 'discipline', label: 'Discipline', defaultWidth: 100 },
  { key: 'responses', label: 'Responses', defaultWidth: 200 },
  { key: 'closedBy', label: 'Closed by', defaultWidth: 110 },
  { key: 'closedAt', label: 'Date closed', defaultWidth: 120 },
  { key: 'revisionChecked', label: 'Revision checked', defaultWidth: 80 },
];

export function projectRegisterColumns(): ListColumn[] {
  return [...BUILT_IN_COLUMNS, ...PROJECT_REGISTER_EXTRA_COLUMNS];
}

const col = (header: string, key: string, width?: number): RegisterColumn => ({
  header,
  field: { kind: 'column', key },
  ...(width ? { width } : {}),
});

/** Default project register template including document, revision, status, responses, and close-out columns. */
export function projectStarterTemplate(id: string, statuses: readonly MarkupStatusDef[], now: number): RegisterTemplate {
  return withStatuses(
    {
      id,
      name: 'Project comment register',
      sheet: 'Register',
      headerRow: 4,
      firstCol: 0,
      columns: [
        col('Item No', 'seq', 9),
        col('Document', 'document', 28),
        col('Rev', 'revision', 8),
        col(msg('Revision raised on'), 'raisedRev', 10),
        col('Sheet', 'sheet', 14),
        col('Subject', 'subject', 18),
        col('Comment', 'comment', 48),
        col('Raised by', 'author', 16),
        col('Date raised', 'created', 18),
        col('Status', 'status', 14),
        col('Ticked', 'checked', 9),
        { header: 'Designer Response', field: { kind: 'reply', index: 1 }, width: 44 },
        { header: 'Response by', field: { kind: 'responder', index: 1 }, width: 16 },
        { header: 'Reviewer Close-out', field: { kind: 'reply', index: 2 }, width: 38 },
        col('Closed by', 'closedBy', 16),
        col('Date closed', 'closedAt', 18),
        col(msg('Revision checked'), 'revisionChecked', 10),
      ],
      statuses: [],
      protection: 'protected',
      cells: [
        { row: 0, col: 0, text: 'Project comment register', bold: true },
        { row: 1, col: 0, text: 'Project' },
        { row: 1, col: 2, value: 'project' },
        { row: 2, col: 0, text: 'Exported' },
        { row: 2, col: 2, value: 'exportDate' },
      ],
      updatedAt: now,
    },
    statuses,
  );
}

function isoDate(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function docLabel(entry: Pick<ProjectRegisterEntry, 'documentNumber' | 'documentTitle'>): string {
  if (entry.documentNumber && entry.documentTitle && entry.documentTitle !== entry.documentNumber) {
    return `${entry.documentNumber} — ${entry.documentTitle}`;
  }
  return entry.documentTitle || entry.documentNumber;
}

function responsesSummary(entry: ProjectRegisterEntry): string {
  if (!entry.replies.length) return '';
  return entry.replies.map((r) => `${r.authorName}: ${r.text}`).join('\n');
}

const cell = (text: string, num: number | null = null): Cell => ({ text, num });

/**
 * Converts a `ProjectRegisterEntry` into a `ListRowData` so it flows directly through the existing
 * register template exporter (`exportRegisterWorkbook`).
 */
export function entryToListRowData(entry: ProjectRegisterEntry, statuses: readonly MarkupStatusDef[]): ListRowData {
  const statusDef = statuses.find((s) => s.id === entry.statusId);
  const statusText = entry.statusId === 'none' ? '' : (statusDef?.name ?? entry.statusId);
  const replies: Reply[] = entry.replies.map((r) => ({
    id: r.id,
    author: r.authorName,
    text: r.text,
    createdAt: r.createdAt,
    ...(r.parentId ? { parentId: r.parentId } : {}),
  }));
  const body = entryBodyText(entry);
  const pageLabel = entry.sheetNumber || `p. ${entry.pageIndex + 1}`;

  const markup: Markup = {
    id: entry.markupId,
    type: entry.markupType as MarkupType,
    pageIndex: entry.pageIndex,
    points: [],
    style: { stroke: entry.color || '#dc2626', fill: 'none', width: 1, opacity: 1 },
    author: entry.authorName,
    createdAt: entry.createdAt,
    modifiedAt: entry.modifiedAt,
    status: entry.statusId || 'none',
    ...(entry.issueNumber !== null ? { seq: entry.issueNumber } : {}),
    ...(entry.checked ? { checked: true } : {}),
    ...(entry.subject ? { subject: entry.subject } : {}),
    ...(entry.label ? { label: entry.label } : {}),
    ...(body ? { comment: body } : {}),
    ...(replies.length ? { replies } : {}),
  };

  const cells: Record<string, Cell> = {
    seq: cell(registerIssueLabel(entry, 'plain'), entry.issueNumber),
    subject: cell(entry.subject),
    label: cell(entry.label),
    page: cell(String(entry.pageIndex + 1), entry.pageIndex + 1),
    sheet: cell(pageLabel),
    author: cell(entry.authorName),
    date: cell(isoDate(entry.modifiedAt)),
    created: cell(isoDate(entry.createdAt)),
    status: cell(statusText),
    checked: cell(entry.checked ? '✓' : '', entry.checked ? 1 : 0),
    raisedRev: cell(revisionRaisedOn(entry)),
    comment: cell(body),
    type: cell(MARKUP_LABELS[entry.markupType as MarkupType] ?? entry.markupType),
    color: cell(entry.color),
    document: cell(docLabel(entry)),
    documentNumber: cell(entry.documentNumber),
    revision: cell(entry.revisionLabel),
    discipline: cell(entry.discipline ?? ''),
    responses: cell(responsesSummary(entry)),
    closedBy: cell(entry.closedByName ?? ''),
    closedAt: cell(isoDate(entry.closedAt)),
    revisionChecked: cell(revisionChecked(entry)),
  };

  return { markup, cells };
}

export interface ProjectRegisterXlsxOptions {
  /** Template to use; defaults to `projectStarterTemplate`. */
  template?: RegisterTemplate;
  /** Export timestamp (ISO); defaults to now. */
  exportedAt?: string;
  /** Overrides for header cells above the table. */
  values?: Partial<Record<RegisterValue, string>>;
}

/** Exports the project register (respecting active filters) to an `.xlsx` workbook via the existing register templates. */
export function exportProjectRegisterXlsx(
  register: ProjectRegisterData,
  entries: readonly ProjectRegisterEntry[],
  options: ProjectRegisterXlsxOptions = {},
): Uint8Array {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const statuses = projectStatusDefs(register.statuses);
  const template = options.template
    ? withStatuses(options.template, statuses)
    : projectStarterTemplate('project-register', statuses, Date.now());
  const rows = entries.map((e) => entryToListRowData(e, statuses));
  const projectLabel = [register.project.number, register.project.name].filter(Boolean).join(' — ');
  const values: Partial<Record<RegisterValue, string>> = {
    project: projectLabel,
    document: projectLabel,
    exportDate: exportedAt.slice(0, 10),
    ...options.values,
  };
  return exportRegisterWorkbook({
    rows,
    columns: projectRegisterColumns(),
    statuses,
    template,
    docId: `project:${register.project.id}`,
    exportedAt,
    values,
  });
}

export interface ProjectRegisterPdfOptions {
  /** Export timestamp (ISO); defaults to now. */
  exportedAt?: string;
  /** Optional active filter description shown in the PDF subtitle. */
  filterSummary?: string;
}

/** Exports the filtered project register as a landscape multi-page PDF table using `@nb/markup/summary`. */
export async function exportProjectRegisterPdf(
  register: ProjectRegisterData,
  entries: readonly ProjectRegisterEntry[],
  options: ProjectRegisterPdfOptions = {},
): Promise<Uint8Array> {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const projectLabel = [register.project.number, register.project.name].filter(Boolean).join(' — ');
  const counts = registerSummaryCounts(entries, register.statuses);
  const subtitleParts = [
    `${counts.total} ${counts.total === 1 ? 'item' : 'items'}`,
    `${counts.open} open`,
    `${counts.closed} closed`,
    `Exported ${exportedAt.slice(0, 10)}`,
    ...(options.filterSummary ? [options.filterSummary] : []),
  ];

  const columns: SummaryColumn[] = [
    { label: '#', width: 34, align: 'right' },
    { label: 'Document', width: 110 },
    { label: 'Rev', width: 36 },
    { label: msg('Rev raised'), width: 40 },
    { label: 'Sheet', width: 58 },
    { label: 'Subject', width: 82 },
    { label: 'Comment', width: 180 },
    { label: 'Author', width: 74 },
    { label: 'Raised', width: 60 },
    { label: 'Status', width: 68 },
    { label: 'Responses', width: 110 },
    { label: 'Closed', width: 78 },
    { label: msg('Rev checked'), width: 40 },
  ];

  const rows: SummaryRow[] = entries.map((entry) => {
    const statusLabel = registerStatusName(entry.statusId, register.statuses);
    const statusCell = entry.checked ? `${statusLabel} [✓]` : statusLabel;
    const closedCell = entry.closedByName
      ? `${entry.closedByName}${entry.closedAt ? `\n${isoDate(entry.closedAt)}` : ''}`
      : '';
    return {
      color: entry.color || undefined,
      cells: [
        registerIssueLabel(entry, 'plain'),
        docLabel(entry),
        entry.revisionLabel,
        revisionRaisedOn(entry),
        entry.sheetNumber || `p. ${entry.pageIndex + 1}`,
        entry.subject,
        entryBodyText(entry),
        entry.authorName,
        isoDate(entry.createdAt),
        statusCell,
        responsesSummary(entry),
        closedCell,
        revisionChecked(entry),
      ],
    };
  });

  const totals = [
    `Total: ${counts.total}   Open: ${counts.open}   Closed: ${counts.closed}   Ticked: ${counts.ticked}`,
  ];

  return summaryPdf({
    title: `${projectLabel} — Comment Register`,
    subtitle: subtitleParts.join(' · '),
    columns,
    rows,
    totals,
  });
}

/** Safe filename stem for a project register export. */
export function registerFileName(projectName: string, ext: 'xlsx' | 'pdf', templateName?: string): string {
  const clean = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').trim();
  const base = clean(projectName) || 'Project';
  const suffix = templateName ? ` ${clean(templateName)}` : ' Comment Register';
  return `${base}${suffix}.${ext}`;
}
