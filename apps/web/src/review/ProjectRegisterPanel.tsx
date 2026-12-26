import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import type { RegisterTemplate } from '../sheetsync/register';
import { exportServerRevisionAnnotatedPdf } from './annotatedPdfExport';
import { AudienceExportDialog } from './AudienceExportDialog';
import { ClampedText } from './ClampedText';
import { shouldPromptForAudience, type AudienceExportFormat } from './audienceExport';
import { CheckerEditDialog, type CheckerDialogMode } from './CheckerEditDialog';
import {
  checkerBadgeLabel,
  checkerChangeOf,
  canCheckerDelete,
  canCheckerEdit,
  formatChangeDate,
  removedByChecker,
  showsCheckerDelete,
  showsCheckerEdit,
} from './checkerEditDelete';
import { serverFileId, type RevisionTarget } from './documentsApi';
import { canSharePendingStatus, hasShareablePendingStatus, sharedStatusIndicator } from './laneStatus';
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
  revisionChecked,
  revisionRaisedOn,
  type RegisterFilter,
} from './projectRegister';
import { registerIssueLabel } from './issueNumbering';
import { getProjectRegister, type ProjectRegisterData, type ProjectRegisterEntry } from './registerApi';
import {
  approveCheckingItems,
  getWorkflowItems,
  returnCheckingItems,
  submitCheckingItems,
  type WorkflowItemRef,
  type WorkflowItemSummary,
  type WorkflowOverview,
} from './releaseApi';
import { ReleasePreviewDialog } from './ReleasePreviewDialog';
import {
  canRunWorkflowAction,
  checkingStateLabel,
  offlineGuardMessage,
  summarizeSelectionActions,
} from './releaseWorkflow';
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
  const [workflow, setWorkflow] = useState<WorkflowOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [workflowNotice, setWorkflowNotice] = useState<string | null>(null);
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const [exporting, setExporting] = useState<'xlsx' | 'pdf' | 'annotatedPdf' | null>(null);
  const [filter, setFilter] = useState<RegisterFilter>(EMPTY_REGISTER_FILTER);
  const [templateId, setTemplateId] = useState<string>(DEFAULT_TEMPLATE_OPTION);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [returnTarget, setReturnTarget] = useState<WorkflowItemRef[] | null>(null);
  const [returnNote, setReturnNote] = useState('');
  const [releaseTargets, setReleaseTargets] = useState<WorkflowItemRef[] | null>(null);
  const [checkerDialog, setCheckerDialog] = useState<{ item: WorkflowItemSummary; mode: CheckerDialogMode } | null>(null);
  const [audienceExportFormat, setAudienceExportFormat] = useState<AudienceExportFormat | null>(null);
  const reading = useRef(0);

  const load = useCallback(async () => {
    const read = ++reading.current;
    setLoading(true);
    try {
      const [next, nextWorkflow] = await Promise.all([
        workspace.getProjectRegister(project.id),
        getWorkflowItems(project.id, undefined, workspace.authenticatedFetch()).catch(() => null),
      ]);
      if (read !== reading.current) return;
      setRegister(next);
      setWorkflow(nextWorkflow);
      setError(null);
    } catch (err) {
      if (read !== reading.current) return;
      if (err instanceof ServerClientError && (err.status === 403 || err.status === 404)) {
        setRegister(null);
        setWorkflow(null);
      }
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

  const workflowByKey = useMemo(() => {
    const map = new Map<string, WorkflowItemSummary>();
    for (const item of workflow?.items ?? []) {
      map.set(`${item.kind}:${item.id}`, item);
    }
    return map;
  }, [workflow]);

  const workflowForEntry = useCallback(
    (entry: ProjectRegisterEntry): WorkflowItemSummary | null => {
      if (entry.issueId) {
        const issueItem = workflowByKey.get(`issue:${entry.issueId}`);
        if (issueItem) return issueItem;
      }
      return workflowByKey.get(`markup:${entry.markupId}`) ?? null;
    },
    [workflowByKey],
  );

  const entryWorkflowKey = useCallback(
    (entry: ProjectRegisterEntry): string => (entry.issueId ? `issue:${entry.issueId}` : `markup:${entry.markupId}`),
    [],
  );

  const selectedWorkflowItems = useMemo(() => {
    const out: WorkflowItemSummary[] = [];
    for (const key of selectedKeys) {
      const item = workflowByKey.get(key);
      if (item) out.push(item);
    }
    return out;
  }, [selectedKeys, workflowByKey]);

  const selectionSummary = useMemo(() => summarizeSelectionActions(selectedWorkflowItems), [selectedWorkflowItems]);
  const removedItems = useMemo(() => removedByChecker(workflow?.items ?? []), [workflow]);
  const offlineNotice = offlineGuardMessage(!!offline);
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((entry) => selectedKeys.has(entryWorkflowKey(entry)));

  const toggleSelectEntry = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const entry of filtered) next.delete(entryWorkflowKey(entry));
      } else {
        for (const entry of filtered) next.add(entryWorkflowKey(entry));
      }
      return next;
    });
  };

  const runCheckingAction = async (
    action: 'submit' | 'approve' | 'return',
    items: readonly WorkflowItemRef[],
    note?: string,
  ) => {
    if (!canRunWorkflowAction(!!offline, items.length)) return;
    setWorkflowBusy(true);
    setWorkflowError(null);
    setWorkflowNotice(null);
    try {
      const fetchImpl = workspace.authenticatedFetch();
      const scopeId = workflow?.scopeId;
      const res =
        action === 'submit'
          ? await submitCheckingItems(project.id, { ...(scopeId ? { scopeId } : {}), items }, fetchImpl)
          : action === 'approve'
            ? await approveCheckingItems(project.id, { ...(scopeId ? { scopeId } : {}), items }, fetchImpl)
            : await returnCheckingItems(
                project.id,
                { ...(scopeId ? { scopeId } : {}), ...(note ? { note } : {}), items },
                fetchImpl,
              );
      const okCount = res.results.filter((r) => r.ok).length;
      const failCount = res.results.length - okCount;
      if (failCount > 0 && okCount === 0) {
        setWorkflowError(msg('Could not update {count, plural, one {# item} other {# items}}.', { count: failCount }));
      } else if (failCount > 0) {
        setWorkflowNotice(msg('{ok} updated, {failed} could not be updated.', { ok: okCount, failed: failCount }));
      } else {
        setWorkflowNotice(
          action === 'submit'
            ? msg('{count, plural, one {# item submitted for check} other {# items submitted for check}}.', { count: okCount })
            : action === 'approve'
              ? msg('{count, plural, one {# item approved} other {# items approved}}.', { count: okCount })
              : msg('{count, plural, one {# item returned to author} other {# items returned to author}}.', { count: okCount }),
        );
      }
      setReturnTarget(null);
      setReturnNote('');
      setSelectedKeys(new Set());
      await load();
    } catch (err) {
      setWorkflowError(describeRegisterError(err));
    } finally {
      setWorkflowBusy(false);
    }
  };

  const runExportXlsx = async (audienceLaneId: string | null) => {
    if (!register) return;
    setExportError(null);
    setExporting('xlsx');
    try {
      const targetRegister = audienceLaneId
        ? await getProjectRegister(project.id, workspace.authenticatedFetch(), { audienceLaneId })
        : register;
      const targetEntries = audienceLaneId
        ? filterRegisterEntries(targetRegister.entries, filter, targetRegister.statuses)
        : filtered;
      const bytes = exportProjectRegisterXlsx(targetRegister, targetEntries, {
        ...(selectedTemplate ? { template: selectedTemplate } : {}),
      });
      const filename = registerFileName(targetRegister.project.name, 'xlsx', selectedTemplate?.name);
      downloadBytes(filename, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : msg('Could not export the Excel register.'));
    } finally {
      setExporting(null);
    }
  };

  const runExportPdf = async (audienceLaneId: string | null) => {
    if (!register) return;
    setExportError(null);
    setExporting('pdf');
    try {
      const targetRegister = audienceLaneId
        ? await getProjectRegister(project.id, workspace.authenticatedFetch(), { audienceLaneId })
        : register;
      const targetEntries = audienceLaneId
        ? filterRegisterEntries(targetRegister.entries, filter, targetRegister.statuses)
        : filtered;
      const parts: string[] = [];
      if (selectedDocument) parts.push(selectedDocument.number || selectedDocument.title);
      if (filter.discipline) parts.push(filter.discipline);
      if (filter.statusId === '__open__') parts.push(msg('Open'));
      else if (filter.statusId === '__closed__') parts.push(msg('Closed'));
      else if (filter.statusId) parts.push(registerStatusName(filter.statusId, targetRegister.statuses));
      if (filter.search.trim()) parts.push(`"${filter.search.trim()}"`);

      const bytes = await exportProjectRegisterPdf(targetRegister, targetEntries, {
        ...(parts.length ? { filterSummary: parts.join(', ') } : {}),
      });
      const filename = registerFileName(targetRegister.project.name, 'pdf');
      downloadBytes(filename, bytes, 'application/pdf');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : msg('Could not export the PDF register.'));
    } finally {
      setExporting(null);
    }
  };

  const runExportAnnotatedPdf = async (audienceLaneId: string | null) => {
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
        audienceLaneId ? { audienceLaneId } : {},
      );
      downloadBytes(result.filename, result.bytes, 'application/pdf');
    } catch (err) {
      setExportError(describeAnnotatedPdfExportError(err));
    } finally {
      setExporting(null);
    }
  };

  const multiSideProject = shouldPromptForAudience(workflow?.lanes);

  const handleExportXlsx = () => {
    if (multiSideProject) {
      setAudienceExportFormat('xlsx');
      return;
    }
    void runExportXlsx(null);
  };

  const handleExportPdf = () => {
    if (multiSideProject) {
      setAudienceExportFormat('pdf');
      return;
    }
    void runExportPdf(null);
  };

  const handleExportAnnotatedPdf = () => {
    if (multiSideProject) {
      setAudienceExportFormat('annotatedPdf');
      return;
    }
    void runExportAnnotatedPdf(null);
  };

  const handleAudienceExportConfirm = async (audienceLaneId: string | null) => {
    if (audienceExportFormat === 'xlsx') {
      await runExportXlsx(audienceLaneId);
    } else if (audienceExportFormat === 'pdf') {
      await runExportPdf(audienceLaneId);
    } else if (audienceExportFormat === 'annotatedPdf') {
      await runExportAnnotatedPdf(audienceLaneId);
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
            onClick={handleExportPdf}
          >
            {exporting === 'pdf' ? msg('Exporting…') : msg('Export PDF')}
          </button>
          {selectedDocument?.latestRevisionId && (
            <button
              type="button"
              className="btn small"
              disabled={!!offline || exporting !== null}
              onClick={handleExportAnnotatedPdf}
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

      {offlineNotice && (
        <div className="release-offline-notice" role="status">
          {offlineNotice}
        </div>
      )}

      {workflow && (
        <div className="release-workflow-bar" role="region" aria-label={msg('Checking and release actions')}>
          <span className="connect-muted">
            {selectedWorkflowItems.length > 0
              ? msg('{count, plural, one {# selected} other {# selected}}', { count: selectedWorkflowItems.length })
              : msg('Select items to submit, check, or release.')}
          </span>
          <div className="release-workflow-actions">
            <button
              type="button"
              className="btn small"
              disabled={workflowBusy || !canRunWorkflowAction(!!offline, selectionSummary.submittable.length)}
              onClick={() =>
                void runCheckingAction(
                  'submit',
                  selectionSummary.submittable.map((i) => ({ kind: i.kind, id: i.id })),
                )
              }
            >
              {msg('Submit for check')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={workflowBusy || !canRunWorkflowAction(!!offline, selectionSummary.approvable.length)}
              onClick={() =>
                void runCheckingAction(
                  'approve',
                  selectionSummary.approvable.map((i) => ({ kind: i.kind, id: i.id })),
                )
              }
            >
              {msg('Approve')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={workflowBusy || !canRunWorkflowAction(!!offline, selectionSummary.returnable.length)}
              onClick={() => {
                setReturnNote('');
                setReturnTarget(selectionSummary.returnable.map((i) => ({ kind: i.kind, id: i.id })));
              }}
            >
              {msg('Return to author')}
            </button>
            <button
              type="button"
              className="btn small primary"
              disabled={
                workflowBusy ||
                !!offline ||
                workflow.gates.length === 0 ||
                selectedWorkflowItems.length === 0
              }
              onClick={() => setReleaseTargets(selectedWorkflowItems.map((i) => ({ kind: i.kind, id: i.id })))}
            >
              {msg('Release…')}
            </button>
            {selectedKeys.size > 0 && (
              <button type="button" className="btn small" onClick={() => setSelectedKeys(new Set())}>
                {msg('Clear selection')}
              </button>
            )}
          </div>
        </div>
      )}

      {returnTarget && (
        <div className="release-return-box" role="region" aria-label={msg('Return note')}>
          <label className="release-dialog-field">
            <span>{msg('Return note (optional)')}</span>
            <textarea
              className="review-textarea"
              rows={2}
              value={returnNote}
              placeholder={msg('Explain what needs to be revised before release…')}
              onChange={(e) => setReturnNote(e.target.value)}
            />
          </label>
          <div className="release-workflow-actions">
            <button
              type="button"
              className="btn small primary"
              disabled={workflowBusy || !!offline}
              onClick={() => void runCheckingAction('return', returnTarget, returnNote)}
            >
              {msg('Confirm return')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={workflowBusy}
              onClick={() => {
                setReturnTarget(null);
                setReturnNote('');
              }}
            >
              {msg('Cancel')}
            </button>
          </div>
        </div>
      )}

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
      {workflowError && (
        <div className="connect-error" role="alert">
          {workflowError}
        </div>
      )}
      {workflowNotice && (
        <div className="release-workflow-notice" role="status">
          {workflowNotice}
        </div>
      )}

      {removedItems.length > 0 && (
        <section className="checker-removed" aria-label={msg('Removed before release')}>
          <h4>{msg('Removed before release')}</h4>
          <ul className="checker-removed-list">
            {removedItems.map((item) => (
              <li key={`${item.kind}:${item.id}`} className="checker-removed-item">
                <span className="checker-removed-title">{item.title || item.id}</span>
                <span className="connect-pill checker-badge">{checkerBadgeLabel(item)}</span>
                {item.deletedAt && <span className="connect-muted">{formatChangeDate(item.deletedAt)}</span>}
                {item.checkerNote && <span className="checker-removed-note">{item.checkerNote}</span>}
                <button type="button" className="link" onClick={() => setCheckerDialog({ item, mode: 'history' })}>
                  {msg('View changes')}
                </button>
              </li>
            ))}
          </ul>
        </section>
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
        <div className="server-register-table-wrap" role="region" aria-label={msg('Register table')}>
          <table className="server-register-table">
            <thead>
              <tr>
                {workflow && (
                  <th scope="col" className="release-select-col">
                    <input
                      type="checkbox"
                      aria-label={msg('Select all visible items')}
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                    />
                  </th>
                )}
                <th scope="col">{msg('#')}</th>
                <th scope="col">{msg('Status')}</th>
                {workflow && <th scope="col">{msg('Checking')}</th>}
                <th scope="col">{msg('Tick')}</th>
                <th scope="col">{msg('Document')}</th>
                <th scope="col">{msg('Rev')}</th>
                <th scope="col" title={msg('Revision raised on')}>
                  {msg('Rev raised')}
                </th>
                <th scope="col">{msg('Sheet')}</th>
                <th scope="col">{msg('Subject')}</th>
                <th scope="col">{msg('Comment')}</th>
                <th scope="col">{msg('Author')}</th>
                <th scope="col">{msg('Raised')}</th>
                <th scope="col">{msg('Responses')}</th>
                <th scope="col">{msg('Closed by')}</th>
                <th scope="col">{msg('Closed')}</th>
                <th scope="col" title={msg('Revision checked')}>
                  {msg('Rev checked')}
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry) => {
                const body = entryBodyText(entry);
                const statusLabel = registerStatusName(entry.statusId, register.statuses);
                const closed = isClosedStatus(entry.statusId, register.statuses);
                const latestReply = entry.replies.at(-1);
                const wfKey = entryWorkflowKey(entry);
                const wfItem = workflowForEntry(entry);
                const sharedIndicator = sharedStatusIndicator(entry, register.statuses);
                const showShareStatus = workflow
                  ? hasShareablePendingStatus(entry, workflow.gates)
                  : false;
                const canShareStatus = workflow
                  ? canSharePendingStatus(entry, workflow.gates, !!offline)
                  : false;
                return (
                  <tr
                    key={entry.markupId}
                    className={closed ? 'server-register-row is-closed' : 'server-register-row'}
                    onClick={() => openEntry(entry)}
                  >
                    {workflow && (
                      <td
                        className="release-select-col"
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={msg('Select item {label}', {
                            label: entry.issueId !== null ? registerIssueLabel(entry) : entry.markupId,
                          })}
                          checked={selectedKeys.has(wfKey)}
                          onChange={() => toggleSelectEntry(wfKey)}
                        />
                      </td>
                    )}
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
                        {entry.issueId !== null ? registerIssueLabel(entry) : '—'}
                      </button>
                    </td>
                    <td
                      className="server-register-status-cell"
                      onClick={
                        sharedIndicator || showShareStatus
                          ? (e) => {
                              e.stopPropagation();
                            }
                          : undefined
                      }
                    >
                      <div className="lane-status-wrap">
                        <span className="connect-pill">{statusLabel}</span>
                        {sharedIndicator && (
                          <span className="connect-pill lane-status-shared" title={sharedIndicator.hint}>
                            {sharedIndicator.label}
                          </span>
                        )}
                        {showShareStatus && entry.pendingStatusEventId && (
                          <button
                            type="button"
                            className="link lane-status-share-btn"
                            disabled={workflowBusy || !canShareStatus}
                            onClick={() =>
                              setReleaseTargets([{ kind: 'statusEvent', id: entry.pendingStatusEventId! }])
                            }
                          >
                            {msg('Share status…')}
                          </button>
                        )}
                      </div>
                    </td>
                    {workflow && (
                      <td
                        className="release-checking-cell"
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        {wfItem ? (
                          <div className="release-checking-wrap">
                            <span
                              className={`connect-pill release-state-${wfItem.checkingState}`}
                              title={wfItem.returnNote ?? undefined}
                            >
                              {checkingStateLabel(wfItem.checkingState)}
                            </span>
                            {wfItem.checkingState === 'returned' && wfItem.returnNote && (
                              <span className="release-return-note" title={wfItem.returnNote}>
                                {wfItem.returnNote}
                              </span>
                            )}
                            <span className="release-row-actions">
                              {wfItem.actions.canSubmit && (
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={workflowBusy || !!offline}
                                  onClick={() => void runCheckingAction('submit', [{ kind: wfItem.kind, id: wfItem.id }])}
                                >
                                  {msg('Submit')}
                                </button>
                              )}
                              {wfItem.actions.canApprove && (
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={workflowBusy || !!offline}
                                  onClick={() => void runCheckingAction('approve', [{ kind: wfItem.kind, id: wfItem.id }])}
                                >
                                  {msg('Approve')}
                                </button>
                              )}
                              {wfItem.actions.canReturn && (
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={workflowBusy || !!offline}
                                  onClick={() => {
                                    setReturnNote('');
                                    setReturnTarget([{ kind: wfItem.kind, id: wfItem.id }]);
                                  }}
                                >
                                  {msg('Return')}
                                </button>
                              )}
                              {wfItem.actions.canRelease && workflow.gates.length > 0 && (
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={workflowBusy || !!offline}
                                  onClick={() => setReleaseTargets([{ kind: wfItem.kind, id: wfItem.id }])}
                                >
                                  {msg('Release')}
                                </button>
                              )}
                            </span>
                            {(showsCheckerEdit(wfItem) || showsCheckerDelete(wfItem)) && (
                              <span className="release-row-actions checker-row-actions">
                                {showsCheckerEdit(wfItem) && (
                                  <button
                                    type="button"
                                    className="link"
                                    disabled={workflowBusy || !canCheckerEdit(wfItem, !!offline)}
                                    title={offline ? msg('Editing as a checker requires a connection to the server.') : undefined}
                                    onClick={() => setCheckerDialog({ item: wfItem, mode: 'edit' })}
                                  >
                                    {msg('Edit')}
                                  </button>
                                )}
                                {showsCheckerDelete(wfItem) && (
                                  <button
                                    type="button"
                                    className="link"
                                    disabled={workflowBusy || !canCheckerDelete(wfItem, !!offline)}
                                    title={offline ? msg('Deleting as a checker requires a connection to the server.') : undefined}
                                    onClick={() => setCheckerDialog({ item: wfItem, mode: 'delete' })}
                                  >
                                    {msg('Delete')}
                                  </button>
                                )}
                              </span>
                            )}
                            {checkerChangeOf(wfItem) !== null && (
                              <span className="checker-change-note">
                                <span className="connect-pill checker-badge" title={wfItem.checkerNote ?? undefined}>
                                  {checkerBadgeLabel(wfItem)}
                                </span>
                                <button
                                  type="button"
                                  className="link"
                                  onClick={() => setCheckerDialog({ item: wfItem, mode: 'history' })}
                                >
                                  {msg('View changes')}
                                </button>
                              </span>
                            )}
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                    )}
                    <td className="server-register-tick">{entry.checked ? '✓' : ''}</td>
                    <td className="server-register-doc" title={formatDocumentName(entry)}>
                      {formatDocumentName(entry)}
                    </td>
                    <td className="server-register-short">{entry.revisionLabel}</td>
                    <td className="server-register-short">{revisionRaisedOn(entry)}</td>
                    <td className="server-register-short">{entry.sheetNumber || msg('p. {page}', { page: entry.pageIndex + 1 })}</td>
                    <td className="server-register-subject">{entry.subject}</td>
                    <td className="server-register-comment">
                      <ClampedText text={body} />
                    </td>
                    <td className="server-register-short">{entry.authorName}</td>
                    <td className="server-register-date">{shortDate(entry.createdAt)}</td>
                    <td className="server-register-replies">
                      {entry.replies.length > 0 && (
                        <ClampedText
                          text={msg('{count} · {author}: {text}', {
                            count: entry.replies.length,
                            author: latestReply!.authorName,
                            text: latestReply!.text,
                          })}
                        />
                      )}
                    </td>
                    <td className="server-register-short">{entry.closedByName ?? ''}</td>
                    <td className="server-register-date">{shortDate(entry.closedAt)}</td>
                    <td className="server-register-short">{revisionChecked(entry)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {checkerDialog && workflow && (
        <CheckerEditDialog
          projectId={project.id}
          scopeId={workflow.scopeId}
          item={checkerDialog.item}
          mode={checkerDialog.mode}
          offline={!!offline}
          fetchImpl={workspace.authenticatedFetch()}
          onClose={() => setCheckerDialog(null)}
          onChanged={() => {
            setWorkflowNotice(
              checkerDialog.mode === 'delete'
                ? msg('Item deleted before release. Its author can still see what happened.')
                : msg('Wording changed before release. Its author can still see the original.'),
            );
            void load();
          }}
        />
      )}
      {releaseTargets && workflow && (
        <ReleasePreviewDialog
          projectId={project.id}
          scopeId={workflow.scopeId}
          gates={
            releaseTargets.every((t) => t.kind === 'statusEvent')
              ? workflow.gates.filter((g) => g.itemKinds.includes('status'))
              : workflow.gates
          }
          lanes={workflow.lanes}
          items={releaseTargets}
          offline={!!offline}
          fetchImpl={workspace.authenticatedFetch()}
          onClose={() => setReleaseTargets(null)}
          onReleased={() => {
            setSelectedKeys(new Set());
            void load();
          }}
        />
      )}
      {audienceExportFormat && workflow && register && (
        <AudienceExportDialog
          projectId={project.id}
          format={audienceExportFormat}
          lanes={workflow.lanes}
          statuses={register.statuses}
          revisionId={audienceExportFormat === 'annotatedPdf' ? selectedDocument?.latestRevisionId ?? null : null}
          offline={!!offline}
          fetchImpl={workspace.authenticatedFetch()}
          onClose={() => setAudienceExportFormat(null)}
          onConfirm={handleAudienceExportConfirm}
        />
      )}
    </section>
  );
}
