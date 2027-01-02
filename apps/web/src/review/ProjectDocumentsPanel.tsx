import { msg } from '@nb/i18n';
import { attempts } from '../connect/attempt';
import type { Outcome } from '../connect/attempt';
import { Retry, useUnreachedTry } from '../connect/Retry';
import { outcomeOf } from './tryServer';
import { useServerName } from './useUnreachableText';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type MutableRefObject } from 'react';
import { ServerClientError, type ServerProjectSummary } from '../connect/client';
import { askConfirm } from '../components/AskText';
import { exportServerRevisionAnnotatedPdf } from './annotatedPdfExport';
import { askFolder, exportMany, freeName, saveToFolder, type ExportResult, type PickFolder } from './documentExport';
import { createJob, keptFor, useJob, workKey } from './documentJobs';
import { allState, NOTHING, press, pressAll, prune } from './documentSelection';
import { DocumentExportList, DocumentSelectionBar } from './DocumentSelectionBar';
import { isDerivedDraftId, mayDerive } from './derivedDrafts';
import { describeDerivedError, onlyAdminsIssue } from './derivedText';
import { serverFileId, type DocumentSummary, type NamedRevision, type FetchLike, type RevisionTarget } from './documentsApi';
import { DocumentsTable, type RowActions } from './DocumentsTable';
import { latestRevision, nextSort, rememberedSort, rememberSort, sideBySide, sortDocuments } from './documentSort';
import {
  importLocalPdfToProject,
  type LocalImportProgress,
  type LocalImportResult,
  type OpenLocalDocument,
} from './localImport';
import { isUnreachable, mayAddDocuments, type ServerWorkspace } from './serverWorkspace';
import { nextRevisionLabel } from './sheetMatch';
import { AddDocumentsDialog, UploadList } from './AddDocuments';
import { planAdd, matchingDocument, type AddItem, type Skipped } from './multiAdd';
import { mayResumeUpload, readSheetsOfFile, uploadPdf, type SheetSuggestion } from './upload';
import { createUploadQueue } from './uploadQueue';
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
  /** Opens two revisions in the split view, the first on the left. */
  onOpenSideBySide?: (left: NamedRevision, right: NamedRevision) => Promise<void>;
  /** Called after a revision's sheets are confirmed here. */
  onSheetsConfirmed?: () => void;
  /** Opens a working copy of a revision, from which a new one can be issued. Offered to project and server admins. */
  onMakeDerivedRevision?: (target: RevisionTarget) => Promise<void>;
  /**
   * Further actions for the ticked documents, shown beside Open and Export. `documents` are in the
   * order listed; `clear` unticks them all.
   */
  selectionActions?: (documents: readonly DocumentSummary[], clear: () => void) => ReactNode;
  /** Takes the list's reading, for Refresh: it says whether the server answered. */
  reloadRef?: MutableRefObject<(() => Promise<Outcome>) | null>;
  /** Told after each read of the list whether the server answered it. */
  onRead?: (answered: boolean) => void;
}

/** Whether a failed file may be tried again as it is: not one whose number or label is what was refused. */
const mayRetryUpload = (err: unknown): boolean =>
  mayResumeUpload(err) && !(err instanceof ServerClientError && err.code === 'document_number_conflict');

/** Above this many, opening each in a tab is asked about first. */
const OPEN_WITHOUT_ASKING = 10;

/** An export of several PDFs, which carries on while the panel is away. */
interface ExportJob {
  results: ExportResult[] | null;
  abort: AbortController | null;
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

function describeExportError(err: unknown): string {
  if (err instanceof ServerClientError || isUnreachable(err)) return describeDocumentsError(err);
  return err instanceof Error && err.message
    ? msg('Could not export the PDF: {value}', { value: err.message })
    : msg('Could not export the PDF.');
}

function download(filename: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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

/** One project's documents and their revisions, with Add PDFs… and Import local PDF for those who may. */
export function ProjectDocumentsPanel({
  workspace,
  project,
  tabbedFileIds,
  openLocalDocuments: openDocuments = [],
  onOpenRevision,
  onOpenSideBySide,
  onSheetsConfirmed,
  onMakeDerivedRevision,
  selectionActions,
  reloadRef,
  onRead,
}: ProjectDocumentsPanelProps) {
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  // A list that is no longer on the page has nothing left unread.
  useEffect(() => () => onReadRef.current?.(true), []);
  // An unissued draft is issued from its own tab, not imported as a new document.
  const openLocalDocuments = openDocuments.filter((d) => !isDerivedDraftId(d.id));
  const { refreshes, uploads, uploaded, opening, offline } = useServerWorkspace(workspace);
  const upload = uploads[project.id];
  const finished = uploaded[project.id] ?? 0;
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(() => workspace.cachedDocuments(project.id));
  const [error, setError] = useState<string | null>(null);
  /** Why the list itself could not be read. */
  const [listError, setListError] = useState<string | null>(null);
  const server = useServerName(workspace);
  const retryKey = `documents:${workspace.storageKey}:${project.id}`;
  const unreached = useUnreachedTry(retryKey);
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
  const [sort, setSort] = useState(rememberedSort);
  /** The documents whose earlier revisions are shown. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set<string>());
  const input = useRef<HTMLInputElement>(null);
  const revisionInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const importAbort = useRef<AbortController | null>(null);
  const sheetsAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  /** The newest read asked for: an earlier one that answers late is dropped. */
  const reading = useRef(0);
  const canAdd = mayAddDocuments(project.role);
  /** The files chosen and not yet sent: the list being checked. */
  const [chosen, setChosen] = useState<{ items: AddItem[]; skipped: Skipped[] } | null>(null);
  const [dropping, setDropping] = useState(false);
  const userId = workspace.userId;
  const queue = keptFor(workspace, workKey(workspace, 'upload', project.id), () => {
    const made = createUploadQueue(
      async (item, { attempt, signal, onProgress, context }) => {
        // Nothing more goes out once cancelled, or on another server or sign-in than it was added in.
        const fetchImpl: FetchLike = async (input, init) => {
          signal.throwIfAborted();
          return (context as FetchLike)(input, init);
        };
        await uploadPdf(project.id, item.file, {
          attempt,
          signal,
          fetchImpl,
          onProgress,
          readSheetSuggestions: readSheetsOfFile,
          ...(item.documentId
            ? { revision: { documentId: item.documentId, revisionLabel: item.label.trim() } }
            : { document: { number: item.number.trim(), title: item.title.trim(), label: item.label.trim() } }),
        });
        workspace.noteUploaded(project.id);
      },
      () => workspace.authenticatedFetch(),
    );
    workspace.addWork({
      kind: 'upload',
      busy: () => made.state.get().some((e) => e.status === 'waiting' || e.status === 'uploading'),
      stop: () => made.cancel(),
      subscribe: made.state.subscribe,
    });
    return made;
  });
  const queued = useJob(queue.state);
  const [selection, setSelection] = useState(NOTHING);
  const exportJob = keptFor(workspace, workKey(workspace, 'export', project.id), () => {
    const job = createJob<ExportJob>({ results: null, abort: null });
    workspace.addWork({
      kind: 'export',
      busy: () => !!job.get().results?.some((r) => r.state === 'waiting' || r.state === 'exporting'),
      stop: () => job.get().abort?.abort(),
      subscribe: job.subscribe,
    });
    return job;
  });
  const exports = useJob(exportJob);
  const exportRunning = !!exports.results?.some((r) => r.state === 'waiting' || r.state === 'exporting');
  const busy = !!upload?.busy || !!importing || readingSheets;
  /** A folder has been asked for and the picker has not answered. */
  const [choosingFolder, setChoosingFolder] = useState(false);
  // Importing, and reading the sheets of a file about to be added, are files being added too.
  const addingOne = !!importing || readingSheets;
  useEffect(() => (addingOne ? workspace.beginWork('upload') : undefined), [workspace, addingOne]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      importAbort.current?.abort();
      sheetsAbort.current?.abort();
    };
  }, []);

  const load = useCallback(async (): Promise<Outcome> => {
    const read = ++reading.current;
    try {
      const next = await workspace.listDocuments(project.id);
      // A copy kept on this device is not an answer from the server.
      const answered: Outcome = workspace.getSnapshot().offline ? 'unreached' : 'connected';
      // Overtaken by a newer read, but the server did answer.
      if (read !== reading.current) return answered;
      setDocuments(next);
      setError(null);
      setListError(null);
      // An old failure of Try again is no longer so.
      if (attempts.get(retryKey)?.phase === 'failed') attempts.forget(retryKey);
      onReadRef.current?.(answered === 'connected');
      return answered;
    } catch (err) {
      if (read !== reading.current) return outcomeOf(err);
      // No longer theirs to see, so what was read before is not shown either.
      if (err instanceof ServerClientError && (err.status === 403 || err.status === 404)) setDocuments(null);
      setListError(describeDocumentsError(err));
      onReadRef.current?.(false);
      return outcomeOf(err);
    }
  }, [workspace, project.id, retryKey]);

  useEffect(() => {
    if (!reloadRef) return;
    reloadRef.current = load;
    return () => {
      reloadRef.current = null;
    };
  }, [reloadRef, load]);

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

  /** Takes files from the picker or a drop. One picked file that is nothing already here is sent at once. */
  const addFiles = (files: File[], dropped: boolean) => {
    if (!files.length) return;
    const only = files.length === 1 ? files[0]! : null;
    const { items, skipped } = planAdd(files, documents ?? [], chosen?.items);
    if (!dropped && !chosen && only && items.length === 1 && !matchingDocument(only.name, documents ?? [])) {
      void workspace.addPdf(project.id, only);
      return;
    }
    setChosen({ items, skipped: [...(chosen?.skipped ?? []), ...skipped] });
  };

  // Files dragged from outside are for the project here, and are kept from the app's own drop, which opens them.
  const takesDrop = (e: DragEvent) => canAdd && !offline && documents !== null && e.dataTransfer.types.includes('Files');
  const dragOver = (e: DragEvent) => {
    if (!takesDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };

  const activeLocalDoc =
    openLocalDocuments.find((d) => d.id === selectedLocalId) ?? openLocalDocuments[0] ?? null;

  const exportAnnotatedPdf = async (target: RevisionTarget) => {
    const id = serverFileId(target);
    setExportingId(id);
    setError(null);
    let stopped = false;
    const done = workspace.beginWork('export', () => (stopped = true));
    try {
      const result = await exportServerRevisionAnnotatedPdf(target, workspace.authenticatedFetch());
      if (!stopped) download(result.filename, result.bytes);
    } catch (err) {
      setError(describeExportError(err));
    } finally {
      done();
      setExportingId((cur) => (cur === id ? null : cur));
    }
  };

  const sorted = useMemo(() => sortDocuments(documents ?? [], sort), [documents, sort]);
  const order = useMemo(() => sorted.map((d) => d.id), [sorted]);
  // A document that has gone from the list is no longer ticked.
  useEffect(() => setSelection((cur) => prune(cur, order)), [order]);
  const selected = useMemo(() => sorted.filter((d) => selection.ids.has(d.id)), [sorted, selection]);

  const latestTarget = (document: DocumentSummary) => {
    const latest = latestRevision(document);
    return latest?.processingStatus === 'ready' ? { projectId: project.id, documentId: document.id, revisionId: latest.id } : null;
  };

  const openSelected = async () => {
    const chosen = selected;
    if (chosen.length > OPEN_WITHOUT_ASKING) {
      const yes = await askConfirm(
        msg('Open documents'),
        msg('Open {count} documents, each in its own tab?', { count: chosen.length }),
        msg('Open all'),
      );
      if (!yes) return;
    }
    setError(null);
    const targets = chosen.map(latestTarget).filter((t) => t !== null);
    const unread = chosen.length - targets.length;
    if (unread) {
      setError(
        msg('{count, plural, one {# document was not opened: the server has not read its latest revision.} other {# documents were not opened: the server has not read their latest revisions.}}', {
          count: unread,
        }),
      );
    }
    // One at a time, in the order listed. Carried on though the first one opened takes the panel off screen.
    for (const target of targets) {
      await workspace.openOnce(serverFileId(target), () => onOpenRevision(target));
    }
  };

  const [pairing, setPairing] = useState(false);
  const pair = sideBySide(selected);
  const openPair = async () => {
    if (!pair || !onOpenSideBySide) return;
    const [left, right] = pair.map(({ document, revision }) => ({
      target: { projectId: project.id, documentId: document.id, revisionId: revision.id },
      name: document.number,
    }));
    setError(null);
    setPairing(true);
    try {
      await onOpenSideBySide(left!, right!);
    } finally {
      // The panel has gone from the screen by now, unless neither document opened.
      setPairing(false);
    }
  };

  const exportSelected = async () => {
    const chosen = selected;
    if (!chosen.length || exportRunning) return;
    // Bound before anything is waited for: what was ticked is this server's.
    const fetchImpl = workspace.authenticatedFetch();
    // The folder is asked for first, while the press that asked is still recent enough for the browser.
    setError(null);
    setChoosingFolder(true);
    const choice = await askFolder((window as unknown as { showDirectoryPicker?: PickFolder }).showDirectoryPicker);
    // Still not answered: the notice stays.
    if (choice.kind === 'waiting') return;
    setChoosingFolder(false);
    if (choice.kind === 'dismissed') return;
    if (choice.kind === 'refused') {
      setError(msg('That folder could not be used, so nothing was exported. Choose Export PDFs again and pick another folder, such as one inside Documents.'));
      return;
    }
    const folder = choice.kind === 'folder' ? choice.folder : null;
    const abort = new AbortController();
    const downloaded = new Set<string>();
    setError(null);
    exportJob.set({ results: [], abort });
    await exportMany(
      chosen.map((d) => ({ id: d.id, name: d.number, target: latestTarget(d) })),
      {
        make: async (target) => {
          if (!target) throw new Error(msg('The server has not read its latest revision.'));
          return exportServerRevisionAnnotatedPdf(target, fetchImpl);
        },
        save: folder
          ? saveToFolder(folder, abort.signal)
          : async (filename, bytes) => {
              const name = await freeName(filename, (candidate) => downloaded.has(candidate.toLowerCase()));
              downloaded.add(name.toLowerCase());
              download(name, bytes);
              return name;
            },
        sends: !folder,
        describe: describeExportError,
        signal: abort.signal,
        onChange: (results) => {
          // A later run, or a dismissed one, is not written over.
          if (exportJob.get().abort === abort) exportJob.set({ results, abort });
        },
      },
    );
  };

  // The rows are given one object for as long as the panel is there; what it does is what was last set here.
  const rowActions: RowActions = {
    open,
    exportPdf: (target) => void exportAnnotatedPdf(target),
    derive: (target) => void derive(target),
    toggleSheets: (id) => setMatching((cur) => (cur === id ? null : id)),
    toggleComments: (id) => setCarrying((cur) => (cur === id ? null : id)),
    select: (id, shift) => setSelection((cur) => press(cur, order, id, shift)),
    toggleEarlier: (id) =>
      setExpanded((cur) => {
        const next = new Set(cur);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    startAdding: (document) =>
      setAdding({ documentId: document.id, label: nextRevisionLabel(document.revisions.map((r) => r.label)) }),
    setLabel: (documentId, label) => setAdding({ documentId, label }),
    chooseFile: () => revisionInput.current?.click(),
    cancelAdding: () => {
      sheetsAbort.current?.abort();
      setReadingSheets(false);
      setAdding(null);
    },
    sheetsConfirmed: () => {
      void load();
      onSheetsConfirmed?.();
    },
    getFetch: () => workspace.authenticatedFetch(),
  };
  const latestActions = useRef(rowActions);
  latestActions.current = rowActions;
  const actions = useMemo<RowActions>(
    () => ({
      open: (target) => latestActions.current.open(target),
      exportPdf: (target) => latestActions.current.exportPdf(target),
      derive: (target) => latestActions.current.derive(target),
      toggleSheets: (id) => latestActions.current.toggleSheets(id),
      toggleComments: (id) => latestActions.current.toggleComments(id),
      toggleEarlier: (id) => latestActions.current.toggleEarlier(id),
      select: (id, shift) => latestActions.current.select(id, shift),
      startAdding: (document) => latestActions.current.startAdding(document),
      setLabel: (id, label) => latestActions.current.setLabel(id, label),
      chooseFile: () => latestActions.current.chooseFile(),
      cancelAdding: () => latestActions.current.cancelAdding(),
      sheetsConfirmed: () => latestActions.current.sheetsConfirmed(),
      getFetch: () => latestActions.current.getFetch(),
    }),
    [],
  );

  return (
    <section
      className={dropping ? 'server-documents is-dropping' : 'server-documents'}
      aria-label={msg('Documents in {name}', { name: project.name })}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        setDropping(false);
        if (!takesDrop(e)) return;
        e.preventDefault();
        e.stopPropagation();
        addFiles([...e.dataTransfer.files], true);
      }}
    >
      {dropping && <p className="documents-drop">{msg('Drop PDFs here to add them to {name}', { name: project.name })}</p>}
      {chosen && (
        <AddDocumentsDialog
          documents={documents ?? []}
          items={chosen.items}
          skipped={chosen.skipped}
          offline={!!offline}
          onChange={(items) => setChosen({ items, skipped: chosen.skipped })}
          onCancel={() => setChosen(null)}
          onUpload={() => {
            setChosen(null);
            queue.add(chosen.items);
          }}
        />
      )}
      {canAdd && (
        <div className="server-documents-actions">
          <button type="button" className="btn documents-btn primary" disabled={busy || !!offline} onClick={() => input.current?.click()}>
            {msg('Add PDFs…')}
          </button>
          <button
            type="button"
            className="btn documents-btn"
            disabled={busy || !!offline}
            onClick={() => importInput.current?.click()}
          >
            {msg('Import PDF with markups…')}
          </button>
          {openLocalDocuments.length === 1 && activeLocalDoc && (
            <button
              type="button"
              className="btn documents-btn"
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
                className="btn documents-btn"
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
            multiple
            data-testid="add-pdf-input"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              addFiles(files, false);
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

      {queued.length > 0 && (
        <UploadList
          entries={queued}
          describe={describeDocumentsError}
          mayRetry={mayRetryUpload}
          offline={!!offline}
          onCancel={() => queue.cancel()}
          onRetry={() => queue.retry(mayRetryUpload)}
          onDismiss={() => queue.dismiss()}
        />
      )}

      {choosingFolder && (
        <p className="connect-muted" role="status">
          {msg('Waiting for you to choose a folder.')}
        </p>
      )}
      {listError && (
        <>
          {!unreached && (
            <div className="connect-error" role="alert">
              {listError}
            </div>
          )}
          <div className="connect-actions">
            <Retry
              attemptKey={retryKey}
              server={server}
              label={msg('Try again')}
              done={msg('Refreshed from {server}.', { server })}
              disabled={!!offline}
              work={load}
            />
          </div>
        </>
      )}
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      {exports.results && exports.results.length > 0 && (
        <DocumentExportList
          results={exports.results}
          onCancel={() => exports.abort?.abort()}
          onDismiss={() => exportJob.set({ results: null, abort: null })}
        />
      )}

      {selected.length > 0 && (
        <DocumentSelectionBar
          count={selected.length}
          offline={!!offline}
          exporting={exportRunning}
          onOpen={() => void openSelected()}
          sideBySide={
            onOpenSideBySide && selected.length === 2
              ? {
                  run: () => void openPair(),
                  busy: pairing,
                  refused: pair ? null : msg('Side by side needs a revision the server has read, for both documents.'),
                }
              : undefined
          }
          onExport={() => void exportSelected()}
          onClear={() => setSelection(NOTHING)}
          more={selectionActions?.(selected, () => setSelection(NOTHING))}
        />
      )}

      {documents === null ? (
        !error && !listError && <p className="connect-muted">{msg('Loading…')}</p>
      ) : documents.length === 0 ? (
        <p className="connect-muted">{msg('No documents yet.')}</p>
      ) : (
        <DocumentsTable
          label={msg('Documents in {name}', { name: project.name })}
          documents={sorted}
          sort={sort}
          onSort={(key) => {
            const next = nextSort(sort, key);
            rememberSort(next);
            setSort(next);
          }}
          projectId={project.id}
          tabbedFileIds={tabbedFileIds}
          openingFileIds={opening}
          exportingFileId={exportingId}
          expanded={expanded}
          selected={selection.ids}
          allSelected={allState(selection, order)}
          onSelectAll={() => setSelection((cur) => pressAll(cur, order))}
          matching={matching}
          carrying={carrying}
          adding={adding}
          offline={!!offline}
          busy={busy}
          readingSheets={readingSheets}
          canAdd={canAdd}
          canDerive={!!onMakeDerivedRevision && mayDerive(project.role)}
          actions={actions}
        />
      )}
    </section>
  );
}
