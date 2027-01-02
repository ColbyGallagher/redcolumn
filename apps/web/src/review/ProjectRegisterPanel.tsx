import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import type { RegisterTemplate } from '../sheetsync/register';
import { exportServerRevisionAnnotatedPdf } from './annotatedPdfExport';
import { AudienceExportDialog } from './AudienceExportDialog';
import { shouldPromptForAudience, type AudienceExportFormat } from './audienceExport';
import { LEAVE_WAIT_MS } from './leaveRegister';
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
import { COMMENT_LIFECYCLE_HELP_ANCHOR, COMMENT_LIFECYCLE_HELP_HASH, showsRegisterWorkflow } from './processSettings';
import { getProjectRegister, type ProjectRegisterData, type ProjectRegisterEntry } from './registerApi';
import { RegisterBulkBar, RegisterEditableRow } from './RegisterCells';
import { filterRegisterEntriesWithPinned } from './registerEdit';
import type { ReviewDocument } from './ReviewDocument';
import { useRegisterEditing } from './useRegisterEditing';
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
import { showsSides, sidesOffered } from './sides';
import { isUnreachable, type ServerWorkspace } from './serverWorkspace';
import type { Outcome } from '../connect/attempt';
import { Retry, useUnreachedTry } from '../connect/Retry';
import { outcomeOf } from './tryServer';
import { useKeptState } from './useKeptPlace';
import { useServerName } from './useUnreachableText';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ProjectRegisterPanelProps {
  workspace: ServerWorkspace;
  project: ServerProjectSummary;
  /** User-saved register templates, offered alongside the built-in project register template. */
  registerTemplates?: readonly RegisterTemplate[];
  /** Opens a server document revision at a specific page and markup in the viewer. */
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  /** Returns the open `ReviewDocument` for `documentId` if that document is already open in a tab. */
  getOpenReviewDocument?: (documentId: string) => ReviewDocument | null;
  /** Opens the in-project Help tab at the named heading anchor. */
  onOpenHelp?: (anchor: string) => void;
  /** Changes when what the reader may do may have changed. */
  rightsKey?: number;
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
const VIRTUALIZE_THRESHOLD = 100;
const ESTIMATED_ROW_HEIGHT = 46;
const VIRTUAL_OVERSCAN = 15;

/** Live comment and issue register across all documents of a server project, with inline editing and Excel, PDF, and annotated PDF exports. */
export function ProjectRegisterPanel({
  workspace,
  project,
  registerTemplates = [],
  onOpenRevision,
  getOpenReviewDocument,
  onOpenHelp,
  rightsKey = 0,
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
  const [filter, setFilter] = useKeptState<RegisterFilter>(`registerFilter:${workspace.storageKey}:${workspace.userId}:${project.id}`, EMPTY_REGISTER_FILTER);
  const [templateId, setTemplateId] = useState<string>(DEFAULT_TEMPLATE_OPTION);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [returnTarget, setReturnTarget] = useState<WorkflowItemRef[] | null>(null);
  const [returnNote, setReturnNote] = useState('');
  const [releaseTargets, setReleaseTargets] = useState<WorkflowItemRef[] | null>(null);
  const [checkerDialog, setCheckerDialog] = useState<{ item: WorkflowItemSummary; mode: CheckerDialogMode } | null>(null);
  const [audienceExportFormat, setAudienceExportFormat] = useState<AudienceExportFormat | null>(null);
  const reading = useRef(0);
  const prevOrderRef = useRef<string[]>([]);
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const [scrollWindow, setScrollWindow] = useState({ top: 0, height: 700 });
  const serverName = useServerName(workspace);
  const unreached = useUnreachedTry(`register:${project.id}`);

  const load = useCallback(async (): Promise<Outcome> => {
    const read = ++reading.current;
    setLoading(true);
    try {
      const [next, nextWorkflow] = await Promise.all([
        workspace.getProjectRegister(project.id),
        getWorkflowItems(project.id, undefined, workspace.authenticatedFetch()).catch(() => null),
      ]);
      if (read !== reading.current) return 'connected';
      setRegister(next);
      setWorkflow(nextWorkflow);
      setError(null);
      return workspace.getSnapshot().offline ? 'unreached' : 'connected';
    } catch (err) {
      if (read !== reading.current) return outcomeOf(err);
      if (err instanceof ServerClientError && (err.status === 403 || err.status === 404)) {
        setRegister(null);
        setWorkflow(null);
      }
      setError(describeRegisterError(err));
      return outcomeOf(err);
    } finally {
      if (read === reading.current) setLoading(false);
    }
  }, [workspace, project.id]);

  useEffect(() => {
    void load();
    return () => {
      reading.current += 1;
    };
  }, [load, refreshes, finishedUploads, rightsKey]);

  const editing = useRegisterEditing({
    workspace,
    projectId: project.id,
    register,
    setRegister,
    offline: !!offline,
    getOpenReviewDocument,
    onRefresh: load,
  });

  const disciplines = useMemo(() => (register ? registerDisciplines(register) : []), [register]);

  const filtered = useMemo(() => {
    if (!register) return [];
    const next = filterRegisterEntriesWithPinned(
      register.entries,
      filter,
      register.statuses,
      editing.pinnedMarkupIds,
      prevOrderRef.current,
    );
    prevOrderRef.current = next.map((e) => e.markupId);
    return next;
  }, [register, filter, editing.pinnedMarkupIds]);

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
  const showWorkflow = showsRegisterWorkflow(workflow);
  const removedItems = useMemo(() => (showWorkflow ? removedByChecker(workflow?.items ?? []) : []), [workflow, showWorkflow]);
  const offlineNotice = offlineGuardMessage(!!offline);
  const showSelectColumn = showWorkflow || editing.canBulkEdit;
  const helpHref = `${import.meta.env.BASE_URL}${COMMENT_LIFECYCLE_HELP_HASH}`;
  const allFilteredSelected =
    filtered.length > 0 &&
    filtered.every((entry) =>
      editing.canBulkEdit ? editing.selectedMarkupIds.has(entry.markupId) : selectedKeys.has(entryWorkflowKey(entry)),
    );

  const toggleSelectEntry = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** One row's box chooses it for both bars, so clearing from either one clears both. */
  const clearSelection = () => {
    editing.clearMarkupSelection();
    setSelectedKeys(new Set());
  };

  const toggleSelectRow = (entry: ProjectRegisterEntry) => {
    editing.toggleSelectMarkup(entry.markupId);
    if (showWorkflow) toggleSelectEntry(entryWorkflowKey(entry));
  };

  const toggleSelectAllFiltered = () => {
    editing.toggleSelectAllMarkups(filtered, allFilteredSelected);
    if (!showWorkflow) return;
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

  /** The register as the server has it now; without that, the one on screen, unless it is for another side. */
  const registerToExport = async (audienceLaneId: string | null, unanswered: boolean): Promise<ProjectRegisterData> => {
    if (audienceLaneId) return getProjectRegister(project.id, workspace.authenticatedFetch(), { audienceLaneId });
    const shown = register!;
    if (offline) return shown;
    const fresh = getProjectRegister(project.id, workspace.authenticatedFetch()).catch(() => shown);
    // After saves that did not go through, a server that says nothing is not waited for either.
    return unanswered ? Promise.race([fresh, new Promise<ProjectRegisterData>((resolve) => setTimeout(() => resolve(shown), LEAVE_WAIT_MS))]) : fresh;
  };

  const runExportXlsx = async (audienceLaneId: string | null) => {
    if (!register) return;
    setExportError(null);
    setExporting('xlsx');
    try {
      const saves = await editing.flushPendingEdits();
      if (saves === 'stay') return;
      const targetRegister = await registerToExport(audienceLaneId, saves === 'without');
      const targetEntries = filterRegisterEntries(targetRegister.entries, filter, targetRegister.statuses);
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
      const saves = await editing.flushPendingEdits();
      if (saves === 'stay') return;
      const targetRegister = await registerToExport(audienceLaneId, saves === 'without');
      const targetEntries = filterRegisterEntries(targetRegister.entries, filter, targetRegister.statuses);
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
    let stopped = false;
    const done = workspace.beginWork('export', () => (stopped = true));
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
      if (!stopped) downloadBytes(result.filename, result.bytes, 'application/pdf');
    } catch (err) {
      setExportError(describeAnnotatedPdfExportError(err));
    } finally {
      done();
      setExporting(null);
    }
  };

  const multiSideProject = shouldPromptForAudience(workflow?.lanes);
  // Releasing is between sides, so it is not mentioned where there are none to show.
  const sides = showsSides(sidesOffered(), workflow?.lanes.length);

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
          {onOpenHelp ? (
            <button type="button" className="link process-help-link" onClick={() => onOpenHelp(COMMENT_LIFECYCLE_HELP_ANCHOR)}>
              {msg('How this works')}
            </button>
          ) : (
            <a className="link process-help-link" href={helpHref} target="_blank" rel="noopener">
              {msg('How this works')}
            </a>
          )}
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
          <Retry
            attemptKey={`register:${project.id}`}
            server={serverName}
            label={msg('Refresh')}
            busyLabel={msg('Refreshing…')}
            done={msg('Refreshed from {server}.', { server: serverName })}
            className="btn small"
            disabled={!!offline}
            work={load}
          />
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

      {showWorkflow && workflow && (
        <div className="release-workflow-bar" role="region" aria-label={sides ? msg('Checking and release actions') : msg('Checking actions')}>
          <span className="connect-muted">
            {selectedWorkflowItems.length > 0
              ? msg('{count, plural, one {# selected} other {# selected}}', { count: selectedWorkflowItems.length })
              : sides
                ? msg('Select items to submit, check, or release.')
                : msg('Select items to submit or check.')}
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
            {sides && (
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
            )}
            {selectedKeys.size > 0 && (
              <button type="button" className="btn small" onClick={clearSelection}>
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
              placeholder={sides ? msg('Explain what needs to be revised before release…') : msg('Explain what needs to be revised…')}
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

      {error && !unreached && (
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
        <section className="checker-removed" aria-label={sides ? msg('Removed before release') : msg('Removed by checkers')}>
          <h4>{sides ? msg('Removed before release') : msg('Removed by checkers')}</h4>
          <ul className="checker-removed-list">
            {removedItems.map((item) => (
              <li key={`${item.kind}:${item.id}`} className="checker-removed-item">
                <span className="checker-removed-title">{item.title || item.id}</span>
                <span className="connect-pill checker-badge">{checkerBadgeLabel(item, sides)}</span>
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

      {register && (editing.canBulkEdit || editing.bulkSummary) && (
        <RegisterBulkBar
          selectedCount={editing.selectedMarkupIds.size}
          statuses={register.statuses}
          offline={!!offline}
          busy={editing.bulkBusy}
          summary={editing.bulkSummary}
          onSetStatus={(statusId) => void editing.runBulkEdit({ kind: 'status', statusId })}
          onSetTick={(checked) => void editing.runBulkEdit({ kind: 'tick', checked })}
          onClearSelection={clearSelection}
          onDismissSummary={editing.dismissBulkSummary}
        />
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
        <div
          ref={tableWrapRef}
          className="server-register-table-wrap"
          role="region"
          aria-label={msg('Register table')}
          onScroll={(e) => {
            if (filtered.length <= VIRTUALIZE_THRESHOLD) return;
            const el = e.currentTarget;
            setScrollWindow({ top: el.scrollTop, height: el.clientHeight || 700 });
          }}
        >
          <table className="server-register-table">
            <thead>
              <tr>
                {showSelectColumn && (
                  <th scope="col" className="release-select-col">
                    <input
                      type="checkbox"
                      aria-label={msg('Select all visible items')}
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                    />
                  </th>
                )}
                <th scope="col" className="server-register-num">
                  {msg('#')}
                </th>
                <th scope="col" className="server-register-status-cell">
                  {msg('Status')}
                </th>
                {showWorkflow && <th scope="col">{msg('Checking')}</th>}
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
              {(() => {
                const virtualize = filtered.length > VIRTUALIZE_THRESHOLD;
                const startIndex = virtualize
                  ? Math.max(0, Math.floor(scrollWindow.top / ESTIMATED_ROW_HEIGHT) - VIRTUAL_OVERSCAN)
                  : 0;
                const endIndex = virtualize
                  ? Math.min(
                      filtered.length,
                      Math.ceil((scrollWindow.top + scrollWindow.height) / ESTIMATED_ROW_HEIGHT) + VIRTUAL_OVERSCAN,
                    )
                  : filtered.length;
                const flow = showWorkflow ? workflow : null;
                const colCount = 15 + (showSelectColumn ? 1 : 0) + (showWorkflow ? 1 : 0);
                const topSpacer = virtualize ? startIndex * ESTIMATED_ROW_HEIGHT : 0;
                const bottomSpacer = virtualize ? Math.max(0, (filtered.length - endIndex) * ESTIMATED_ROW_HEIGHT) : 0;
                const slice = virtualize ? filtered.slice(startIndex, endIndex) : filtered;
                // Keep any pinned (actively edited / conflicted) rows mounted even if scrolled out of view.
                const rendered = virtualize
                  ? [
                      ...filtered.slice(0, startIndex).filter((e) => editing.pinnedMarkupIds.has(e.markupId)),
                      ...slice,
                      ...filtered.slice(endIndex).filter((e) => editing.pinnedMarkupIds.has(e.markupId)),
                    ]
                  : slice;

                return (
                  <>
                    {topSpacer > 0 && (
                      <tr aria-hidden="true" role="presentation">
                        <td colSpan={colCount} style={{ height: topSpacer, padding: 0, border: 0 }} />
                      </tr>
                    )}
                    {rendered.map((entry) => {
                      const closed = isClosedStatus(entry.statusId, register.statuses);
                      const wfItem = workflowForEntry(entry);
                      const itemLabel = entry.issueId !== null ? registerIssueLabel(entry) : entry.markupId;
                      const sharedIndicator = sharedStatusIndicator(entry, register.statuses);
                      const showShareStatus = flow ? hasShareablePendingStatus(entry, flow.gates) : false;
                      const canShareStatus = flow ? canSharePendingStatus(entry, flow.gates, !!offline) : false;
                      const statusExtra =
                        sharedIndicator || (showShareStatus && entry.pendingStatusEventId) ? (
                          <>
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
                                onClick={() => setReleaseTargets([{ kind: 'statusEvent', id: entry.pendingStatusEventId! }])}
                              >
                                {msg('Share status…')}
                              </button>
                            )}
                          </>
                        ) : undefined;
                      const checkingCell = flow ? (
                        <td className="release-checking-cell">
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
                                {wfItem.actions.canRelease && flow.gates.length > 0 && (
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
                                    {checkerBadgeLabel(wfItem, sides)}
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
                      ) : undefined;

                      return (
                        <RegisterEditableRow
                          key={entry.markupId}
                          entry={entry}
                          itemLabel={itemLabel}
                          docName={formatDocumentName(entry)}
                          revRaised={revisionRaisedOn(entry)}
                          revChecked={revisionChecked(entry)}
                          closed={closed}
                          showSelect={showSelectColumn}
                          selected={
                            editing.canBulkEdit
                              ? editing.selectedMarkupIds.has(entry.markupId)
                              : selectedKeys.has(entryWorkflowKey(entry))
                          }
                          onToggleSelect={() => toggleSelectRow(entry)}
                          onOpen={() => openEntry(entry)}
                          statuses={register.statuses}
                          offline={!!offline}
                          olderServer={editing.olderServer}
                          rules={register.rules}
                          statusExtra={statusExtra}
                          checkingCell={checkingCell}
                          cellStates={editing.cellStates}
                          onEditStart={(id) => editing.markEditing(id, true)}
                          onEditEnd={(id) => editing.markEditing(id, false)}
                          onRegisterActiveEditor={editing.registerActiveEditor}
                          onCommit={editing.commitCellEdit}
                          onDismissState={editing.clearCellState}
                        />
                      );
                    })}
                    {bottomSpacer > 0 && (
                      <tr aria-hidden="true" role="presentation">
                        <td colSpan={colCount} style={{ height: bottomSpacer, padding: 0, border: 0 }} />
                      </tr>
                    )}
                  </>
                );
              })()}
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
          sides={sides}
          offline={!!offline}
          fetchImpl={workspace.authenticatedFetch()}
          onClose={() => setCheckerDialog(null)}
          onChanged={() => {
            const deleted = checkerDialog.mode === 'delete';
            setWorkflowNotice(
              sides
                ? deleted ? msg('Item deleted before release. Its author can still see what happened.') : msg('Wording changed before release. Its author can still see the original.')
                : deleted ? msg('Item deleted. Its author can still see what happened.') : msg('Wording changed. Its author can still see the original.'),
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
