import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import { DocIcon } from '../components/studio/chrome';
import { exportServerRevisionBluebeamPdf } from './bluebeamExport';
import { serverFileId, type DocumentSummary, type RevisionSummary, type RevisionTarget } from './documentsApi';
import { isUnreachable, mayAddDocuments, type ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ProjectDocumentsPanelProps {
  workspace: ServerWorkspace;
  project: ServerProjectSummary;
  /** The tab ids of the open documents, whose revisions are marked. */
  tabbedFileIds: readonly string[];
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

/** One project's documents and their revisions, with Add PDF… for those who may. */
export function ProjectDocumentsPanel({ workspace, project, tabbedFileIds, onOpenRevision }: ProjectDocumentsPanelProps) {
  const { refreshes, uploads, uploaded, opening, offline } = useServerWorkspace(workspace);
  const upload = uploads[project.id];
  const finished = uploaded[project.id] ?? 0;
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(() => workspace.cachedDocuments(project.id));
  const [error, setError] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  /** The newest read asked for: an earlier one that answers late is dropped. */
  const reading = useRef(0);
  const canAdd = mayAddDocuments(project.role);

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
          <button type="button" className="btn small primary" disabled={upload?.busy || !!offline} onClick={() => input.current?.click()}>
            {msg('Add PDF…')}
          </button>
        </div>
      )}
      {canAdd && (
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
