import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import { DocIcon } from '../components/studio/chrome';
import { exportServerRevisionBluebeamPdf } from './bluebeamExport';
import { serverFileId, type DocumentSummary, type RevisionSummary, type RevisionTarget } from './documentsApi';
import {
  importLocalPdfToProject,
  type LocalImportProgress,
  type LocalImportResult,
  type OpenLocalDocument,
} from './localImport';
import { isUnreachable, mayAddDocuments, type ServerWorkspace } from './serverWorkspace';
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
}

/** How often the list is read again while the server is still reading a PDF. */
const PROCESSING_POLL_MS = 1500;

function describeDocumentsError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'unauthenticated':
        return msg('Your session has expired. Please sign in again.');
      case 'document_number_conflict':
        return msg('This project already has a document with that file name.');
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
  /** This revision has a document tab. */
  tabbed: boolean;
  opening: boolean;
  exporting: boolean;
  offline: boolean;
  onOpen: () => void;
  onExportBluebeam: () => void;
}

function RevisionRow({ revision, tabbed, opening, exporting, offline, onOpen, onExportBluebeam }: RevisionRowProps) {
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
        {tabbed && <span className="connect-item-meta review-revision-tabbed">{msg('Open in a tab')}</span>}
      </span>
      {revision.processingStatus === 'ready' && (
        <span className="review-revision-actions">
          <button
            type="button"
            className="btn small"
            disabled={offline || exporting}
            title={msg('Export Bluebeam-compatible PDF with markups')}
            onClick={onExportBluebeam}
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
  openLocalDocuments = [],
  onOpenRevision,
}: ProjectDocumentsPanelProps) {
  const { refreshes, uploads, uploaded, opening, offline } = useServerWorkspace(workspace);
  const upload = uploads[project.id];
  const finished = uploaded[project.id] ?? 0;
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(() => workspace.cachedDocuments(project.id));
  const [error, setError] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [importing, setImporting] = useState<ActiveImport | null>(null);
  const [importSummary, setImportSummary] = useState<{ name: string; result: LocalImportResult } | null>(null);
  const [selectedLocalId, setSelectedLocalId] = useState<string>('');
  const input = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const importAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  /** The newest read asked for: an earlier one that answers late is dropped. */
  const reading = useRef(0);
  const canAdd = mayAddDocuments(project.role);
  const busy = !!upload?.busy || !!importing;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      importAbort.current?.abort();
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

  const activeLocalDoc =
    openLocalDocuments.find((d) => d.id === selectedLocalId) ?? openLocalDocuments[0] ?? null;

  const exportBluebeam = async (target: RevisionTarget) => {
    const id = serverFileId(target);
    setExportingId(id);
    setError(null);
    try {
      const result = await exportServerRevisionBluebeamPdf(target, workspace.authenticatedFetch());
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
            ? msg('Could not export the Bluebeam PDF: {value}', { value: err.message })
            : msg('Could not export the Bluebeam PDF.'),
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
        </>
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

      {upload && (
        <div className="review-upload">
          <span>{msg('Uploading {name}', { name: upload.file.name })}</span>
          <progress max={upload.file.size} value={upload.sent} />
          {!!upload.error && (
            <>
              <div className="connect-error" role="alert">
                {describeDocumentsError(upload.error)}
              </div>
              <div className="connect-actions">
                <button type="button" className="btn small primary" onClick={() => void workspace.resumeUpload(project.id)}>
                  {msg('Resume upload')}
                </button>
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
                {document.revisions.map((revision) => {
                  const target = { projectId: project.id, documentId: document.id, revisionId: revision.id };
                  const fileId = serverFileId(target);
                  return (
                    <RevisionRow
                      key={revision.id}
                      revision={revision}
                      tabbed={tabbedFileIds.includes(fileId)}
                      opening={opening.includes(fileId)}
                      exporting={exportingId === fileId}
                      offline={!!offline}
                      onOpen={() => open(target)}
                      onExportBluebeam={() => void exportBluebeam(target)}
                    />
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
