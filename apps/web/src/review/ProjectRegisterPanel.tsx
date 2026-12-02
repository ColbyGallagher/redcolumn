import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import type { RegisterTemplate } from '../sheetsync/register';
import { exportServerRevisionAnnotatedPdf } from './annotatedPdfExport';
import { serverFileId, type RevisionTarget } from './documentsApi';
import {
  EMPTY_REGISTER_FILTER,
  entryBodyText,
  exportProjectRegisterPdf,
  exportProjectRegisterXlsx,
  filterRegisterEntries,
  isClosedStatus,
  registerDisciplines,
  registerFileName,
  registerStatusName,
  registerSummaryCounts,
  type RegisterFilter,
} from './projectRegister';
import type { ProjectRegisterData, ProjectRegisterEntry } from './registerApi';
import { isUnreachable, type ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ProjectRegisterPanelProps {
  workspace: ServerWorkspace;
  project: ServerProjectSummary;
  /** User-saved register templates, offered alongside the built-in project register template. */
  registerTemplates?: readonly RegisterTemplate[];
  /** Opens a server document revision at a specific page and markup in the viewer. */
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
}

function downloadBytes(filename: string, bytes: Uint8Array, mime: string): void {
  const blob = new Blob([bytes as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function describeRegisterError(err: unknown): string {
  if (err instanceof ServerClientError) {
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.status === 403 || err.status === 404) return msg('Project not found or you no longer have access.');
    return msg('Request failed ({code}).', { code: err.code });
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

function describeAnnotatedPdfExportError(err: unknown): string {
  if (err instanceof ServerClientError || isUnreachable(err)) return describeRegisterError(err);
  return err instanceof Error && err.message
    ? msg('Could not export the PDF: {value}', { value: err.message })
    : msg('Could not export the PDF.');
}

function shortDate(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function formatDocumentName(entry: ProjectRegisterEntry): string {
  if (entry.documentNumber && entry.documentTitle && entry.documentTitle !== entry.documentNumber) {
    return `${entry.documentNumber} · ${entry.documentTitle}`;
  }
  return entry.documentTitle || entry.documentNumber;
}

const DEFAULT_TEMPLATE_OPTION = '__default__';

/** Live comment and issue register across all documents of a server project, with Excel, PDF, and annotated PDF exports. */
export function ProjectRegisterPanel({
  workspace,
  project,
  registerTemplates = [],
  onOpenRevision,
}: ProjectRegisterPanelProps) {
  const { refreshes, uploaded, offline } = useServerWorkspace(workspace);
  const finishedUploads = uploaded[project.id] ?? 0;

  const [register, setRegister] = useState<ProjectRegisterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'xlsx' | 'pdf' | 'annotatedPdf' | null>(null);
  const [filter, setFilter] = useState<RegisterFilter>(EMPTY_REGISTER_FILTER);
  const [templateId, setTemplateId] = useState<string>(DEFAULT_TEMPLATE_OPTION);
  const reading = useRef(0);

  const load = useCallback(async () => {
    const read = ++reading.current;
    setLoading(true);
    try {
      const next = await workspace.getProjectRegister(project.id);
      if (read !== reading.current) return;
      setRegister(next);
      setError(null);
    } catch (err) {
      if (read !== reading.current) return;
      if (err instanceof ServerClientError && (err.status === 403 || err.status === 404)) setRegister(null);
      setError(describeRegisterError(err));
    } finally {
      if (read === reading.current) setLoading(false);
    }
  }, [workspace, project.id]);

  useEffect(() => {
    void load();
    return () => {
      reading.current += 1;
    };
  }, [load, refreshes, finishedUploads]);

  const disciplines = useMemo(() => (register ? registerDisciplines(register) : []), [register]);

  const filtered = useMemo(
    () => (register ? filterRegisterEntries(register.entries, filter, register.statuses) : []),
    [register, filter],
  );

  const counts = useMemo(
    () => (register ? registerSummaryCounts(filtered, register.statuses) : { total: 0, open: 0, closed: 0, ticked: 0 }),
    [register, filtered],
  );

  const hasActiveFilter =
    !!filter.documentId ||
    !!filter.statusId ||
    !!filter.discipline ||
    !!filter.search.trim() ||
    filter.onlyIssues ||
    filter.ticked !== 'all';

  const selectedDocument = useMemo(
    () => (filter.documentId && register ? register.documents.find((d) => d.id === filter.documentId) ?? null : null),
    [filter.documentId, register],
  );

  const selectedTemplate = useMemo(
    () => (templateId === DEFAULT_TEMPLATE_OPTION ? undefined : registerTemplates.find((t) => t.id === templateId)),
    [templateId, registerTemplates],
  );

  const handleExportXlsx = () => {
    if (!register) return;
    setExportError(null);
    setExporting('xlsx');
    try {
      const bytes = exportProjectRegisterXlsx(register, filtered, {
        ...(selectedTemplate ? { template: selectedTemplate } : {}),
      });
      const filename = registerFileName(register.project.name, 'xlsx', selectedTemplate?.name);
      downloadBytes(filename, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : msg('Could not export the Excel register.'));
    } finally {
      setExporting(null);
    }
  };

  const handleExportPdf = async () => {
    if (!register) return;
    setExportError(null);
    setExporting('pdf');
    try {
      const parts: string[] = [];
      if (selectedDocument) parts.push(selectedDocument.number || selectedDocument.title);
      if (filter.discipline) parts.push(filter.discipline);
      if (filter.statusId === '__open__') parts.push(msg('Open'));
      else if (filter.statusId === '__closed__') parts.push(msg('Closed'));
      else if (filter.statusId) parts.push(registerStatusName(filter.statusId, register.statuses));
      if (filter.search.trim()) parts.push(`"${filter.search.trim()}"`);

      const bytes = await exportProjectRegisterPdf(register, filtered, {
        ...(parts.length ? { filterSummary: parts.join(', ') } : {}),
      });
      const filename = registerFileName(register.project.name, 'pdf');
      downloadBytes(filename, bytes, 'application/pdf');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : msg('Could not export the PDF register.'));
    } finally {
      setExporting(null);
    }
  };

  const handleExportAnnotatedPdf = async () => {
    if (!selectedDocument?.latestRevisionId) return;
    setExportError(null);
    setExporting('annotatedPdf');
    try {
      const result = await exportServerRevisionAnnotatedPdf(
        {
          projectId: project.id,
          documentId: selectedDocument.id,
          revisionId: selectedDocument.latestRevisionId,
        },
        workspace.authenticatedFetch(),
      );
      downloadBytes(result.filename, result.bytes, 'application/pdf');
    } catch (err) {
      setExportError(describeAnnotatedPdfExportError(err));
    } finally {
      setExporting(null);
    }
  };

  const openEntry = (entry: ProjectRegisterEntry) => {
    const target: RevisionTarget = {
      projectId: project.id,
      documentId: entry.documentId,
      revisionId: entry.revisionId,
      pageIndex: entry.pageIndex,
      markupId: entry.markupId,
    };
    void workspace.openOnce(serverFileId(target), () => onOpenRevision(target));
  };

  return (
    <section className="server-register" aria-label={msg('Register for {name}', { name: project.name })}>
      <div className="server-register-toolbar">
        <div className="server-register-summary" role="status">
          <span className="connect-pill">{msg('{count, plural, one {# item} other {# items}}', { count: counts.total })}</span>
          <span className="connect-pill">{msg('{count} open', { count: counts.open })}</span>
          <span className="connect-pill">{msg('{count} closed', { count: counts.closed })}</span>
          {counts.ticked > 0 && <span className="connect-pill">{msg('{count} ticked', { count: counts.ticked })}</span>}
        </div>
        <div className="server-register-exports">
          <label className="server-register-template">
            <span className="sr-only">{msg('Excel template')}</span>
            <select
              aria-label={msg('Excel template')}
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
            >
              <option value={DEFAULT_TEMPLATE_OPTION}>{msg('Project register (default)')}</option>
              {registerTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn small"
            disabled={!register || exporting !== null}
            onClick={handleExportXlsx}
          >
            {exporting === 'xlsx' ? msg('Exporting…') : msg('Export Excel (.xlsx)')}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!register || exporting !== null}
            onClick={() => void handleExportPdf()}
          >
            {exporting === 'pdf' ? msg('Exporting…') : msg('Export PDF')}
          </button>
          {selectedDocument?.latestRevisionId && (
            <button
              type="button"
              className="btn small"
              disabled={!!offline || exporting !== null}
              onClick={() => void handleExportAnnotatedPdf()}
            >
              {exporting === 'annotatedPdf' ? msg('Exporting…') : msg('Export Annotated PDF')}
            </button>
          )}
          <button type="button" className="btn small" disabled={loading || !!offline} onClick={() => void load()}>
            {msg('Refresh')}
          </button>
        </div>
      </div>

      <div className="server-register-filters">
        <input
          type="search"
          className="server-register-search"
          aria-label={msg('Search register')}
          placeholder={msg('Search comments, sheets, authors…')}
          value={filter.search}
          onChange={(e) => setFilter((f) => ({ ...f, search: e.target.value }))}
        />
        <select
          aria-label={msg('Filter by document')}
          value={filter.documentId}
          onChange={(e) => setFilter((f) => ({ ...f, documentId: e.target.value }))}
        >
          <option value="">{msg('All documents')}</option>
          {register?.documents.map((doc) => (
            <option key={doc.id} value={doc.id}>
              {doc.number && doc.title && doc.title !== doc.number ? `${doc.number} · ${doc.title}` : doc.title || doc.number}
            </option>
          ))}
        </select>
        <select
          aria-label={msg('Filter by status')}
          value={filter.statusId}
          onChange={(e) => setFilter((f) => ({ ...f, statusId: e.target.value }))}
        >
          <option value="">{msg('All statuses')}</option>
          <option value="__open__">{msg('Open (all)')}</option>
          <option value="__closed__">{msg('Closed (all)')}</option>
          <option value="none">{msg('No status')}</option>
          {register?.statuses.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {disciplines.length > 0 && (
          <select
            aria-label={msg('Filter by discipline')}
            value={filter.discipline}
            onChange={(e) => setFilter((f) => ({ ...f, discipline: e.target.value }))}
          >
            <option value="">{msg('All disciplines')}</option>
            {disciplines.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label={msg('Filter by ticked')}
          value={filter.ticked}
          onChange={(e) => setFilter((f) => ({ ...f, ticked: e.target.value as RegisterFilter['ticked'] }))}
        >
          <option value="all">{msg('Any tick state')}</option>
          <option value="yes">{msg('Ticked')}</option>
          <option value="no">{msg('Not ticked')}</option>
        </select>
        <label className="server-register-check">
          <input
            type="checkbox"
            checked={filter.onlyIssues}
            onChange={(e) => setFilter((f) => ({ ...f, onlyIssues: e.target.checked }))}
          />
          <span>{msg('Issues only')}</span>
        </label>
        {hasActiveFilter && (
          <button type="button" className="btn small" onClick={() => setFilter(EMPTY_REGISTER_FILTER)}>
            {msg('Clear filters')}
          </button>
        )}
      </div>

      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {exportError && (
        <div className="connect-error" role="alert">
          {exportError}
        </div>
      )}

      {register === null ? (
        loading && !error ? <p className="connect-muted">{msg('Loading register…')}</p> : null
      ) : filtered.length === 0 ? (
        <p className="connect-muted">
          {register.entries.length === 0
            ? msg('No comments or markups in this project yet.')
            : msg('No register items match the current filters.')}
        </p>
      ) : (
        <div className="server-register-table-wrap">
          <table className="server-register-table">
            <thead>
              <tr>
                <th scope="col">{msg('#')}</th>
                <th scope="col">{msg('Status')}</th>
                <th scope="col">{msg('Tick')}</th>
                <th scope="col">{msg('Document')}</th>
                <th scope="col">{msg('Rev')}</th>
                <th scope="col">{msg('Sheet')}</th>
                <th scope="col">{msg('Subject')}</th>
                <th scope="col">{msg('Comment')}</th>
                <th scope="col">{msg('Author')}</th>
                <th scope="col">{msg('Raised')}</th>
                <th scope="col">{msg('Responses')}</th>
                <th scope="col">{msg('Closed by')}</th>
                <th scope="col">{msg('Closed')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry) => {
                const body = entryBodyText(entry);
                const statusLabel = registerStatusName(entry.statusId, register.statuses);
                const closed = isClosedStatus(entry.statusId, register.statuses);
                const latestReply = entry.replies.at(-1);
                return (
                  <tr
                    key={entry.markupId}
                    className={closed ? 'server-register-row is-closed' : 'server-register-row'}
                    onClick={() => openEntry(entry)}
                  >
                    <td className="server-register-num">
                      <button
                        type="button"
                        className="link server-register-open"
                        onClick={(e) => {
                          e.stopPropagation();
                          openEntry(entry);
                        }}
                        title={msg('Open in viewer')}
                      >
                        {entry.issueNumber !== null ? `#${entry.issueNumber}` : '—'}
                      </button>
                    </td>
                    <td>
                      <span className="connect-pill">{statusLabel}</span>
                    </td>
                    <td className="server-register-tick">{entry.checked ? '✓' : ''}</td>
                    <td className="server-register-doc" title={formatDocumentName(entry)}>
                      {formatDocumentName(entry)}
                    </td>
                    <td>{entry.revisionLabel}</td>
                    <td>{entry.sheetNumber || msg('p. {page}', { page: entry.pageIndex + 1 })}</td>
                    <td>{entry.subject}</td>
                    <td className="server-register-comment" title={body}>
                      {body}
                    </td>
                    <td>{entry.authorName}</td>
                    <td className="server-register-date">{shortDate(entry.createdAt)}</td>
                    <td
                      className="server-register-replies"
                      title={latestReply ? `${latestReply.authorName}: ${latestReply.text}` : undefined}
                    >
                      {entry.replies.length > 0
                        ? msg('{count} · {author}: {text}', {
                            count: entry.replies.length,
                            author: latestReply!.authorName,
                            text: latestReply!.text,
                          })
                        : ''}
                    </td>
                    <td>{entry.closedByName ?? ''}</td>
                    <td className="server-register-date">{shortDate(entry.closedAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
