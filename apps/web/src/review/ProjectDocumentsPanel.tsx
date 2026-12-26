import { msg } from '@nb/i18n';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import { DocIcon } from '../components/studio/chrome';
import { exportServerRevisionAnnotatedPdf } from './annotatedPdfExport';
import { CarryPanel } from './CarryPanel';
import { isDerivedDraftId, mayDerive } from './derivedDrafts';
import { describeDerivedError, onlyAdminsIssue } from './derivedText';
import { serverFileId, type DocumentSummary, type RevisionSummary, type RevisionTarget } from './documentsApi';
import {
  importLocalPdfToProject,
  type LocalImportProgress,
  type LocalImportResult,
  type OpenLocalDocument,
} from './localImport';
import { isUnreachable, mayAddDocuments, type ServerWorkspace } from './serverWorkspace';
import { nextRevisionLabel } from './sheetMatch';
import { SheetMatchPanel } from './SheetMatchPanel';
import { mayResumeUpload, readSheetsOfFile, type SheetSuggestion } from './upload';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ProjectDocumentsPanelProps {
  workspace: ServerWorkspace;
  project: ServerProjectSummary;
  /** The tab ids of the open documents, whose revisions are marked. */
  tabbedFileIds: readonly string[];
  /** Currently open local documents that can be imported with their live markups. */
  openLocalDocuments?: readonly OpenLocalDocument[];
  onOpenRevision: (target: RevisionTarget) => Promise<void> | void;
  /** Called after a revision's sheets are confirmed here. */
  onSheetsConfirmed?: () => void;
  /** Opens a working copy of a revision, from which a new one can be issued. Offered to project and server admins. */
  onMakeDerivedRevision?: (target: RevisionTarget) => Promise<void>;
}

/** How often the list is read again while the server is still reading a PDF. */
const PROCESSING_POLL_MS = 1500;

function describeDocumentsError(err: unknown): string {
  if (err instanceof ServerClientError) {
    const derived = describeDerivedError(err);
    if (derived) return derived;
    switch (err.code) {
      case 'unauthenticated':
        return msg('Your session has expired. Please sign in again.');
      case 'document_number_conflict':
        return msg('This project already has a document with that file name.');
      case 'revision_label_conflict':
        return msg('This document already has a revision with that label.');
      case 'invalid_revision_label':
        return msg('Give the revision a label of up to 64 characters.');
      case 'invalid_total_bytes':
        return msg('The file is empty or larger than the server accepts.');
      case 'hash_mismatch':
        return msg('The file changed or was damaged on the way. Add it again.');
      case 'forbidden':
        return msg('Your role on this project does not let you add documents.');
      case 'not_found':
      case 'project_not_found':
        return msg('Project not found or you no longer have access.');
      case 'revision_processing_failed':
        return msg('The server could not read this PDF.');
      case 'revision_processing_timeout':
        return msg('The server took too long to finish reading this PDF.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

interface RevisionRowProps {
  revision: RevisionSummary;
  documentNumber: string;
  /** Its sheets are shown below it. */
  sheetsOpen: boolean;
  /** This revision has a document tab. */
  tabbed: boolean;
  opening: boolean;
  exporting: boolean;
  offline: boolean;
  onOpen: () => void;
  onExportAnnotatedPdf: () => void;
  /** Shows which sheets the revision's pages continue; only for a document's later revisions. */
  onSheets: (() => void) | null;
  /** The open comments of earlier revisions are shown below it. */
  commentsOpen: boolean;
  /** Shows where the open comments of earlier revisions stand on this one; only for a later revision. */
  onComments: (() => void) | null;
  /** Starts a derived revision from this one; only for project and server admins. */
  onDerive: (() => void) | null;
}

/** Where a derived revision came from, in a sentence. */
function derivedText({ label, by }: NonNullable<RevisionSummary['derivedFrom']>): string {
  return by
    ? msg('Made from revision {label} by {name}', { label, name: by })
    : msg('Made from revision {label}', { label });
}

function RevisionRow({
  revision,
  documentNumber,
  sheetsOpen,
  tabbed,
  opening,
  exporting,
  offline,
  onOpen,
  onExportAnnotatedPdf,
  onSheets,
  commentsOpen,
  onComments,
  onDerive,
}: RevisionRowProps) {
  const label = msg('Revision {label}', { label: revision.label });
  return (
    <li className={tabbed ? 'review-revision is-open' : 'review-revision'}>
      <span>
        {label}
        {revision.processingStatus === 'ready' && (
          <span className="connect-item-meta">
            {msg('{count, plural, one {# page} other {# pages}}', { count: revision.pageCount })}
          </span>
        )}
        {(revision.processingStatus === 'pending' || revision.processingStatus === 'processing') && (
          <span className="connect-item-meta">{msg('The server is reading the PDF…')}</span>
        )}
        {revision.processingStatus === 'failed' && (
          <span className="connect-item-meta">{msg('The server could not read this PDF.')}</span>
        )}
        {revision.processingStatus === 'ready' && revision.sheetMatch === 'proposed' && (
          <span className="connect-item-meta">{msg('Sheets not confirmed')}</span>
        )}
        {tabbed && <span className="connect-item-meta review-revision-tabbed">{msg('Open in a tab')}</span>}
        {revision.derivedFrom && (
          <span className="connect-item-meta review-revision-derived">
            {derivedText(revision.derivedFrom)}
            {revision.derivedFrom.summary && <span className="review-revision-summary">{revision.derivedFrom.summary}</span>}
          </span>
        )}
      </span>
      {revision.processingStatus === 'ready' && (
        <span className="review-revision-actions">
          {onSheets && (
            <button
              type="button"
              className="btn small"
              disabled={offline}
              aria-label={msg('Sheets… ({number}, revision {label})', { number: documentNumber, label: revision.label })}
              aria-expanded={sheetsOpen}
              onClick={onSheets}
            >
              {msg('Sheets…')}
            </button>
          )}
          {onComments && (
            <button
              type="button"
              className="btn small"
              disabled={offline}
              aria-label={msg('Open comments… ({number}, revision {label})', { number: documentNumber, label: revision.label })}
              aria-expanded={commentsOpen}
              onClick={onComments}
            >
              {msg('Open comments…')}
            </button>
          )}
          {onDerive && (
            <button
              type="button"
              className="btn small"
              disabled={offline}
              aria-label={msg('Edit as new revision… ({number}, revision {label})', { number: documentNumber, label: revision.label })}
              title={msg('Change a copy of this file and issue it as a new revision')}
              onClick={onDerive}
            >
              {msg('Edit as new revision…')}
            </button>
          )}
          <button
            type="button"
            className="btn small"
            disabled={offline || exporting}
            title={msg('Export PDF with markups')}
            onClick={onExportAnnotatedPdf}
          >
            {exporting ? msg('Exporting…') : msg('Export PDF')}
          </button>
          <button type="button" className="btn small primary" disabled={opening} onClick={onOpen}>
            {opening ? msg('Opening…') : msg('Open')}
          </button>
        </span>
      )}
    </li>
  );
}

interface ActiveImport {
  name: string;
  progress: LocalImportProgress;
}

function describeImportProgress(name: string, progress: LocalImportProgress): string {
  switch (progress.phase) {
    case 'extracting':
      return msg('Reading markups from {name}…', { name });
    case 'uploading':
      return msg('Uploading {name}…', { name });
    case 'processing':
      return msg('Waiting for the server to read {name}…', { name });
    case 'importing':
      return progress.batchesTotal
        ? msg('Importing markups ({done} of {total} batches)…', {
            done: progress.batchesDone ?? 0,
            total: progress.batchesTotal,
          })
        : msg('Importing markups…');
    case 'done':
      return msg('Import finished.');
  }
}

/** One project's documents and their revisions, with Add PDF… and Import local PDF for those who may. */
export function ProjectDocumentsPanel({
  workspace,
  project,
  tabbedFileIds,
  openLocalDocuments: openDocuments = [],
  onOpenRevision,
  onSheetsConfirmed,
  onMakeDerivedRevision,
}: ProjectDocumentsPanelProps) {
  // An unissued draft is issued from its own tab, not imported as a new document.
  const openLocalDocuments = openDocuments.filter((d) => !isDerivedDraftId(d.id));
  const { refreshes, uploads, uploaded, opening, offline, user } = useServerWorkspace(workspace);
  const upload = uploads[project.id];
  const finished = uploaded[project.id] ?? 0;
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(() => workspace.cachedDocuments(project.id));
  const [error, setError] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [importing, setImporting] = useState<ActiveImport | null>(null);
  const [importSummary, setImportSummary] = useState<{ name: string; result: LocalImportResult } | null>(null);
  const [selectedLocalId, setSelectedLocalId] = useState<string>('');
  /** The revision whose sheets are shown. */
  const [matching, setMatching] = useState<string | null>(null);
  /** The revision whose carried comments are shown. */
  const [carrying, setCarrying] = useState<string | null>(null);
  /** The document a new revision is being added to, with the label it will take. */
  const [adding, setAdding] = useState<{ documentId: string; label: string } | null>(null);
  const [readingSheets, setReadingSheets] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const revisionInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const importAbort = useRef<AbortController | null>(null);
  const sheetsAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  /** The newest read asked for: an earlier one that answers late is dropped. */
  const reading = useRef(0);
  const canAdd = mayAddDocuments(project.role);
  const busy = !!upload?.busy || !!importing || readingSheets;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      importAbort.current?.abort();
      sheetsAbort.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    const read = ++reading.current;
    try {
      const next = await workspace.listDocuments(project.id);
      if (read !== reading.current) return;
      setDocuments(next);
      setError(null);
    } catch (err) {
      if (read !== reading.current) return;
      // No longer theirs to see, so what was read before is not shown either.
      if (err instanceof ServerClientError && (err.status === 403 || err.status === 404)) setDocuments(null);
      setError(describeDocumentsError(err));
    }
  }, [workspace, project.id]);

  useEffect(() => {
    void load();
    return () => {
      reading.current += 1;
    };
  }, [load, refreshes, finished]);

  const processing = !!documents?.some((d) =>
    d.revisions.some((r) => r.processingStatus === 'pending' || r.processingStatus === 'processing'),
  );
  useEffect(() => {
    if (!processing) return;
    const timer = setTimeout(() => void load(), PROCESSING_POLL_MS);
    return () => clearTimeout(timer);
  }, [processing, documents, load]);

  const open = (target: RevisionTarget) => void workspace.openOnce(serverFileId(target), () => onOpenRevision(target));

  const derive = async (target: RevisionTarget) => {
    setError(null);
    try {
      await onMakeDerivedRevision?.(target);
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof ServerClientError && err.status === 403) setError(onlyAdminsIssue());
      else if (err instanceof ServerClientError || isUnreachable(err)) setError(describeDocumentsError(err));
      else setError(msg('Could not open the document: {value}', { value: err instanceof Error ? err.message : String(err) }));
    }
  };

  const runImport = async (file: Blob & { name: string }, preloaded?: readonly import('@nb/markup').Markup[]) => {
    importAbort.current?.abort();
    const controller = new AbortController();
    importAbort.current = controller;
    setError(null);
    setImportSummary(null);
    setImporting({ name: file.name, progress: { phase: preloaded ? 'uploading' : 'extracting' } });
    try {
      const result = await importLocalPdfToProject(project.id, file, {
        ...(preloaded ? { markups: preloaded } : {}),
        fetchImpl: workspace.authenticatedFetch(),
        signal: controller.signal,
        onProgress: (progress) => {
          if (mounted.current && !controller.signal.aborted) {
            setImporting({ name: file.name, progress });
          }
        },
      });
      if (!mounted.current || controller.signal.aborted) return;
      setImportSummary({ name: file.name, result });
      void load();
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return;
      if (err instanceof ServerClientError || isUnreachable(err)) {
        setError(describeDocumentsError(err));
      } else {
        setError(
          err instanceof Error && err.message
            ? msg('Could not import the PDF: {value}', { value: err.message })
            : msg('Could not import the PDF.'),
        );
      }
    } finally {
      if (mounted.current && importAbort.current === controller) {
        setImporting(null);
      }
    }
  };

  const importOpenLocal = async (doc: OpenLocalDocument) => {
    if (busy) return;
    setError(null);
    setImportSummary(null);
    setImporting({ name: doc.name, progress: { phase: 'extracting' } });
    try {
      const file = await doc.readPdf();
      if (!mounted.current) return;
      await runImport(file, doc.readMarkups());
    } catch (err) {
      if (!mounted.current) return;
      setImporting(null);
      setError(
        err instanceof Error && err.message
          ? msg('Could not read the open PDF: {value}', { value: err.message })
          : msg('Could not read the open PDF.'),
      );
    }
  };

  /** Sends `file` as the next revision of the document being added to, with the sheet numbers read from it. */
  const addRevision = async (file: File) => {
    if (!adding || !adding.label.trim()) return;
    const revision = { documentId: adding.documentId, revisionLabel: adding.label.trim() };
    setError(null);
    setReadingSheets(true);
    const controller = new AbortController();
    sheetsAbort.current = controller;
    let sheetSuggestions: readonly SheetSuggestion[] = [];
    try {
      sheetSuggestions = await readSheetsOfFile(file, controller.signal);
    } catch {
      // Sent with none; or cancelled, which is seen below.
    }
    // Cancelled, or the view has gone: nothing is sent.
    if (controller.signal.aborted) return;
    setReadingSheets(false);
    setAdding(null);
    void workspace.addRevision(project.id, file, { ...revision, sheetSuggestions });
  };

  const activeLocalDoc =
    openLocalDocuments.find((d) => d.id === selectedLocalId) ?? openLocalDocuments[0] ?? null;

  const exportAnnotatedPdf = async (target: RevisionTarget) => {
    const id = serverFileId(target);
    setExportingId(id);
    setError(null);
    try {
      const result = await exportServerRevisionAnnotatedPdf(target, workspace.authenticatedFetch());
      const blob = new Blob([result.bytes as BlobPart], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      if (err instanceof ServerClientError || isUnreachable(err)) {
        setError(describeDocumentsError(err));
      } else {
        setError(
          err instanceof Error && err.message
            ? msg('Could not export the PDF: {value}', { value: err.message })
            : msg('Could not export the PDF.'),
        );
      }
    } finally {
      setExportingId((cur) => (cur === id ? null : cur));
    }
  };

  return (
    <section className="server-documents" aria-label={msg('Documents in {name}', { name: project.name })}>
      {canAdd && (
        <div className="server-documents-actions">
          <button type="button" className="btn small primary" disabled={busy || !!offline} onClick={() => input.current?.click()}>
            {msg('Add PDF…')}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={busy || !!offline}
            onClick={() => importInput.current?.click()}
          >
            {msg('Import PDF with markups…')}
          </button>
          {openLocalDocuments.length === 1 && activeLocalDoc && (
            <button
              type="button"
              className="btn small"
              disabled={busy || !!offline}
              onClick={() => void importOpenLocal(activeLocalDoc)}
            >
              {msg('Import open file "{name}"', { name: activeLocalDoc.name })}
            </button>
          )}
          {openLocalDocuments.length > 1 && activeLocalDoc && (
            <span className="review-import-open-picker">
              <select
                className="review-select"
                aria-label={msg('Open local PDF to import')}
                value={activeLocalDoc.id}
                disabled={busy || !!offline}
                onChange={(e) => setSelectedLocalId(e.target.value)}
              >
                {openLocalDocuments.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn small"
                disabled={busy || !!offline}
                onClick={() => void importOpenLocal(activeLocalDoc)}
              >
                {msg('Import open file')}
              </button>
            </span>
          )}
        </div>
      )}
      {canAdd && (
        <>
          <input
            ref={input}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            data-testid="add-pdf-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void workspace.addPdf(project.id, file);
            }}
          />
          <input
            ref={importInput}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            data-testid="import-pdf-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void runImport(file);
            }}
          />
          <input
            ref={revisionInput}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            data-testid="add-revision-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void addRevision(file);
            }}
          />
        </>
      )}

      {readingSheets && (
        <div className="review-upload" role="status" aria-live="polite">
          <span>{msg('Reading sheet numbers…')}</span>
          <progress />
        </div>
      )}

      {importing && (
        <div className="review-upload" role="status" aria-live="polite">
          <span>{describeImportProgress(importing.name, importing.progress)}</span>
          {importing.progress.phase === 'uploading' && importing.progress.uploadTotalBytes ? (
            <progress max={importing.progress.uploadTotalBytes} value={importing.progress.uploadSentBytes ?? 0} />
          ) : importing.progress.phase === 'importing' && importing.progress.batchesTotal ? (
            <progress max={importing.progress.batchesTotal} value={importing.progress.batchesDone ?? 0} />
          ) : (
            <progress />
          )}
        </div>
      )}

      {importSummary && (
        <div className="review-import-summary" role="status">
          <div className="review-import-summary-header">
            <strong>{msg('Imported {name}', { name: importSummary.name })}</strong>
            <div className="connect-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={opening.includes(serverFileId(importSummary.result.target))}
                onClick={() => open(importSummary.result.target)}
              >
                {opening.includes(serverFileId(importSummary.result.target)) ? msg('Opening…') : msg('Open document')}
              </button>
              <button type="button" className="btn small" onClick={() => setImportSummary(null)}>
                {msg('Dismiss')}
              </button>
            </div>
          </div>
          <p className="connect-item-meta">
            {msg(
              '{markups, plural, one {# markup} other {# markups}}, {issues, plural, one {# issue} other {# issues}}, {replies, plural, one {# reply} other {# replies}}, {statuses, plural, one {# status change} other {# status changes}}.',
              {
                markups: importSummary.result.importedMarkups,
                issues: importSummary.result.importedIssues,
                replies: importSummary.result.importedReplies,
                statuses: importSummary.result.importedStatusEvents,
              },
            )}
          </p>
          {importSummary.result.skipped.length > 0 && (
            <p className="connect-item-meta">
              {msg('{count, plural, one {# markup was skipped (page out of range or invalid geometry).} other {# markups were skipped (page out of range or invalid geometry).}}', {
                count: importSummary.result.skipped.length,
              })}
            </p>
          )}
          {importSummary.result.failedBatches.length > 0 && (
            <div className="connect-error" role="alert">
              {msg('{count, plural, one {# batch could not be imported; the rest were saved.} other {# batches could not be imported; the rest were saved.}}', {
                count: importSummary.result.failedBatches.length,
              })}
            </div>
          )}
        </div>
      )}

      {upload?.readingSheets && (
        <div className="review-upload" role="status" aria-live="polite">
          <span>{msg('Reading sheet numbers…')}</span>
          <progress />
          <div className="connect-actions">
            <button type="button" className="btn small" onClick={() => workspace.cancelUpload(project.id)}>
              {msg('Cancel')}
            </button>
          </div>
        </div>
      )}

      {upload && !upload.readingSheets && (
        <div className="review-upload">
          <span>{msg('Uploading {name}', { name: upload.file.name })}</span>
          <progress max={upload.file.size} value={upload.sent} />
          {!!upload.error && (
            <>
              <div className="connect-error" role="alert">
                {describeDocumentsError(upload.error)}
              </div>
              <div className="connect-actions">
                {mayResumeUpload(upload.error) && (
                  <button type="button" className="btn small primary" onClick={() => void workspace.resumeUpload(project.id)}>
                    {msg('Resume upload')}
                  </button>
                )}
                <button type="button" className="btn small" onClick={() => workspace.cancelUpload(project.id)}>
                  {msg('Cancel')}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      {documents === null ? (
        !error && <p className="connect-muted">{msg('Loading…')}</p>
      ) : documents.length === 0 ? (
        <p className="connect-muted">{msg('No documents yet.')}</p>
      ) : (
        <ul className="server-document-list">
          {documents.map((document) => (
            <li key={document.id} className="server-document">
              <div className="server-document-title" title={document.title || document.number}>
                <DocIcon />
                <span className="rc-name">{document.title || document.number}</span>
              </div>
              {document.title && document.title !== document.number && (
                <span className="connect-item-meta server-document-number">{document.number}</span>
              )}
              <ul className="review-revisions">
                {document.revisions.map((revision, index) => {
                  const target = { projectId: project.id, documentId: document.id, revisionId: revision.id };
                  const fileId = serverFileId(target);
                  return (
                    <Fragment key={revision.id}>
                      <RevisionRow
                        revision={revision}
                        documentNumber={document.number}
                        sheetsOpen={matching === revision.id}
                        tabbed={tabbedFileIds.includes(fileId)}
                        opening={opening.includes(fileId)}
                        exporting={exportingId === fileId}
                        offline={!!offline}
                        onOpen={() => open(target)}
                        onDerive={onMakeDerivedRevision && mayDerive(project.role, user) ? () => void derive(target) : null}
                        onExportAnnotatedPdf={() => void exportAnnotatedPdf(target)}
                        onSheets={
                          revision.sheetMatch
                            ? () => setMatching((cur) => (cur === revision.id ? null : revision.id))
                            : null
                        }
                        commentsOpen={carrying === revision.id}
                        onComments={index > 0 ? () => setCarrying((cur) => (cur === revision.id ? null : revision.id)) : null}
                      />
                      {matching === revision.id && (
                        <li className="review-sheet-match-item">
                          <SheetMatchPanel
                            target={target}
                            getFetch={() => workspace.authenticatedFetch()}
                            onConfirmed={() => {
                              void load();
                              onSheetsConfirmed?.();
                            }}
                            onClose={() => setMatching(null)}
                          />
                        </li>
                      )}
                      {carrying === revision.id && (
                        <li className="review-sheet-match-item">
                          <CarryPanel
                            // Read afresh once the revision's sheets are confirmed: they say which page each comment goes to.
                            key={revision.sheetMatch ?? ''}
                            target={target}
                            revisionLabel={revision.label}
                            getFetch={() => workspace.authenticatedFetch()}
                            onShow={open}
                            onClose={() => setCarrying(null)}
                          />
                        </li>
                      )}
                    </Fragment>
                  );
                })}
              </ul>
              {canAdd && adding?.documentId !== document.id && (
                <div className="review-add-revision">
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy || !!offline}
                    aria-label={msg('Add revision… ({number})', { number: document.number })}
                    onClick={() =>
                      setAdding({ documentId: document.id, label: nextRevisionLabel(document.revisions.map((r) => r.label)) })
                    }
                  >
                    {msg('Add revision…')}
                  </button>
                </div>
              )}
              {canAdd && adding?.documentId === document.id && (
                <div className="review-add-revision">
                  <label>
                    {msg('Revision label')}
                    <input
                      className="review-select"
                      value={adding.label}
                      maxLength={64}
                      disabled={busy}
                      onChange={(e) => setAdding({ documentId: document.id, label: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={busy || !!offline || !adding.label.trim()}
                    onClick={() => revisionInput.current?.click()}
                  >
                    {msg('Choose PDF…')}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy && !readingSheets}
                    onClick={() => {
                      sheetsAbort.current?.abort();
                      setReadingSheets(false);
                      setAdding(null);
                    }}
                  >
                    {msg('Cancel')}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
